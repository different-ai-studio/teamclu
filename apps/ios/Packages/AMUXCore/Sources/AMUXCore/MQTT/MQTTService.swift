import Foundation
import Observation
import CocoaMQTT

public enum ConnectionState: String, Sendable {
    case disconnected, connecting, connected, reconnecting
}

public struct MQTTIncoming: Sendable {
    public let topic: String
    public let payload: Data
    public let retained: Bool
}

/// Identifies who holds a topic subscription, so one consumer leaving does not
/// unsubscribe another's feed. See `MQTTService.topicOwners`.
public enum MQTTSubscriptionOwner {
    /// Consumers that own their topics outright and never share them.
    public static let `default` = "default"
    /// The open session detail screen (`TeamcluService` foreground session).
    public static let foregroundSession = "foreground-session"
    /// The session list's live-activity store.
    public static let sessionListActivity = "session-list-activity"
}

@Observable
public final class MQTTService: NSObject, @unchecked Sendable {
    typealias TopicHook = @Sendable (String) async throws -> Void

    public private(set) var connectionState: ConnectionState = .disconnected
    private var mqtt: CocoaMQTT?
    private let subscribeHook: TopicHook?
    private let unsubscribeHook: TopicHook?
    private let publishHook: (@Sendable (String, Data, Bool) async throws -> Void)?
    private let recordTopicOperations: Bool
    internal private(set) var subscribedTopics: [String] = []
    internal private(set) var unsubscribedTopics: [String] = []

    /// Serialises access to `continuations` and `connectContinuation`.
    /// Previously an `NSLock`, which deadlocked the main thread on back-button
    /// dismiss: `disconnect()` held the lock while finishing each continuation,
    /// `finish()` synchronously invoked the per-continuation `onTermination`
    /// closure, which then tried to re-acquire the non-reentrant `NSLock` on
    /// the same thread → hang (see Sentry TEAMCLU-IOS-2). A serial dispatch
    /// queue sidesteps the reentrance problem entirely: even if the closure
    /// is invoked on a thread currently waiting on the queue, the cleanup is
    /// dispatched (`async`) and runs after the current task completes.
    private let stateQueue = DispatchQueue(label: "com.teamclu.mqtt-service.state")
    private var continuations: [UUID: AsyncStream<MQTTIncoming>.Continuation] = [:]
    private var connectContinuation: CheckedContinuation<Void, Error>?
    private var subscribeContinuations: [String: [CheckedContinuation<Void, Error>]] = [:]
    /// Who asked for each topic. `session/{id}/live` now has two independent
    /// owners — the open session detail and the list's activity store — and
    /// without this the first one to leave UNSUBSCRIBEd the other's feed too.
    ///
    /// Owners, not a counter: every consumer re-subscribes after a reconnect
    /// without a matching unsubscribe, so a counter would climb forever and
    /// the topic could never be released.
    private var topicOwners: [String: Set<String>] = [:]
    /// Waiters for the PINGRESP that answers `probeAlive`'s PINGREQ.
    private var pongContinuations: [CheckedContinuation<Bool, Never>] = []
    /// Set by `disconnect()` so the drop it causes reads as `.disconnected`
    /// rather than `.reconnecting`.
    private var isExplicitDisconnect = false
    /// Set when the broker refused the CONNACK (e.g. an expired JWT).
    /// CocoaMQTT does not auto-reconnect after a refusal, so the drop that
    /// follows is final too.
    private var lastConnectRefused = false
    /// Listeners for `connectionAccepted()`. Unlike `continuations`, these
    /// survive `disconnect()`: they announce every connection, not one.
    private var acceptedContinuations: [UUID: AsyncStream<Void>.Continuation] = [:]

    public override init() {
        subscribeHook = nil
        unsubscribeHook = nil
        publishHook = nil
        recordTopicOperations = false
        super.init()
    }

    internal init(
        subscribeHook: TopicHook? = nil,
        unsubscribeHook: TopicHook? = nil,
        publishHook: (@Sendable (String, Data, Bool) async throws -> Void)? = nil
    ) {
        self.subscribeHook = subscribeHook
        self.unsubscribeHook = unsubscribeHook
        self.publishHook = publishHook
        self.recordTopicOperations = true
        super.init()
        if subscribeHook != nil || unsubscribeHook != nil || publishHook != nil {
            connectionState = .connected
        }
    }

