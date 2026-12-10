import Foundation
import SwiftData
import Synchronization
import os

private let outboxLogger = Logger(subsystem: "com.teamclu.mobile", category: "Outbox")

private actor OutboxAttemptLeases {
    static let shared = OutboxAttemptLeases()

    private var activeMessageIDs = Set<String>()

    func acquire(_ messageID: String) -> Bool {
        guard !activeMessageIDs.contains(messageID) else { return false }
        activeMessageIDs.insert(messageID)
        return true
    }

    func release(_ messageID: String) {
        activeMessageIDs.remove(messageID)
    }

    func isLeased(_ messageID: String) -> Bool {
        activeMessageIDs.contains(messageID)
    }
}

/// Background sender that drains `OutboxMessage` rows from SwiftData,
/// attempting MQTT publish + Supabase persist via `TeamcluService.sendMessage`
/// and bumping `attemptCount` + `nextAttemptAt` on each failure.
///
/// Lifecycle: one app-wide sender (`appWide`), started once the user is
/// signed in and stopped on sign-out, so queued messages go out whether or
/// not their session is open. `start()` spawns a loop task; `stop()` cancels
/// it. When idle the loop sleeps until the earliest backed-off row is due
/// (capped at `idleCeiling`), or until a row is enqueued or re-armed, or the
/// network comes back, and drains all due rows in a single pass.
///
/// Starting first returns rows left `inFlight` by a killed process to
/// `pending`. While the device is offline nothing is attempted, and a send
/// that fails for lack of network does not count against `maxAttempts`. A
/// request the server refuses outright (400/403/404/422) fails at once
/// rather than being retried twenty times.
///
/// Concurrency model: this is an `actor` so all SwiftData mutations
/// (insert, save, fetch) happen on a single isolation domain. Each
/// pass uses a fresh `ModelContext` because `ModelContext` is not
/// `Sendable` and we don't want to share with the main-actor view's
/// context.
public actor OutboxSender {
    /// Backoff schedule cap: 0.5s, 1s, 2s, 4s, 8s, 16s, then 30s for
    /// every subsequent attempt up to `maxAttempts`. Picked so the
    /// first few retries cover transient drops (broker rotation,
    /// momentary radio loss) without hammering, and steady-state
    /// retries pace out at 30s — frequent enough that the user sees
    /// the dot fade to delivered shortly after airplane mode flips off.
    public static let maxAttempts = 20

    /// Longest idle nap. Enqueue and retry wake the loop directly, so this is
    /// only a backstop (a row written by another sender instance, say); it
    /// replaces the old once-a-second fetch.
    static let idleCeiling: TimeInterval = 30

    private weak var teamclu: TeamcluService?
    private let modelContainer: ModelContainer
    private var task: Task<Void, Never>?
    /// The idle loop's current nap; cancelled to wake it early.
    private var nap: Task<Void, Never>?
    private var deliveryHandlers: [UUID: @Sendable (String) async -> Void] = [:]
    /// Network path watcher; `isReachable` mirrors it.
    private var reachabilityTask: Task<Void, Never>?
    private var isReachable = true
    private let reachability: @Sendable () -> AsyncStream<Bool>

    private nonisolated let teamcluID: ObjectIdentifier
    private nonisolated let containerID: ObjectIdentifier

    public init(teamclu: TeamcluService, modelContainer: ModelContainer,
                reachability: @escaping @Sendable () -> AsyncStream<Bool> = { NetworkPathUpdates.statuses() }) {
        self.teamclu = teamclu
        self.modelContainer = modelContainer
        self.reachability = reachability
        self.teamcluID = ObjectIdentifier(teamclu)
        self.containerID = ObjectIdentifier(modelContainer)
    }

    // MARK: - App-wide instance

    private static let appWideInstance = Mutex<OutboxSender?>(nil)

    /// The one sender for the app. Every session screen enqueues through it
    /// and the loop runs whether or not any of them is open; a loop per
    /// opened session used to pile up, one per screen ever visited.
    public static func appWide(teamclu: TeamcluService, modelContainer: ModelContainer) -> OutboxSender {
        let (sender, replaced) = appWideInstance.withLock { current -> (OutboxSender, OutboxSender?) in
            if let current, current.teamcluID == ObjectIdentifier(teamclu),
               current.containerID == ObjectIdentifier(modelContainer) {
                return (current, nil)
            }
            let fresh = OutboxSender(teamclu: teamclu, modelContainer: modelContainer)
            let old = current
            current = fresh
            return (fresh, old)
        }
        if let replaced { Task { await replaced.stop() } }
        return sender
    }

    /// Sign-out: stop the app-wide loop. The next `appWide` builds a new one.
    public static func stopAppWide() async {
        let sender = appWideInstance.withLock { current -> OutboxSender? in
            defer { current = nil }
            return current
        }
        await sender?.stop()
    }

    /// Called with the message id each time a row reaches `.delivered`.
    ///
    /// The chat view model uses it to hold the agent's placeholder card back
    /// until the message is actually out: the send button only enqueues, and
    /// an attachment upload plus the FC round trip sit between the tap and
    /// the broker. Raising the card on tap put "agent working" on screen
    /// above a message whose own status dot still read "sending".
    ///
    /// Fires for every session this sender drains, so a handler must check
    /// the id is one of its own. One handler per `owner`; nil removes it.
    public func setOnDelivered(_ handler: (@Sendable (String) async -> Void)?, owner: UUID) {
        deliveryHandlers[owner] = handler
    }

    private func notifyDelivered(_ messageID: String) async {
        for handler in deliveryHandlers.values { await handler(messageID) }
    }

    public func start() {
        guard task == nil else { return }
        let updates = reachability()
        reachabilityTask = Task { [weak self] in
            for await reachable in updates {
                await self?.setReachable(reachable)
            }
        }
        task = Task { [weak self] in
            await self?.recoverStaleInFlight()
            await self?.loop()
        }
    }

    public func stop() {
        task?.cancel()
        task = nil
        reachabilityTask?.cancel()
        reachabilityTask = nil
        nap?.cancel()
    }

    private func setReachable(_ reachable: Bool) {
        let regained = reachable && !isReachable
        isReachable = reachable
        guard regained else { return }
        // Rows parked while offline are due the moment the network is back.
        let ctx = ModelContext(modelContainer)
        let pendingRaw = OutboxState.pending.rawValue
        let rows = (try? ctx.fetch(FetchDescriptor<OutboxMessage>(
            predicate: #Predicate { $0.stateRaw == pendingRaw }
        ))) ?? []
        for row in rows { row.nextAttemptAt = nil }
        try? ctx.save()
        wake()
    }

    /// Rows a killed process left `inFlight` would never be picked up again:
    /// the loop only takes `pending`. Nothing is in flight in this process
    /// unless it holds a lease, so every unleased one goes back to `pending`.
    func recoverStaleInFlight() async {
        let ctx = ModelContext(modelContainer)
        let inFlightRaw = OutboxState.inFlight.rawValue
        let rows = (try? ctx.fetch(FetchDescriptor<OutboxMessage>(
            predicate: #Predicate { $0.stateRaw == inFlightRaw }
        ))) ?? []
        var recovered = 0
        for row in rows where await !OutboxAttemptLeases.shared.isLeased(row.messageID) {
            row.state = .pending
            row.nextAttemptAt = nil
            recovered += 1
        }
        guard recovered > 0 else { return }
        try? ctx.save()
        outboxLogger.notice("outbox recovered \(recovered, privacy: .public) stale inFlight row(s)")
    }

    private func wake() {
        nap?.cancel()
    }

    /// Insert a fresh `OutboxMessage` row and wake the loop, which picks
    /// it up straight away. Idempotent on `messageID` — if a
    /// row with the same id already exists this is a no-op so callers
    /// can safely re-enqueue without double-sending.
    public func enqueue(messageID: String, sessionID: String, senderActorID: String,
                        content: String, mentionActorIDs: [String], modelID: String?,
                        attachmentURLs: [URL] = [], replyToMessageID: String? = nil) async {
        let ctx = ModelContext(modelContainer)
        if let existing = fetchRow(messageID: messageID, in: ctx) {
            outboxLogger.notice("outbox enqueue skipped (already exists) msgId=\(String(messageID.prefix(8)), privacy: .public) state=\(existing.stateRaw, privacy: .public)")
            return
        }
        let row = OutboxMessage(messageID: messageID, sessionID: sessionID,
                                senderActorID: senderActorID, content: content,
                                mentionActorIDs: mentionActorIDs, modelID: modelID,
                                attachmentURLs: attachmentURLs, replyToMessageID: replyToMessageID)
        ctx.insert(row)
        do {
            try ctx.save()
            ChatMetrics.shared.mark(.send, key: messageID, "enqueued")
            // An idle loop naps for up to a second; the user is watching
            // this message's dot, so don't make it wait for the tick.
            wake()
            outboxLogger.notice("outbox enqueued msgId=\(String(messageID.prefix(8)), privacy: .public) sid=\(String(sessionID.prefix(8)), privacy: .public)")
        } catch {
            outboxLogger.error("outbox enqueue save FAILED msgId=\(String(messageID.prefix(8)), privacy: .public) err=\(String(describing: error), privacy: .public)")
        }
    }

    /// Bring a `failed` row — or one stuck `inFlight` with no attempt
    /// actually running — back into rotation. Resets attemptCount /
    /// nextAttemptAt so the next loop tick picks it up immediately.
    /// No-op when the row is missing, pending, delivered, or really in flight.
    public func retry(messageID: String) async {
        let ctx = ModelContext(modelContainer)
        guard let row = fetchRow(messageID: messageID, in: ctx) else {
            outboxLogger.warning("outbox retry: msgId=\(String(messageID.prefix(8)), privacy: .public) not found")
            return
        }
        let stuck = row.state == .inFlight
            ? await !OutboxAttemptLeases.shared.isLeased(messageID)
            : false
        guard row.state == .failed || stuck else {
            outboxLogger.notice("outbox retry: msgId=\(String(messageID.prefix(8)), privacy: .public) already in state=\(row.stateRaw, privacy: .public), no-op")
            return
        }
        row.state = .pending
        row.attemptCount = 0
        row.nextAttemptAt = nil
        row.lastError = nil
        try? ctx.save()
        wake()
        outboxLogger.notice("outbox retry: msgId=\(String(messageID.prefix(8)), privacy: .public) re-armed")
    }

    // MARK: - Loop

    private func loop() async {
        outboxLogger.notice("outbox loop started")
        defer { outboxLogger.notice("outbox loop stopped") }
        while !Task.isCancelled {
            // Offline: attempting would only burn the retry budget. Nap until
            // the path watcher reports the network back (it wakes the nap).
            let (due, nextAttemptAt) = isReachable ? fetchDue() : ([], nil)
            for row in due {
                if Task.isCancelled { return }
                await attempt(rowID: row.persistentModelID, messageID: row.messageID)
            }
            if due.isEmpty {
                let delay = Self.idleDelay(until: nextAttemptAt, now: Date())
                let nap = Task<Void, Never> { try? await Task.sleep(for: .seconds(delay)) }
                self.nap = nap
                await nap.value
                self.nap = nil
            }
        }
    }

    /// How long an idle loop naps: until the earliest backed-off row is due,
    /// never longer than `idleCeiling`.
    static func idleDelay(until nextAttemptAt: Date?, now: Date) -> TimeInterval {
        guard let nextAttemptAt else { return idleCeiling }
        return min(max(nextAttemptAt.timeIntervalSince(now), 0.05), idleCeiling)
    }

    /// Returns rows that should be attempted on this tick: pending state,
    /// nextAttemptAt either nil or in the past — plus the earliest
    /// `nextAttemptAt` among the pending rows not yet due, so an idle loop
    /// knows when to look again. Ordered by createdAt so
    /// the user sees their messages flush out FIFO under normal conditions.
    /// We do this in two phases — fetch with a coarse predicate, then
    /// filter in memory — because SwiftData's predicate compiler chokes
    /// on the `nextAttemptAt == nil || nextAttemptAt <= now` disjunction
    /// when the column is optional.
    private func fetchDue() -> (due: [OutboxMessage], nextAttemptAt: Date?) {
        let ctx = ModelContext(modelContainer)
        let pendingRaw = OutboxState.pending.rawValue
        let descriptor = FetchDescriptor<OutboxMessage>(
            predicate: #Predicate { $0.stateRaw == pendingRaw },
            sortBy: [SortDescriptor(\.createdAt, order: .forward)]
        )
        let now = Date()
        let rows = (try? ctx.fetch(descriptor)) ?? []
        var due: [OutboxMessage] = []
        var earliest: Date?
        for row in rows {
            if let next = row.nextAttemptAt, next > now {
                earliest = min(earliest ?? next, next)
            } else {
                due.append(row)
            }
        }
        return (due, earliest)
    }

    private func fetchRow(messageID: String, in ctx: ModelContext) -> OutboxMessage? {
        let descriptor = FetchDescriptor<OutboxMessage>(
            predicate: #Predicate { $0.messageID == messageID }
        )
        return try? ctx.fetch(descriptor).first
    }

    /// Wait for all attachments to complete or timeout.
    /// Returns true if all attachments completed, false if any failed or timeout.
    private func waitForAttachments(
        messageID: String,
        maxAttempts: Int = 60  // 30 seconds at 500ms poll
    ) async -> Bool {
        var attempts = 0
        while attempts < maxAttempts {
            let ctx = ModelContext(modelContainer)
            let descriptor: FetchDescriptor<AttachmentUpload> = FetchDescriptor(
                predicate: #Predicate<AttachmentUpload> { $0.messageID == messageID }
            )
            let attachments = (try? ctx.fetch(descriptor)) ?? []

            // Check if any failed
            if attachments.contains(where: { $0.uploadState == UploadState.failed }) {
                return false
            }

            // Check if all completed
            if attachments.isEmpty || attachments.allSatisfy({ $0.uploadState == UploadState.completed }) {
                return true
            }

            // Still uploading, wait and retry
            try? await Task.sleep(for: .milliseconds(500))
            attempts += 1
        }

        // Timeout
        return false
    }

    /// Structured records for this row's uploaded files, so the message row
    /// carries them and not just a URL buried in its text.
    ///
    /// Matched by storage URL rather than by `messageID`: the composer hands
    /// the outbox completed URLs, and `AttachmentUpload.messageID` is a
    /// throwaway id minted per upload, not the message's own. An upload with
    /// no matching record still contributes an entry built from its URL — a
    /// sizeless entry beats dropping the file from the row.
    private func attachmentRefs(for row: OutboxMessage, in ctx: ModelContext) -> [MessageAttachment] {
        let urls = row.attachmentURLs
        guard !urls.isEmpty else { return [] }
        let uploads = (try? ctx.fetch(FetchDescriptor<AttachmentUpload>())) ?? []
        let byURL = Dictionary(
            uploads.compactMap { upload -> (String, AttachmentUpload)? in
                guard let storageURL = upload.storageURL else { return nil }
                return (storageURL, upload)
            },
            uniquingKeysWith: { first, _ in first }
        )
        return urls.map { url in
            let upload = byURL[url.absoluteString]
            let name = upload?.fileName
                ?? url.lastPathComponent.removingPercentEncoding
                ?? url.lastPathComponent
            return MessageAttachment(
                filename: name,
                mime: AttachmentUploadManager.mimeType(forFileName: name),
                size: Int(upload?.fileSize ?? 0),
                bucketPath: Self.bucketPath(fromStorageURL: url)
            )
        }
    }

    /// The object's path inside the attachments bucket, recovered from the
    /// public URL storage handed back at upload time.
    ///
    /// Rebuilding it from the upload record instead would need the team id,
    /// which `AttachmentUpload` doesn't keep; the URL already encodes the
    /// exact path the server stored. Everything after the bucket segment is
    /// the path. Nil when there's no recognisable bucket segment, which
    /// leaves the entry readable by name but not fetchable.
    static func bucketPath(fromStorageURL url: URL) -> String? {
        let components = url.pathComponents
        guard let bucketIndex = components.lastIndex(of: "attachments"),
              bucketIndex + 1 < components.count
        else { return nil }
        let path = components[(bucketIndex + 1)...].joined(separator: "/")
        return path.removingPercentEncoding ?? path
    }

    private func attempt(rowID: PersistentIdentifier, messageID: String) async {
        guard await OutboxAttemptLeases.shared.acquire(messageID) else {
            outboxLogger.notice("outbox attempt skipped msgId=\(String(messageID.prefix(8)), privacy: .public) already leased")
            return
        }
        defer {
            Task { await OutboxAttemptLeases.shared.release(messageID) }
        }

        guard let teamclu else { return }
        let ctx = ModelContext(modelContainer)
        guard let row = ctx.model(for: rowID) as? OutboxMessage else { return }
        let msgPrefix = String(messageID.prefix(8))
        guard row.state == .pending else {
            outboxLogger.notice("outbox attempt skipped msgId=\(msgPrefix, privacy: .public) state=\(row.stateRaw, privacy: .public)")
            return
        }
        if let next = row.nextAttemptAt, next > Date() {
            return
        }

        // 1. Mark inFlight so a UI bound to state shows the spinner
        //    while the Cloud insert is in flight. We re-fetch
        //    via the persistent id so the row is bound to this ctx.
        row.state = .inFlight
        row.lastAttemptAt = .now
        try? ctx.save()
        // M3: the gap from "enqueued" to here is the poll wait (P6).
        ChatMetrics.shared.mark(.send, key: messageID, "attempt_started")
        ChatMetrics.shared.add(.send, key: messageID, "attempts", 1)

        // 1.5. Wait for attachments to complete before sending
        if row.attachmentIDs.count > 0 {
            let attachmentsReady = await waitForAttachments(messageID: row.messageID)
            if !attachmentsReady {
                // Attachments failed or timed out; mark message failed and return
                row.state = .failed
                row.lastError = "Attachment upload failed or timed out"
                try? ctx.save()
                ChatMetrics.shared.end(.send, key: messageID, outcome: .failed)
                outboxLogger.error("outbox FAILED (attachments) msgId=\(msgPrefix, privacy: .public) err=Attachment upload failed or timed out")
                return
            }
        }

        // 2. Attempt the durable send: the Cloud insert, which FC fans out on
        //    session/live and to the mentioned agents' inboxes. Pass through
        //    `messageID` so every retry lands on the same row (a repeat is a
        //    409, handled below as delivered).
        do {
            _ = try await teamclu.sendMessage(
                sessionId: row.sessionID,
                content: row.content,
                modelId: row.modelID,
                mentionActorIDs: row.mentionActorIDs,
                attachmentURLs: row.attachmentURLs,
                attachments: attachmentRefs(for: row, in: ctx),
                messageID: row.messageID,
                replyToMessageID: row.replyToMessageID
            )
            row.state = .delivered
            row.lastError = nil
            try? ctx.save()
            outboxLogger.notice("outbox delivered msgId=\(msgPrefix, privacy: .public) attempts=\(row.attemptCount + 1, privacy: .public)")
            ChatMetrics.shared.end(.send, key: messageID)
            await notifyDelivered(row.messageID)
        } catch {
            // 409 Conflict: the server already persisted this message (idempotent
            // duplicate from a retry). Treat as delivered.
            if Self.isConflictError(error) {
                row.state = .delivered
                row.lastError = nil
                try? ctx.save()
                outboxLogger.notice("outbox delivered (409 conflict, idempotent) msgId=\(msgPrefix, privacy: .public)")
                ChatMetrics.shared.tag(.send, key: messageID, "conflict", "true")
                ChatMetrics.shared.end(.send, key: messageID)
                await notifyDelivered(row.messageID)
                return
            }
            row.lastError = String(describing: error)
            if NetworkErrorClassifier.isUnreachable(error) {
                // No network, not a refusal: park the row without spending an
                // attempt. Regaining the path clears `nextAttemptAt`.
                row.state = .pending
                row.nextAttemptAt = Date().addingTimeInterval(Self.idleCeiling)
                try? ctx.save()
                outboxLogger.notice("outbox offline, parked msgId=\(msgPrefix, privacy: .public) err=\(row.lastError ?? "", privacy: .public)")
                return
            }
            row.attemptCount += 1
            if Self.isPermanentFailure(error) {
                // The server understood and refused; sending the same request
                // again gets the same answer.
                row.state = .failed
                row.nextAttemptAt = nil
                try? ctx.save()
                ChatMetrics.shared.end(.send, key: messageID, outcome: .failed)
                outboxLogger.error("outbox FAILED (refused) msgId=\(msgPrefix, privacy: .public) err=\(row.lastError ?? "", privacy: .public)")
                return
            }
            if row.attemptCount >= Self.maxAttempts {
                row.state = .failed
                row.nextAttemptAt = nil
                ChatMetrics.shared.end(.send, key: messageID, outcome: .failed)
                outboxLogger.error("outbox FAILED (budget exhausted) msgId=\(msgPrefix, privacy: .public) attempts=\(row.attemptCount, privacy: .public) err=\(row.lastError ?? "", privacy: .public)")
            } else {
                let delay = Self.backoff(forAttempt: row.attemptCount)
                row.state = .pending
                row.nextAttemptAt = Date().addingTimeInterval(delay)
                outboxLogger.notice("outbox retry scheduled msgId=\(msgPrefix, privacy: .public) attempts=\(row.attemptCount, privacy: .public) backoff=\(delay, privacy: .public)s err=\(row.lastError ?? "", privacy: .public)")
            }
            try? ctx.save()
        }
    }

    /// Returns true when `error` is a 409 Conflict, meaning the server
    /// already processed the message (idempotent duplicate). The correct
    /// action is to mark the row delivered and stop retrying.
    static func isConflictError(_ error: Error) -> Bool {
        guard case let .requestFailed(status, _, _) = error as? CloudAPIError else { return false }
        return status == 409
    }

    /// 4xx answers that mean "this request will never succeed": malformed,
    /// forbidden, gone, unprocessable. 409 is handled before this (already
    /// stored). 401 (token refresh), 408 and 429 are worth retrying, as is
    /// every 5xx and every transport error.
    static func isPermanentFailure(_ error: Error) -> Bool {
        guard case let .requestFailed(status, _, _) = error as? CloudAPIError else { return false }
        return [400, 403, 404, 422].contains(status)
    }

    /// Schedule: 0.5, 1, 2, 4, 8, 16, then 30 capped.
    /// `attempt` is the post-bump counter (so the first failure passes
    /// `1`, returning 0.5 — wait half a second before retrying once).
    static func backoff(forAttempt attempt: Int) -> TimeInterval {
        let exp = max(0, attempt - 1)
        let base = pow(2.0, Double(min(exp, 6))) * 0.5
        return min(base, 30)
    }
}