    public func connect(
        host: String, port: Int,
        username: String, password: String,
        clientId: String, useTLS: Bool
    ) async throws {
        connectionState = .connecting
        isExplicitDisconnect = false
        lastConnectRefused = false

        let mqtt = CocoaMQTT(clientID: clientId, host: host, port: UInt16(port))
        mqtt.username = username
        mqtt.password = password
        mqtt.keepAlive = 90
        mqtt.enableSSL = useTLS
        // Not "trust anything": this only routes the server's certificate to
        // `mqtt(_:didReceive:completionHandler:)`, which evaluates it against
        // the system roots and the broker's host name. Left to the socket,
        // the chain is checked but the host name never is.
        mqtt.allowUntrustCACertificate = useTLS
        // A dropped socket redials on its own (1 s, doubling, capped at 30 s)
        // instead of staying down until the app is foregrounded again. The
        // broker forgets every subscription on a clean-start reconnect, so
        // the CONNACK handler replays them (`restoreSubscriptions`).
        mqtt.autoReconnect = true
        mqtt.autoReconnectTimeInterval = 1
        mqtt.maxAutoReconnectTimeInterval = 30
        mqtt.delegate = self
        self.mqtt = mqtt

        // Race the CONNACK against a 15 s timeout — without this, a dead
        // socket that never yields a delegate callback would leave the
        // continuation unresumed forever, and the caller-side isConnecting
        // flag with it. Reported symptom: "Not Connected" sticks, tap
        // reconnect does nothing, only kill+relaunch recovers.
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                // Read `self.mqtt` (set above) inside the task rather than
                // capturing the non-Sendable `CocoaMQTT` local — capturing it
                // would make this `sending` closure share a non-Sendable value
                // with the enclosing scope (Swift 6 data-race diagnostic).
                try await self.waitForConnectAck()
            }
            group.addTask {
                try await Task.sleep(for: .seconds(15))
                // Timeout fires: drain the pending continuation so the
                // CONNACK arm (if it ever returns) doesn't try to resume
                // a stale one.
                if let pending = self.takeConnectContinuation() {
                    pending.resume(throwing: MQTTConnectionError.timeout)
                }
                throw MQTTConnectionError.timeout
            }
            try await group.next()
            group.cancelAll()
        }
    }

    private func waitForConnectAck() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            // Publish the continuation to state BEFORE calling connect() so
            // a fast CONNACK on the delegate thread finds it installed.
            stateQueue.sync {
                self.connectContinuation = continuation
            }
            // `self.mqtt` was assigned the freshly-built client in connect()
            // before this task was spawned. If a concurrent disconnect() has
            // since cleared it, fail the connect rather than hang.
            guard let mqtt = self.mqtt else {
                if let pending = takeConnectContinuation() {
                    pending.resume(throwing: MQTTConnectionError.connectFailed)
                }
                return
            }
            let ok = mqtt.connect()
            if !ok {
                if let pending = takeConnectContinuation() {
                    pending.resume(throwing: MQTTConnectionError.connectFailed)
                }
            }
        }
    }

    /// Hands a rotated access token to the live client without touching the
    /// socket. CocoaMQTT reads `password` when it builds each CONNECT, so the
    /// next auto-reconnect — including the one after EMQX drops the
    /// connection at the old JWT's expiry — signs in with it. Returns false
    /// when there is no client to update, or the last attempt was refused
    /// (CocoaMQTT does not redial after a refusal), so the caller has to
    /// dial afresh.
    @discardableResult
    public func updatePassword(_ password: String) -> Bool {
        guard let mqtt, !lastConnectRefused, connectionState != .disconnected else { return false }
        mqtt.password = password
        return true
    }

    public func disconnect() async {
        isExplicitDisconnect = true
        // Stop the old client from redialling: it shares our client id, so a
        // late reconnect would make the broker kick the connection replacing
        // it. A timer already scheduled is suspended when the client deinits.
        mqtt?.autoReconnect = false
        mqtt?.disconnect()
        mqtt = nil
        connectionState = .disconnected
        resumeAllPongWaiters(alive: false)
        // Snapshot + drain OUTSIDE the critical section; each `finish()`
        // triggers `onTermination`, which itself dispatches back to the
        // queue — we must not be in the queue when that happens.
        let conts: [AsyncStream<MQTTIncoming>.Continuation] = stateQueue.sync {
            let snapshot = Array(continuations.values)
            continuations.removeAll()
            return snapshot
        }
        for c in conts { c.finish() }
    }

    public func subscribe(_ topic: String, owner: String = MQTTSubscriptionOwner.default) async throws {
        // Claim ownership before the SUBSCRIBE, not after: a failure still
        // leaves the claim, and the next reconnect's re-subscribe repairs it.
        // Dropping the claim on failure would let a sibling owner's
        // unsubscribe silently kill a topic we are about to retry.
        stateQueue.sync { _ = topicOwners[topic, default: []].insert(owner) }

        if let subscribeHook {
            try await subscribeHook(topic)
            if recordTopicOperations {
                recordTopicOperation(topic, subscribe: true)
            }
            return
        }
        guard self.mqtt != nil, connectionState == .connected else {
            throw MQTTConnectionError.notConnected
        }
        // Always re-issue the SUBSCRIBE even when another owner already holds
        // the topic: a reconnect wipes the broker's subscription table, and
        // callers repair theirs by calling this again. SUBSCRIBE is idempotent.
        try await waitForSubscribeAck(topic: topic)
        if recordTopicOperations {
            recordTopicOperation(topic, subscribe: true)
        }
    }

    public func unsubscribe(_ topic: String, owner: String = MQTTSubscriptionOwner.default) async throws {
        guard releaseOwner(owner, of: topic) else { return }

        if let unsubscribeHook {
            try await unsubscribeHook(topic)
            if recordTopicOperations {
                recordTopicOperation(topic, subscribe: false)
            }
            return
        }
        guard let mqtt, connectionState == .connected else {
            throw MQTTConnectionError.notConnected
        }
        mqtt.unsubscribe(topic)
        if recordTopicOperations {
            recordTopicOperation(topic, subscribe: false)
        }
    }

    /// Test bookkeeping. Serialised: lifecycle stop unsubscribes from one
    /// unstructured task per topic, and two of them appending to the same
    /// array at once lost a write (flaky `testStopClearsForegroundSubscriptions`).
    private func recordTopicOperation(_ topic: String, subscribe: Bool) {
        stateQueue.sync {
            if subscribe { subscribedTopics.append(topic) } else { unsubscribedTopics.append(topic) }
        }
    }

    /// Drops `owner`'s claim on `topic`. Returns true when nobody is left and
    /// the real UNSUBSCRIBE should go out.
    private func releaseOwner(_ owner: String, of topic: String) -> Bool {
        stateQueue.sync {
            guard var owners = topicOwners[topic] else {
                // Never claimed (or already released by a lifecycle stop) —
                // let the UNSUBSCRIBE through rather than stranding a topic
                // nothing is tracking.
                return true
            }
            owners.remove(owner)
            if owners.isEmpty {
                topicOwners.removeValue(forKey: topic)
                return true
            }
            topicOwners[topic] = owners
            return false
        }
    }

    internal func unsubscribeForLifecycleStop(
        _ topic: String,
        owner: String = MQTTSubscriptionOwner.default
    ) {
        guard releaseOwner(owner, of: topic) else { return }
        if let unsubscribeHook {
            Task {
                try? await unsubscribeHook(topic)
                if self.recordTopicOperations {
                    self.recordTopicOperation(topic, subscribe: false)
                }
            }
            return
        }
        guard let mqtt, connectionState == .connected else {
            return
        }
        mqtt.unsubscribe(topic)
        if recordTopicOperations {
            recordTopicOperation(topic, subscribe: false)
        }
    }

    /// Forgets every claimed topic. For sign-out and server switches, where
    /// the next connection belongs to a different account and must not
    /// inherit this one's subscriptions on its first CONNACK.
    public func resetSubscriptions() {
        stateQueue.sync { topicOwners.removeAll() }
    }

    /// Topics some owner still wants — what a fresh connection must carry.
    internal func claimedTopics() -> [String] {
        stateQueue.sync { topicOwners.keys.sorted() }
    }

    /// Re-issues SUBSCRIBE for every claimed topic. Runs on every accepted
    /// CONNACK: the connection is clean-start, so the broker has forgotten
    /// them all — after an auto-reconnect and after a forced reconnect alike.
    /// Consumers subscribe once and never learn that a reconnect happened
    /// (the hub keeps their streams open across it), so this is the only
    /// place the subscriptions come back.
    internal func restoreSubscriptions() async {
        let topics = claimedTopics()
        guard !topics.isEmpty else { return }
        if let subscribeHook {
            for topic in topics {
                try? await subscribeHook(topic)
                if recordTopicOperations {
                    recordTopicOperation(topic, subscribe: true)
                }
            }
            return
        }
        // Fire-and-forget: a SUBACK with no waiting continuation is ignored by
        // `didSubscribeTopics`. Batched so one packet carries many topics.
        let chunkSize = 32
        for start in stride(from: 0, to: topics.count, by: chunkSize) {
            let chunk = topics[start..<min(start + chunkSize, topics.count)]
            mqtt?.subscribe(chunk.map { ($0, CocoaMQTTQoS.qos1) })
        }
    }

    /// Yields once per accepted CONNACK — first connect, forced reconnect
    /// and auto-reconnect alike. Subscriptions come back on their own
    /// (`restoreSubscriptions`), but whatever was published while the socket
    /// was down did not: a screen showing live data listens here to refetch
    /// what it missed.
    public func connectionAccepted() -> AsyncStream<Void> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        stateQueue.sync { acceptedContinuations[id] = continuation }
        continuation.onTermination = { [weak self] _ in
            self?.stateQueue.async { self?.acceptedContinuations.removeValue(forKey: id) }
        }
        return stream
    }

    private func announceConnectionAccepted() {
        let listeners: [AsyncStream<Void>.Continuation] = stateQueue.sync {
            Array(acceptedContinuations.values)
        }
        for listener in listeners { listener.yield() }
    }

    /// Test-only: what an accepted CONNACK does after a reconnect — replay
    /// the claimed subscriptions, then announce the connection.
    internal func simulateReconnectForTesting() async {
        await restoreSubscriptions()
        announceConnectionAccepted()
    }

    /// True when the broker answers a PINGREQ within `timeout`. A socket iOS
    /// froze in the background can still report `.connected`; this tells a
    /// live connection from that zombie without tearing a good one down.
    public func probeAlive(timeout: Duration = .seconds(3)) async -> Bool {
        guard mqtt != nil, connectionState == .connected else { return false }
        return await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                    self.stateQueue.sync { self.pongContinuations.append(continuation) }
                    // Read `self.mqtt` here rather than capturing the
                    // non-Sendable client (Swift 6 `sending` closure). Gone
                    // meanwhile → no pong; the timeout arm answers false.
                    self.mqtt?.ping()
                }
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                self.resumeAllPongWaiters(alive: false)
                return false
            }
            let alive = await group.next() ?? false
            group.cancelAll()
            return alive
        }
    }

    fileprivate func resumeAllPongWaiters(alive: Bool) {
        let waiters: [CheckedContinuation<Bool, Never>] = stateQueue.sync {
            let snapshot = pongContinuations
            pongContinuations.removeAll()
            return snapshot
        }
        for waiter in waiters { waiter.resume(returning: alive) }
    }

    public func publish(topic: String, payload: Data, retain: Bool = false) async throws {
        if let publishHook {
            try await publishHook(topic, payload, retain)
            return
        }
        guard let mqtt, connectionState == .connected else {
            throw MQTTConnectionError.notConnected
        }
        let message = CocoaMQTTMessage(topic: topic, payload: [UInt8](payload), qos: .qos1, retained: retain)
        mqtt.publish(message)
    }

    /// Inbound message stream. Internal access: only `MQTTMessageHub`
    /// should call this in production code. Other consumers must route
    /// through the hub so we have a single point of fan-out, dedupe, and
    /// reconnect handling.
    internal func messages() -> AsyncStream<MQTTIncoming> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<MQTTIncoming>.makeStream()
        stateQueue.async {
            self.continuations[id] = continuation
        }
        continuation.onTermination = { [weak self] _ in
            self?.dropContinuation(id: id)
        }
        return stream
    }

    /// Remove a finished `messages()` continuation. Dispatched **async** (never
    /// `sync`) onto `stateQueue` so the cancelling thread — often the main actor
    /// during a view-dismiss Task cancellation — never blocks on the queue (the
    /// reentrancy deadlock guarded against in `stateQueue`'s declaration).
    private func dropContinuation(id: UUID) {
        stateQueue.async { [weak self] in
            self?.continuations.removeValue(forKey: id)
        }
    }

    private func broadcast(_ msg: MQTTIncoming) {
        let conts: [AsyncStream<MQTTIncoming>.Continuation] = stateQueue.sync {
            Array(continuations.values)
        }
        for c in conts {
            c.yield(msg)
        }
    }

    /// Test-only helper: pushes an incoming MQTT message into all active
    /// `messages()` AsyncStream continuations. Use from XCTest with
    /// `@testable import AMUXCore`. Not safe for production code paths.
    internal func deliverForTesting(_ msg: MQTTIncoming) {
        broadcast(msg)
    }

    /// Atomically consumes `connectContinuation` — ensures only the first
    /// caller (whether the CONNACK delegate, the immediate-false return in
    /// `connect()`, or an unexpected mid-handshake `mqttDidDisconnect`) gets
    /// to resume the stored continuation.
    fileprivate func takeConnectContinuation() -> CheckedContinuation<Void, Error>? {
        stateQueue.sync {
            let c = connectContinuation
            connectContinuation = nil
            return c
        }
    }

    private func waitForSubscribeAck(topic: String) async throws {
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    self.stateQueue.sync {
                        self.subscribeContinuations[topic, default: []].append(continuation)
                    }
                    // Read `self.mqtt` inside the task instead of capturing the
                    // non-Sendable CocoaMQTT param (Swift 6 `sending` closure).
                    // A nil here (concurrent disconnect) simply lets the 5s
                    // timeout arm below fail the subscribe.
                    self.mqtt?.subscribe(topic, qos: .qos1)
                }
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                if let pending = self.takeSubscribeContinuation(for: topic) {
                    pending.resume(throwing: MQTTConnectionError.subscribeTimeout(topic))
                }
                throw MQTTConnectionError.subscribeTimeout(topic)
            }

            // Await whichever arm finishes first (subscribe ack or timeout),
            // then cancel the other.
            _ = try await group.next()
            group.cancelAll()
        }
    }

    fileprivate func takeSubscribeContinuation(for topic: String) -> CheckedContinuation<Void, Error>? {
        stateQueue.sync {
            guard var pending = subscribeContinuations[topic], !pending.isEmpty else {
                return nil
            }
            let continuation = pending.removeFirst()
            if pending.isEmpty {
                subscribeContinuations.removeValue(forKey: topic)
            } else {
                subscribeContinuations[topic] = pending
            }
            return continuation
        }
    }

    fileprivate func takeAllSubscribeContinuations() -> [CheckedContinuation<Void, Error>] {
        stateQueue.sync {
            let pending = subscribeContinuations.values.flatMap { $0 }
            subscribeContinuations.removeAll()
            return pending
        }
    }

    enum MQTTConnectionError: Error, LocalizedError {
        case connectFailed
        case timeout
        case notConnected
        case subscribeTimeout(String)
        var errorDescription: String? {
            switch self {
            case .connectFailed: "MQTT connection initiation failed"
            case .timeout: "MQTT connection timed out"
            case .notConnected: "MQTT is not connected"
            case .subscribeTimeout(let topic): "MQTT subscribe timed out for \(topic)"
            }
        }
    }
}

// MARK: - CocoaMQTTDelegate

extension MQTTService: CocoaMQTTDelegate {
    public func mqtt(_ mqtt: CocoaMQTT, didConnectAck ack: CocoaMQTTConnAck) {
        // A client `disconnect()` already replaced can still call back late;
        // it must not flip the state of the connection that took its place.
        guard mqtt === self.mqtt else { return }
        let pending = takeConnectContinuation()
        if ack == .accept {
            connectionState = .connected
            pending?.resume()
            Task {
                await self.restoreSubscriptions()
                self.announceConnectionAccepted()
            }
        } else {
            lastConnectRefused = true
            connectionState = .disconnected
            pending?.resume(throwing: MQTTConnectionError.connectFailed)
        }
    }

    public func mqtt(_ mqtt: CocoaMQTT, didPublishMessage message: CocoaMQTTMessage, id: UInt16) {}
    public func mqtt(_ mqtt: CocoaMQTT, didPublishAck id: UInt16) {}

    public func mqtt(_ mqtt: CocoaMQTT, didReceiveMessage message: CocoaMQTTMessage, id: UInt16) {
        let incoming = MQTTIncoming(
            topic: message.topic,
            payload: Data(message.payload),
            retained: message.retained
        )
        broadcast(incoming)
    }

    public func mqtt(_ mqtt: CocoaMQTT, didSubscribeTopics success: NSDictionary, failed: [String]) {
        for key in success.allKeys {
            guard let topic = key as? String,
                  let pending = takeSubscribeContinuation(for: topic) else {
                continue
            }
            pending.resume()
        }
        for topic in failed {
            takeSubscribeContinuation(for: topic)?
                .resume(throwing: MQTTConnectionError.subscribeTimeout(topic))
        }
    }
    public func mqtt(_ mqtt: CocoaMQTT, didUnsubscribeTopics topics: [String]) {}

    public func mqttDidPing(_ mqtt: CocoaMQTT) {}
    public func mqttDidReceivePong(_ mqtt: CocoaMQTT) {
        guard mqtt === self.mqtt else { return }
        resumeAllPongWaiters(alive: true)
    }

    public func mqttDidDisconnect(_ mqtt: CocoaMQTT, withError err: (any Error)?) {
        guard mqtt === self.mqtt else { return }
        // An unexpected drop is redialled by CocoaMQTT's auto-reconnect; only
        // a drop we asked for is final.
        connectionState = (isExplicitDisconnect || lastConnectRefused) ? .disconnected : .reconnecting
        resumeAllPongWaiters(alive: false)
        if let pending = takeConnectContinuation() {
            pending.resume(throwing: err ?? MQTTConnectionError.connectFailed)
        }
        let subscribeError = err ?? MQTTConnectionError.connectFailed
        for pending in takeAllSubscribeContinuations() {
            pending.resume(throwing: subscribeError)
        }
    }

    public func mqtt(_ mqtt: CocoaMQTT, didStateChangeTo state: CocoaMQTTConnState) {}
    /// The broker's TLS certificate must chain to a system-trusted root and
    /// name the host dialled — the same check URLSession makes. Evaluated off
    /// the delegate queue: `SecTrustEvaluateWithError` may block on network
    /// revocation checks.
    public func mqtt(_ mqtt: CocoaMQTT, didReceive trust: SecTrust, completionHandler: @escaping (Bool) -> Void) {
        let host = mqtt.host
        nonisolated(unsafe) let trust = trust
        nonisolated(unsafe) let completionHandler = completionHandler
        DispatchQueue.global(qos: .userInitiated).async {
            completionHandler(Self.evaluateServerTrust(trust, host: host))
        }
    }

    static func evaluateServerTrust(_ trust: SecTrust, host: String) -> Bool {
        let policy = SecPolicyCreateSSL(true, host as CFString)
        guard SecTrustSetPolicies(trust, policy) == errSecSuccess else { return false }
        var error: CFError?
        let trusted = SecTrustEvaluateWithError(trust, &error)
        if !trusted {
            NSLog("[MQTT] TLS certificate for %@ rejected: %@", host, String(describing: error))
        }
        return trusted
    }
}
