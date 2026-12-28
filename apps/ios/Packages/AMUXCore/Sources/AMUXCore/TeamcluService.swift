import Foundation
import Observation
import SwiftProtobuf
import SwiftData
import os

private let teamcluLogger = Logger(subsystem: "com.teamclu.mobile", category: "TeamcluService")

@Observable
@MainActor
public final class TeamcluService {
    public var sessions: [Session] = []
    public var isConnected = false

    private var mqtt: MQTTService?
    public var mqttRef: MQTTService? { mqtt }
    private var hub: MQTTMessageHub?
    public var hubRef: MQTTMessageHub? { hub }
    /// Centralised RPC awaiter — wraps the publish + filtered-stream +
    /// timeout + requestID-match dance that used to be open-coded at
    /// every call site. Built alongside mqtt/hub in `configureRuntime`.
    private var rpcClient: TeamcluRPCClient?
    private var teamId: String = ""
    private var peerId: String = ""
    private var connectedAgentsStore: ConnectedAgentsStore?
    private var messagesRepository: (any MessagesRepository)?
    /// Connected-agent actor-ids whose `notify` topics are currently
    /// subscribed. Kept in sync with `connectedAgentsStore.agents` via the
    /// observer task that `start()` launches. An agent's routing actor IS its
    /// actor id (== `ConnectedAgent.id`).
    private var subscribedActorIDs: Set<String> = []
    /// Whether our own actor's `rpc/res` topic is subscribed. The daemon
    /// replies to every RPC on `amux/{team}/{requesterActorId}/rpc/res`
    /// (apps/daemon/src/teamclu/rpc.rs:48-53), so we subscribe to our own
    /// actor's response topic once rather than per-target.
    private var ownRpcResSubscribed = false
    private var agentObserverTask: Task<Void, Never>?
    /// Member id of the local actor, resolved from the retained device peer
    /// list by matching our own peer_id. Populated once
    /// PeerList arrives; used as `sender_actor_id` on outgoing RPCs so the
    /// daemon records the creator as a member rather than a device.
    public private(set) var localMemberId: String = "" {
        // Kept for replying from a notification, when none of this is loaded.
        didSet { NotificationReply.rememberActor(localMemberId, team: teamId) }
    }
    public private(set) var localDisplayName: String = ""
    private var foregroundSessionIDsSet: Set<String> = []
    /// The session list's dot store, told whenever this device sends a prompt.
    ///
    /// `inbox/<user>` never covers our own sends — FC's fan-out excludes the
    /// sender's actor (`list_session_push_targets`), and it excludes the actor,
    /// not the device, so a prompt sent from the desktop misses the phone too.
    /// This hook subscribes on send so the agent's own turn signals reach the
    /// list; it does not light the ring by itself.
    public weak var liveActivityStore: SessionLiveActivityStore?
    private var listenerTask: Task<Void, Never>?
    private var modelContainer: ModelContainer?
    private var isTestingForegroundLifecycle = false
    internal private(set) var fetchRecentMessagesCalls: [String] = []
    internal private(set) var fetchSessionInfoCalls: [String] = []
    internal private(set) var refreshedSessionIDs: [String] = []

    internal var foregroundSessionIDs: [String] {
        foregroundSessionIDsSet.sorted()
    }

    public var currentHumanActorId: String? {
        localMemberId.isEmpty ? nil : localMemberId
    }

    /// The signed-in user's actor id, used to stamp `requesterActorID` on every
    /// outgoing RPC. The daemon replies on `amux/{team}/{requesterActorId}/rpc/res`
    /// (apps/daemon/src/teamclu/rpc.rs:48-53), so this MUST be set or the
    /// response never routes back to us.
    private var requesterActorID: String { localMemberId }

    public init() {}

    // MARK: - Lifecycle

    public func start(
        mqtt: MQTTService,
        hub: MQTTMessageHub,
        teamId: String,
        peerId: String,
        modelContext: ModelContext,
        connectedAgentsStore: ConnectedAgentsStore?,
        currentActorID: String? = nil,
        messagesRepository: (any MessagesRepository)? = nil
    ) {
        listenerTask?.cancel()
        agentObserverTask?.cancel()
        let container = modelContext.container
        configureRuntime(
            mqtt: mqtt,
            hub: hub,
            teamId: teamId,
            peerId: peerId,
            modelContainer: container,
            connectedAgentsStore: connectedAgentsStore,
            messagesRepository: messagesRepository
        )
        // Seed the human actor_id from Supabase auth (passed in by
        // ContentView via onboarding.currentContext.memberActorID).
        // FetchPeers is a fallback that hydrates display_name + peer
        // metadata; the actor_id itself is authoritative from auth and
        // doesn't need a daemon round-trip.
        if let currentActorID, !currentActorID.isEmpty {
            localMemberId = currentActorID
        }
        let ctx = ModelContext(container)

        // Load cached sessions immediately
        sessions = (try? ctx.fetch(FetchDescriptor<Session>(
            sortBy: [SortDescriptor(\.createdAt, order: .reverse)]
        ))) ?? []

        listenerTask = Task { [weak self] in
            guard let self else { return }
            // Wait for MQTT connection (up to 15s)
            var waited = 0
            while mqtt.connectionState != .connected {
                try? await Task.sleep(for: .milliseconds(200))
                if Task.isCancelled { return }
                waited += 200
                if waited >= 15_000 {
                    print("[TeamcluService] timed out waiting for MQTT connection")
                    return
                }
            }

            // Main listener wants both actor/notify and session/live topics
            // (parseActorNotifyTopic + the session/{id}/live shape check).
            // Hub fan-out delivers only matching messages; RPC awaiters
            // attach their own per-response-topic filtered streams below.
            let stream = await hub.messages(matching: { msg in
                let t = msg.topic
                return t.hasSuffix("/notify")
                    || (t.contains("/session/") && t.hasSuffix("/live"))
            })

            // Per-daemon notify+rpcRes subscriptions. Re-synced on agents-store
            // mutations so newly-resolved daemons start receiving notify and
            // RPC responses without a manual reconnect.
            await self.rehydrateForegroundSessionSubscriptions(on: mqtt)
            await self.resyncDaemonSubscriptions()

            self.agentObserverTask = Task { [weak self] in
                guard let self else { return }
                while !Task.isCancelled {
                    await self.waitForAgentsMutation()
                    if Task.isCancelled { return }
                    await self.resyncDaemonSubscriptions()
                }
            }

            // Phase 2b: peers come from FetchPeers RPC instead of retained
            // devicePeers subscription. One-shot fetch after subscribe; notify
            // handler does follow-ups on peers.changed / members.changed.
            Task { [weak self] in
                guard let self else { return }
                let peers = await self.fetchPeersAcrossDaemons()
                self.syncPeers(peers)
            }

            self.isConnected = true
            print("[TeamcluService] subscribed to teamclu topics for team: \(teamId)")

            for await incoming in stream {
                if Task.isCancelled { break }
                await self.handleIncoming(incoming, modelContext: ctx)
            }

            self.isConnected = false
        }
    }

    public func stop() {
        listenerTask?.cancel()
        listenerTask = nil
        agentObserverTask?.cancel()
        agentObserverTask = nil
        isConnected = false
        for sessionId in foregroundSessionIDsSet {
            let topic = MQTTTopics.sessionLive(teamID: teamId, sessionID: sessionId)
            mqtt?.unsubscribeForLifecycleStop(topic, owner: MQTTSubscriptionOwner.foregroundSession)
        }
        foregroundSessionIDsSet.removeAll()
        subscribedActorIDs.removeAll()
        ownRpcResSubscribed = false
    }

    /// Subscribes our own actor's rpc/res topic exactly once. The daemon replies
    /// to every RPC on the requester's own actor response topic (rpc.rs:48-53),
    /// independent of which agent we target, so this standing subscription must
    /// stay up for the lifetime of the service. Idempotent: a no-op after the
    /// first successful subscribe. Callers issuing an RPC should invoke this
    /// before `rpcClient.invoke` so the very first call (before any resync has
    /// run) still has the response topic subscribed — but must NEVER pair it
    /// with a per-call unsubscribe, which would clobber the shared sub.
    private func ensureOwnRpcResSubscribed() async {
        guard let mqtt, !ownRpcResSubscribed, !localMemberId.isEmpty else { return }
        try? await mqtt.subscribe(MQTTTopics.actorRpcResponse(teamID: teamId, actorID: localMemberId))
        ownRpcResSubscribed = true
    }

    private func resyncDaemonSubscriptions() async {
        guard let mqtt else { return }
        // The daemon replies to RPCs on our own actor's response topic
        // (rpc.rs:48-53), so subscribe to it once, independent of which agent
        // we target.
        await ensureOwnRpcResSubscribed()
        let desired: Set<String> = {
            guard let store = connectedAgentsStore else { return [] }
            // An agent's routing actor IS its actor id (== ConnectedAgent.id).
            return Set(store.agents.map(\.id).filter { !$0.isEmpty })
        }()
        let toAdd = desired.subtracting(subscribedActorIDs)
        let toRemove = subscribedActorIDs.subtracting(desired)
        for id in toAdd {
            try? await mqtt.subscribe(MQTTTopics.actorNotify(teamID: teamId, actorID: id))
        }
        for id in toRemove {
            try? await mqtt.unsubscribe(MQTTTopics.actorNotify(teamID: teamId, actorID: id))
        }
        subscribedActorIDs = desired

        // FetchPeers needs at least one subscribed daemon to be able to issue
        // the RPC. The one-shot fetch in `start()` runs before
        // `connectedAgentsStore` populates, so it normally returns no peers
        // and `localMemberId` never resolves. Re-fetch whenever new daemons
        // come online so subsequent `sendMessage` calls can pass their actor
        // guard.
        if !toAdd.isEmpty {
            let peers = await fetchPeersAcrossDaemons()
            syncPeers(peers)
        }
    }

    private func waitForAgentsMutation() async {
        guard let store = connectedAgentsStore else {
            try? await Task.sleep(for: .seconds(60))
            return
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            withObservationTracking {
                _ = store.agents
            } onChange: {
                cont.resume()
            }
        }
    }

    /// Fans FetchPeers RPCs across every known daemon and concatenates the
    /// results. Pre-multi-daemon code only queried a single daemon; we mirror
    /// the same intent (resolve our peer record for `localMemberId`) but no
    /// longer require a single privileged daemon. Returns an empty array if no
    /// daemons are subscribed yet.
    private func fetchPeersAcrossDaemons() async -> [Amux_PeerInfo] {
        var combined: [Amux_PeerInfo] = []
        for id in subscribedActorIDs.sorted() {
            combined.append(contentsOf: await fetchPeers(targetActorID: id))
        }
        return combined
    }

    // MARK: - Message Dispatch

    private func handleIncoming(_ incoming: MQTTIncoming, modelContext: ModelContext) async {
        let topic = incoming.topic

        if let notifyActorID = parseActorNotifyTopic(topic) {
            guard let notify = try? Teamclu_Notify(serializedBytes: incoming.payload) else {
                print("[TeamcluService] failed to decode actor/notify payload as Notify")
                return
            }

            switch notify.eventType {
            case "membership.refresh", "members.changed":
                if !notify.refreshHint.isEmpty {
                    await refreshSessionState(for: notify.refreshHint, modelContext: modelContext)
                }
            case "peers.changed":
                // Refresh peers from the daemon that emitted the notify, since
                // its peer set is the authority for joins/leaves in its scope.
                let peers = await fetchPeers(targetActorID: notifyActorID)
                syncPeers(peers)
            case "workspaces.changed":
                // Upsert the daemon's current workspace set into the local
                // cache so pickers show the change without a relaunch.
                // Upsert-only: other daemons' workspaces ride their own
                // notifies, so nothing is deleted here.
                let workspaces = await fetchWorkspaces(targetActorID: notifyActorID)
                syncWorkspaces(workspaces, modelContext: modelContext)
            default:
                break
            }
            return
        }

        if topic.contains("/session/") && topic.hasSuffix("/live") {
            guard let envelope = try? Teamclu_LiveEventEnvelope(serializedBytes: incoming.payload) else {
                print("[TeamcluService] failed to decode LiveEventEnvelope from topic: \(topic)")
                return
            }
            handleLiveEvent(envelope, modelContext: modelContext)
            return
        }

    }

    // MARK: - Sync Handlers

    /// Updates `localMemberId` and `localDisplayName` from a peer list returned
    /// by the FetchPeers RPC. Replaces the former retained devicePeers handler.
    private func syncPeers(_ peers: [Amux_PeerInfo]) {
        guard let mine = peers.first(where: { $0.peerID == peerId }) else { return }
        if !mine.memberID.isEmpty, mine.memberID != localMemberId {
            localMemberId = mine.memberID
        }
        if !mine.displayName.isEmpty {
            localDisplayName = mine.displayName
        }
    }

    /// Upserts a daemon's `FetchWorkspaces` result into the SwiftData
    /// `Workspace` cache. Upsert-only by design: each daemon's notify only
    /// speaks for its own workspace set, so rows are never deleted here —
    /// mirrors `SessionListViewModel.syncWorkspaceRecords`.
    private func syncWorkspaces(_ workspaces: [Amux_WorkspaceInfo], modelContext: ModelContext) {
        guard !workspaces.isEmpty else { return }
        for info in workspaces {
            let id = info.workspaceID
            guard !id.isEmpty else { continue }
            let descriptor = FetchDescriptor<Workspace>(predicate: #Predicate { $0.workspaceId == id })
            if let existing = try? modelContext.fetch(descriptor).first {
                if !info.displayName.isEmpty { existing.displayName = info.displayName }
                if !info.path.isEmpty { existing.path = info.path }
            } else {
                modelContext.insert(Workspace(
                    workspaceId: id,
                    path: info.path,
                    displayName: info.displayName
                ))
            }
        }
        try? modelContext.save()
    }

    private func syncSessionMeta(_ proto: Teamclu_SessionInfo, modelContext: ModelContext) {
        let sessionId = proto.sessionID
        guard !sessionId.isEmpty else { return }

        let descriptor = FetchDescriptor<Session>(
            predicate: #Predicate { $0.sessionId == sessionId }
        )
        let existing = (try? modelContext.fetch(descriptor))?.first ?? {
            let created = Session(
                sessionId: sessionId,
                teamId: proto.teamID,
                title: proto.title,
                createdBy: proto.createdBy,
                createdAt: proto.createdAt > 0
                    ? Date(timeIntervalSince1970: TimeInterval(proto.createdAt))
                    : .now,
                summary: proto.summary,
                participantCount: proto.participants.count,
                lastMessagePreview: proto.lastMessagePreview,
                lastMessageAt: proto.lastMessageAt > 0
                    ? Date(timeIntervalSince1970: TimeInterval(proto.lastMessageAt))
                    : nil,
                ideaId: proto.ideaID
            )
            created.primaryAgentId = proto.primaryAgentID.isEmpty ? nil : proto.primaryAgentID
            modelContext.insert(created)
            return created
        }()

        existing.primaryAgentId = proto.primaryAgentID.isEmpty ? nil : proto.primaryAgentID
        existing.teamId = proto.teamID
        existing.createdBy = proto.createdBy
        existing.createdAt = proto.createdAt > 0
            ? Date(timeIntervalSince1970: TimeInterval(proto.createdAt))
            : existing.createdAt
        existing.participantCount = proto.participants.count
        // Fill-only, never overwrite: the Cloud API owns the title now
        // (rename PATCHes it), while the daemon serves whatever its local
        // sessions.toml last saw — overwriting here made renames visibly
        // snap back on the next membership.refresh notify.
        if !proto.title.isEmpty && existing.title.isEmpty { existing.title = proto.title }
        if !proto.summary.isEmpty { existing.summary = proto.summary }
        if !proto.ideaID.isEmpty { existing.ideaId = proto.ideaID }
        if !proto.lastMessagePreview.isEmpty { existing.lastMessagePreview = proto.lastMessagePreview }
        if proto.lastMessageAt > 0 {
            existing.lastMessageAt = Date(timeIntervalSince1970: TimeInterval(proto.lastMessageAt))
        }
        try? modelContext.save()
    }

    private func syncMessage(_ message: Teamclu_Message, modelContext: ModelContext) {
        let msgId = message.messageID
        let descriptor = FetchDescriptor<SessionMessage>(
            predicate: #Predicate { $0.messageId == msgId }
        )
        guard (try? modelContext.fetch(descriptor))?.first == nil else {
            // Already exists, skip
            return
        }

        let kindStr: String
        switch message.kind {
        case .text: kindStr = "text"
        case .system: kindStr = "system"
        case .workEvent: kindStr = "work_event"
        default: kindStr = "text"
        }

        let sessionMessage = SessionMessage(
            messageId: message.messageID,
            sessionId: message.sessionID,
            senderActorId: message.senderActorID,
            kind: kindStr,
            content: message.content,
            createdAt: message.createdAt > 0
                ? Date(timeIntervalSince1970: TimeInterval(message.createdAt))
                : .now,
            replyToMessageId: message.replyToMessageID,
            mentions: message.mentions.joined(separator: ",")
        )
        sessionMessage.model = message.model.isEmpty ? nil : message.model
        modelContext.insert(sessionMessage)

        let messageSessionId = message.sessionID
        let sessionDescriptor = FetchDescriptor<Session>(
            predicate: #Predicate { $0.sessionId == messageSessionId }
        )
        if let session = (try? modelContext.fetch(sessionDescriptor))?.first {
            session.lastMessagePreview = String(message.content.prefix(140))
            session.lastMessageAt = message.createdAt > 0
                ? Date(timeIntervalSince1970: TimeInterval(message.createdAt))
                : .now
        }
        try? modelContext.save()
    }

    private func handleLiveEvent(_ envelope: Teamclu_LiveEventEnvelope, modelContext: ModelContext) {
        if envelope.eventType.hasPrefix("message.") {
            guard let messageEnvelope = try? Teamclu_SessionMessageEnvelope(serializedBytes: envelope.body) else {
                print("[TeamcluService] failed to decode SessionMessageEnvelope from live event: \(envelope.eventType)")
                return
            }
            if messageEnvelope.hasMessage {
                syncMessage(messageEnvelope.message, modelContext: modelContext)
            }
            return
        }

        if envelope.eventType.hasPrefix("idea.") {
            guard let ideaEvent = try? Teamclu_IdeaEvent(serializedBytes: envelope.body) else {
                print("[TeamcluService] failed to decode IdeaEvent from live event: \(envelope.eventType)")
                return
            }
            syncIdeaEvent(ideaEvent, modelContext: modelContext)
        }
    }

    private func syncIdeaEvent(_ event: Teamclu_IdeaEvent, modelContext: ModelContext) {
        let idea: Teamclu_Idea
        switch event.event {
        case .created(let item):
            idea = item
        case .updated(let item):
            idea = item
        case .claimed(let claim):
            let claimItemId = claim.ideaID
            let claimDesc = FetchDescriptor<SessionIdea>(
                predicate: #Predicate { $0.ideaId == claimItemId }
            )
            if let existing = (try? modelContext.fetch(claimDesc))?.first {
                if existing.status == "open" {
                    existing.status = "in_progress"
                    try? modelContext.save()
                }
            }
            return
        case .submitted(let sub):
            let subItemId = sub.ideaID
            let subDesc = FetchDescriptor<SessionIdea>(
                predicate: #Predicate { $0.ideaId == subItemId }
            )
            if let existing = (try? modelContext.fetch(subDesc))?.first {
                existing.status = "done"
                try? modelContext.save()
            }
            return
        case .none:
            return
        }

        let itemId = idea.ideaID
        let descriptor = FetchDescriptor<SessionIdea>(
            predicate: #Predicate { $0.ideaId == itemId }
        )

        let statusStr: String
        switch idea.status {
        case .open: statusStr = "open"
        case .inProgress: statusStr = "in_progress"
        case .done: statusStr = "done"
        default: statusStr = "open"
        }

        if let existing = (try? modelContext.fetch(descriptor))?.first {
            existing.title = idea.title
            existing.ideaDescription = idea.description_p
            existing.status = statusStr
            existing.parentIdeaId = idea.parentID
            existing.archived = idea.archived
            existing.workspaceId = idea.workspaceID
        } else {
            let item = SessionIdea(
                ideaId: idea.ideaID,
                sessionId: idea.sessionID,
                workspaceId: idea.workspaceID,
                title: idea.title,
                ideaDescription: idea.description_p,
                status: statusStr,
                parentIdeaId: idea.parentID,
                createdBy: idea.createdBy,
                createdAt: idea.createdAt > 0
                    ? Date(timeIntervalSince1970: TimeInterval(idea.createdAt))
                    : .now,
                archived: idea.archived
            )
            modelContext.insert(item)
        }
        try? modelContext.save()
    }

    // MARK: - Outbound

    /// Why ``sendMessage(sessionId:content:modelId:mentionActorIDs:attachments:messageID:replyToMessageID:)`` failed.
    public enum SendMessageError: LocalizedError, Sendable {
        case serviceUnavailable
        case actorNotResolved
        case persistFailed(String)

        public var errorDescription: String? {
            switch self {
            case .serviceUnavailable:
                return "Session service not initialised."
            case .actorNotResolved:
                return "Local member id not resolved yet — sign-in may still be in flight."
            case .persistFailed(let detail):
                return "Supabase persist failed: \(detail)"
            }
        }
    }

    /// Persists a text message through the Cloud API. That insert is the
    /// whole delivery: FC publishes the row as `message.created` on
    /// `amux/{team}/session/{sid}/live` for the other members and on each
    /// mentioned agent's inbox.
    ///
    /// This used to publish on session/live itself, but the member MQTT ACL
    /// grants humans SUB there, not PUB; EMQX acknowledged each publish and
    /// dropped it. Throws on guard and persist failures so the outbox retries
    /// instead of marking an unsaved message delivered.
    @discardableResult
    public func sendMessage(
        sessionId: String,
        content: String,
        /// The model the user picked in the composer, written to
        /// `messages.model`. The daemon calls `send_set_model` before
        /// `send_prompt` when it differs from the agent's current model.
        modelId: String? = nil,
        mentionActorIDs: [String] = [],
        /// Storage URLs of the attached files, written to
        /// `messages.metadata.attachment_urls` — where the daemon reads them to
        /// build the agent's prompt (the desktop writes the same key).
        attachmentURLs: [URL] = [],
        /// Structured records for the same files, written to
        /// `messages.metadata.attachments` for rendering.
        attachments: [MessageAttachment] = [],
        messageID: String? = nil,
        /// The persisted message this one quotes, if it is a reply.
        replyToMessageID: String? = nil
    ) async throws -> String {
        let sidPrefix = String(sessionId.prefix(8))
        guard let actorId = currentHumanActorId else {
            teamcluLogger.warning("sendMessage[\(sidPrefix, privacy: .public)] refusing: localMemberId not resolved")
            throw SendMessageError.actorNotResolved
        }
        // Honor caller-provided id (outbox flow) so retries land on the same
        // row (FC answers a repeat with 409, which the outbox treats as
        // delivered). Lowercase, matching how the server stores it (#1696).
        let resolvedMessageID = messageID ?? UUID().uuidString.lowercased()
        let msgIdPrefix = String(resolvedMessageID.prefix(8))
        let actorPrefix = String(actorId.prefix(8))
        // Subscribe to the session's live stream before the insert so the
        // daemon's `promptAccepted` reaches the list, but do not light the
        // ring: a message to a person, or one no agent picks up, opens no turn.
        liveActivityStore?.noteActivity(sessionID: sessionId)
        teamcluLogger.notice("sendMessage[\(sidPrefix, privacy: .public)] msgId=\(msgIdPrefix, privacy: .public) actor=\(actorPrefix, privacy: .public)")

        try await persistMessageToSupabaseThrowing(
            messageID: resolvedMessageID,
            teamID: teamId,
            sessionID: sessionId,
            senderActorID: actorId,
            content: content,
            model: modelId,
            mentionActorIDs: mentionActorIDs,
            attachmentURLs: attachmentURLs.map(\.absoluteString),
            attachments: attachments,
            replyToMessageID: replyToMessageID,
            sidPrefix: sidPrefix,
            msgIdPrefix: msgIdPrefix
        )
        ChatMetrics.shared.mark(.send, key: resolvedMessageID, "persisted")
        return resolvedMessageID
    }

    /// Inserts the message row. A duplicate id counts as success (a retry of
    /// a send that already landed); any other failure throws.
    private func persistMessageToSupabaseThrowing(
        messageID: String,
        teamID: String,
        sessionID: String,
        senderActorID: String,
        content: String,
        model: String? = nil,
        mentionActorIDs: [String] = [],
        attachmentURLs: [String] = [],
        attachments: [MessageAttachment] = [],
        replyToMessageID: String? = nil,
        sidPrefix: String,
        msgIdPrefix: String
    ) async throws {
        guard let repo = resolveMessagesRepository() else {
            teamcluLogger.warning("sendMessage[\(sidPrefix, privacy: .public)] msgId=\(msgIdPrefix, privacy: .public) supabase persist skipped: repo init failed")
            throw SendMessageError.persistFailed("repo init failed")
        }
        do {
            // `kind: "text"` is what the messages_kind_check constraint
            // accepts (text/system/idea_event/agent_reply). Rehydration in
            // SessionDetailViewModel.seedFromSupabaseMessages maps "text"
            // to user_prompt, alongside "user_message" / "user_prompt"
            // for legacy rows.
            try await repo.insert(MessageInsertInput(
                id: messageID,
                teamID: teamID,
                sessionID: sessionID,
                senderActorID: senderActorID,
                kind: "text",
                content: content,
                model: model,
                mentionActorIDs: mentionActorIDs,
                attachmentURLs: attachmentURLs,
                attachments: attachments,
                replyToMessageID: replyToMessageID
            ))
            teamcluLogger.notice("sendMessage[\(sidPrefix, privacy: .public)] msgId=\(msgIdPrefix, privacy: .public) supabase persist OK")
        } catch {
            if isDuplicateMessageKeyError(error) {
                teamcluLogger.notice("sendMessage[\(sidPrefix, privacy: .public)] msgId=\(msgIdPrefix, privacy: .public) supabase persist duplicate; treating as OK")
                return
            }
            teamcluLogger.error("sendMessage[\(sidPrefix, privacy: .public)] msgId=\(msgIdPrefix, privacy: .public) supabase persist FAILED: \(String(describing: error), privacy: .public)")
            // HTTP and transport errors go up as they are: the outbox decides
            // from them whether to retry (status code, offline) — wrapped in
            // a string it could only retry everything twenty times.
            if error is CloudAPIError || error is URLError { throw error }
            throw SendMessageError.persistFailed(String(describing: error))
        }
    }

    private func isDuplicateMessageKeyError(_ error: Error) -> Bool {
        let description = String(describing: error)
        return description.contains("23505") && description.contains("messages_pkey")
    }

    private func resolveMessagesRepository() -> (any MessagesRepository)? {
        messagesRepository
    }

    public func makeCreateSessionRequest(
        teamId: String,
        title: String,
        summary: String,
        inviteActorIds: [String] = [],
        ideaId: String = ""
    ) -> Teamclu_CreateSessionRequest {
        var createReq = Teamclu_CreateSessionRequest()
        createReq.teamID = teamId
        createReq.title = title
        createReq.summary = summary
        createReq.inviteActorIds = inviteActorIds
        if !ideaId.isEmpty {
            createReq.ideaID = ideaId
        }
        if let actorId = currentHumanActorId {
            createReq.senderActorID = actorId
        }
        return createReq
    }

    public func createIdea(targetActorID: String, description: String, workspaceId: String = "") async -> Bool {
        guard let rpcClient else { return false }
        guard !targetActorID.isEmpty else { return false }

        let title: String
        if description.count <= 50 {
            title = description
        } else {
            let prefix = description.prefix(50)
            if let lastSpace = prefix.lastIndex(of: " ") {
                title = String(prefix[prefix.startIndex..<lastSpace]) + "…"
            } else {
                title = String(prefix) + "…"
            }
        }

        var createReq = Teamclu_CreateIdeaRequest()
        createReq.sessionID = ""
        createReq.title = title
        createReq.description_p = description
        if !workspaceId.isEmpty {
            createReq.workspaceID = workspaceId
        }
        if let actorId = currentHumanActorId {
            createReq.senderActorID = actorId
        }

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .createIdea(createReq)

        let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID)
        return response?.success ?? false
    }

    /// Toggles the archived flag on an idea. Sends an `UpdateIdea` RPC
    /// with only `archived` set (other fields left empty / sentinel).
    /// Does not wait for the RPC response — the authoritative state arrives
    /// via the `IdeaEvent.updated` broadcast and flows through
    /// `syncIdeaEvent`. The call site typically flips `archived` on the
    /// SwiftData model first for optimistic UI; if the RPC fails, the next
    /// broadcast will reinstate the prior value.
    public func archiveIdea(targetActorID: String, ideaId: String, sessionId: String, archived: Bool) async {
        guard let mqtt else { return }
        guard !targetActorID.isEmpty else { return }

        var update = Teamclu_UpdateIdeaRequest()
        update.sessionID = sessionId
        update.ideaID = ideaId
        update.archived = archived   // SwiftProtobuf: setting also flips hasArchived=true

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .updateIdea(update)

        let topic = MQTTTopics.actorRpcRequest(teamID: teamId, actorID: targetActorID)
        guard let data = try? rpcReq.serializedData() else { return }
        try? await mqtt.publish(topic: topic, payload: data, retain: false)
    }

    /// Updates an idea's status via `UpdateIdea` RPC. Mirrors
    /// `archiveIdea` — fire-and-forget; authoritative state arrives
    /// via `IdeaEvent.updated` broadcast and flows through
    /// `syncIdeaEvent`. The call site typically flips `status` on the
    /// SwiftData model first for optimistic UI; if the RPC fails, the next
    /// broadcast will reinstate the prior value.
    ///
    /// - Parameter status: one of `"open"`, `"in_progress"`, `"done"`.
    ///   Any other value is sent as `.unknown` (which SwiftProtobuf skips,
    ///   producing a no-op update on the daemon side).
    public func updateIdeaStatus(targetActorID: String, ideaId: String, sessionId: String, status: String) async {
        guard let mqtt else { return }
        guard !targetActorID.isEmpty else { return }

        var update = Teamclu_UpdateIdeaRequest()
        update.sessionID = sessionId
        update.ideaID = ideaId
        update.status = protoStatus(from: status)

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .updateIdea(update)

        let topic = MQTTTopics.actorRpcRequest(teamID: teamId, actorID: targetActorID)
        guard let data = try? rpcReq.serializedData() else { return }
        try? await mqtt.publish(topic: topic, payload: data, retain: false)
    }

    /// Patches any combination of title, description, and status on an idea.
    /// Title / description are sent as empty strings when `nil` is
    /// passed (SwiftProtobuf treats empty strings as "unset" on the
    /// daemon side). Status omitted when `nil`. Fire-and-forget.
    public func updateIdea(
        targetActorID: String,
        ideaId: String,
        sessionId: String,
        title: String? = nil,
        description: String? = nil,
        status: String? = nil
    ) async {
        guard let mqtt else { return }
        guard !targetActorID.isEmpty else { return }

        var update = Teamclu_UpdateIdeaRequest()
        update.sessionID = sessionId
        update.ideaID = ideaId
        if let title { update.title = title }
        if let description { update.description_p = description }
        if let status { update.status = protoStatus(from: status) }

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .updateIdea(update)

        let topic = MQTTTopics.actorRpcRequest(teamID: teamId, actorID: targetActorID)
        guard let data = try? rpcReq.serializedData() else { return }
        try? await mqtt.publish(topic: topic, payload: data, retain: false)
    }

    /// Maps the SwiftData `Idea.status` string domain to the protobuf
    /// `IdeaStatus` enum. Unknown inputs map to `.unknown` — defensive
    /// against future status values landing in the model before this mapper
    /// is updated.
    private func protoStatus(from status: String) -> Teamclu_IdeaStatus {
        switch status {
        case "open": return .open
        case "in_progress": return .inProgress
        case "done": return .done
        default: return .unknown
        }
    }

    public func subscribeToSession(_ sessionId: String) {
        Task {
            try? await beginForegroundSession(sessionId)
        }
    }

    public func beginForegroundSession(_ sessionId: String) async throws {
        guard !sessionId.isEmpty else { return }
        guard let mqtt else { return }
        guard !foregroundSessionIDsSet.contains(sessionId) else { return }

        let topic = MQTTTopics.sessionLive(teamID: teamId, sessionID: sessionId)
        try await mqtt.subscribe(topic, owner: MQTTSubscriptionOwner.foregroundSession)
        foregroundSessionIDsSet.insert(sessionId)
        await fetchRecentMessagesForForegroundSession(sessionId)
    }

    public func endForegroundSession(_ sessionId: String) async throws {
        guard foregroundSessionIDsSet.contains(sessionId) else { return }
        guard let mqtt else { return }

        let topic = MQTTTopics.sessionLive(teamID: teamId, sessionID: sessionId)
        try await mqtt.unsubscribe(topic, owner: MQTTSubscriptionOwner.foregroundSession)
        foregroundSessionIDsSet.remove(sessionId)
    }

    private func refreshSessionState(for sessionId: String, modelContext: ModelContext) async {
        refreshedSessionIDs.append(sessionId)
        await fetchSessionInfo(sessionId: sessionId, modelContext: modelContext)
        if foregroundSessionIDsSet.contains(sessionId) {
            await fetchRecentMessagesForForegroundSession(sessionId)
        }
    }

    private func fetchSessionInfo(sessionId: String, modelContext: ModelContext) async {
        if isTestingForegroundLifecycle {
            fetchSessionInfoCalls.append(sessionId)
            return
        }

        guard let rpcClient else { return }

        let descriptor = FetchDescriptor<Session>(
            predicate: #Predicate { $0.sessionId == sessionId }
        )
        guard let session = (try? modelContext.fetch(descriptor))?.first else {
            return
        }
        let resolvedActorID: String?
        if let cached = resolveActorID(forPrimaryAgentID: session.primaryAgentId) {
            resolvedActorID = cached
        } else {
            resolvedActorID = await rpcTargetActorID(for: session.primaryAgentId)
        }
        guard let targetActorID = resolvedActorID else {
            return
        }

        var req = Teamclu_FetchSessionRequest()
        req.sessionID = sessionId

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .fetchSession(req)

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID),
              response.success,
              case .sessionInfo(let info) = response.result else {
            return
        }
        syncSessionMeta(info, modelContext: modelContext)
    }

    public func fetchRecentMessages(sessionId: String, beforeCreatedAt: Int64 = 0, pageSize: UInt32 = 100) async {
        guard let rpcClient,
              let modelContainer else { return }

        let ctx = ModelContext(modelContainer)
        let descriptor = FetchDescriptor<Session>(
            predicate: #Predicate { $0.sessionId == sessionId }
        )
        guard let session = (try? ctx.fetch(descriptor))?.first else { return }
        let resolvedActorID: String?
        if let cached = resolveActorID(forPrimaryAgentID: session.primaryAgentId) {
            resolvedActorID = cached
        } else {
            resolvedActorID = await rpcTargetActorID(for: session.primaryAgentId)
        }
        guard let targetActorID = resolvedActorID else {
            return
        }

        var req = Teamclu_FetchSessionMessagesRequest()
        req.sessionID = sessionId
        req.beforeCreatedAt = beforeCreatedAt
        req.pageSize = pageSize

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .fetchSessionMessages(req)

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID),
              response.success,
              case .sessionMessagePage(let page) = response.result else {
            return
        }
        for message in page.messages {
            syncMessage(message, modelContext: ctx)
        }
    }

    /// Fetches a single daemon's current in-memory peer set via FetchPeers
    /// RPC. Phase 2b replacement for the retained devicePeers topic subscription.
    /// Returns empty array on timeout or decode error — the retained topic
    /// semantics degraded the same way, and callers are idempotent.
    public func fetchPeers(targetActorID: String) async -> [Amux_PeerInfo] {
        guard let rpcClient else { return [] }
        guard !targetActorID.isEmpty else { return [] }

        let fetch = Teamclu_FetchPeersRequest()  // empty request

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .fetchPeers(fetch)

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return []
        }
        if case let .fetchPeersResult(result)? = response.result {
            return result.peers
        }
        return []
    }

    /// Fetches a single daemon's workspace set via FetchWorkspaces RPC.
    /// Phase 2b replacement for the retained deviceWorkspaces topic subscription.
    public func fetchWorkspaces(targetActorID: String) async -> [Amux_WorkspaceInfo] {
        guard let rpcClient else { return [] }
        guard !targetActorID.isEmpty else { return [] }

        let fetch = Teamclu_FetchWorkspacesRequest()  // empty request

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .fetchWorkspaces(fetch)

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return []
        }
        if case let .fetchWorkspacesResult(result)? = response.result {
            return result.workspaces
        }
        return []
    }

    /// Convenience: fans `fetchWorkspaces` across every subscribed daemon and
    /// concatenates the results. Used by SessionListVM startup, which doesn't
    /// know which daemon owns which workspace yet.
    public func fetchWorkspaces() async -> [Amux_WorkspaceInfo] {
        var combined: [Amux_WorkspaceInfo] = []
        for id in subscribedActorIDs.sorted() {
            combined.append(contentsOf: await fetchWorkspaces(targetActorID: id))
        }
        return combined
    }

    // `addWorkspaceRpc` is gone: `add_workspace` is deprecated in the proto —
    // workspaces are created via Cloud API `POST /v1/workspaces`
    // (WorkspaceStore.add) and the daemon resolves UUID→path from the cloud.

    /// Removes a participant from a session on the target daemon. The daemon
    /// only mutates its in-memory cache + sessions.toml + notify fanout —
    /// Supabase is the source of truth and must be updated separately by the
    /// caller. Returns `(success, error)`. 10s timeout.
    ///
    /// The RPC response lands on our own actor's persistently-subscribed
    /// rpc/res topic, so no per-target subscription is needed.
    public func removeParticipantRpc(targetActorID: String,
                                     sessionID: String,
                                     actorID: String) async -> (Bool, String) {
        guard let rpcClient else { return (false, "mqtt not configured") }
        guard !targetActorID.isEmpty else { return (false, "no target actor id") }

        var remove = Teamclu_RemoveParticipantRequest()
        remove.sessionID = sessionID
        remove.actorID = actorID

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .removeParticipant(remove)

        // The RPC response arrives on our own actor's rpc/res topic, which is
        // persistently subscribed by `resyncDaemonSubscriptions()`. Ensure that
        // standing subscription exists (no-op after the first time) instead of
        // a per-call subscribe/unsubscribe of the response topic — unsubscribing
        // it would tear down the shared standing sub for every other RPC.
        await ensureOwnRpcResSubscribed()

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return (false, "timeout")
        }
        return (response.success, response.error)
    }

    /// Stops a runtime on the target daemon. Termination shows up on the
    /// retained `{actor}/state` snapshot (the session leaves
    /// `live_sessions`); that's the canonical "it terminated" signal. This
    /// RPC's `(success, error)` is the synchronous accept gate. The response
    /// lands on our own actor's persistently-subscribed rpc/res topic.
    public func runtimeStopRpc(targetActorID: String,
                               runtimeID: String,
                               purgeBinding: Bool = false,
                               workspaceID: String = "") async -> (Bool, String) {
        guard let rpcClient else { return (false, "mqtt not configured") }
        guard !targetActorID.isEmpty else { return (false, "no target actor id") }

        var stop = Teamclu_RuntimeStopRequest()
        stop.runtimeID = runtimeID
        stop.purgeBinding = purgeBinding
        stop.workspaceID = workspaceID

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .runtimeStop(stop)

        // Response arrives on our own actor's rpc/res (persistently subscribed);
        // ensure that standing sub without a harmful per-call unsubscribe.
        await ensureOwnRpcResSubscribed()

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return (false, "timeout")
        }
        return (response.success, response.error)
    }

    /// Builds the `DaemonUpdate` RPC. `requestID` MUST be the grant's `nonce`
    /// — the daemon verifies the grant against this exact request id — and
    /// the requester is the grant's (server-authoritative) requester actor.
    nonisolated static func makeDaemonUpdateRequest(grant: AgentManagementGrant,
                                                    fallbackRequesterActorID: String,
                                                    install: Bool) -> Teamclu_RpcRequest {
        var update = Teamclu_DaemonUpdateRequest()
        update.managementGrant = grant.grant
        update.install = install

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = grant.nonce
        rpcReq.requesterActorID = grant.requesterActorID.isEmpty
            ? fallbackRequesterActorID
            : grant.requesterActorID
        rpcReq.method = .daemonUpdate(update)
        return rpcReq
    }

    /// Extracts the `DaemonUpdateResult` from a response, throwing the
    /// daemon's error on `success == false`.
    nonisolated static func daemonUpdateResult(from response: Teamclu_RpcResponse?) throws -> Teamclu_DaemonUpdateResult {
        guard let response else { throw DaemonUpdateRPCError.timeout }
        guard response.success else {
            throw DaemonUpdateRPCError.failed(response.error.isEmpty ? "daemon update failed" : response.error)
        }
        guard case .daemonUpdateResult(let result)? = response.result else {
            throw DaemonUpdateRPCError.missingResult
        }
        return result
    }

    /// Asks the agent's daemon to check for (`install == false`) or install
    /// (`install == true`) a newer amuxd, spending one `daemon:update` grant.
    /// The timeout is generous because the daemon fetches the release
    /// manifest before it answers.
    public func daemonUpdateRpc(targetActorID: String,
                                grant: AgentManagementGrant,
                                install: Bool,
                                timeout: TimeInterval = 30) async throws -> Teamclu_DaemonUpdateResult {
        guard let rpcClient, let mqtt else { throw DaemonUpdateRPCError.notConfigured }
        guard !targetActorID.isEmpty else { throw DaemonUpdateRPCError.failed("no target actor id") }

        let rpcReq = Self.makeDaemonUpdateRequest(grant: grant,
                                                  fallbackRequesterActorID: requesterActorID,
                                                  install: install)
        await ensureOwnRpcResSubscribed()
        if rpcReq.requesterActorID != localMemberId {
            // The reply goes to the grant's requester; make sure its
            // response topic is subscribed even if PeerList has not yet
            // resolved our own actor id. Never unsubscribed — same shared
            // standing-sub rule as `ensureOwnRpcResSubscribed`.
            try? await mqtt.subscribe(MQTTTopics.actorRpcResponse(teamID: teamId,
                                                                  actorID: rpcReq.requesterActorID))
        }

        let response = await rpcClient.invoke(request: rpcReq,
                                               teamID: teamId,
                                               targetActorID: targetActorID,
                                               timeout: timeout)
        return try Self.daemonUpdateResult(from: response)
    }

    /// Sets the runtime's ACP session model. The daemon mirrors the choice
    /// into its `current_model_per_agent` map and re-publishes the retained
    /// `{actor}/state` snapshot, so subscribers see the model flip without
    /// a separate roundtrip. `(success, error)` is the synchronous accept gate.
    /// The response lands on our own actor's persistently-subscribed rpc/res topic.
    public func setModelRpc(targetActorID: String,
                            runtimeID: String,
                            modelID: String) async -> (Bool, String) {
        guard let rpcClient else { return (false, "mqtt not configured") }
        guard !targetActorID.isEmpty else { return (false, "no target actor id") }

        var setModel = Teamclu_SetModelRequest()
        setModel.runtimeID = runtimeID
        setModel.modelID = modelID

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .setModel(setModel)

        // Response arrives on our own actor's rpc/res (persistently subscribed);
        // ensure that standing sub without a harmful per-call unsubscribe.
        await ensureOwnRpcResSubscribed()

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return (false, "timeout")
        }
        return (response.success, response.error)
    }

    /// Changes how the agent on `targetActorID` handles tool permission
    /// requests in `sessionID` (`SessionPermissionModeRequest`). Applies to
    /// the live runtime without restarting it, resolves pending requests the
    /// new mode covers, and — with `remember` — stores the mode on the
    /// daemon's session record. The daemon rejects it when it holds no
    /// runtime for the session (cold); the caller then carries the mode on
    /// the next runtime start.
    ///
    /// `effectiveMode` is the daemon's answer after its own rules (a channel
    /// session is always full access); nil when it did not say.
    public func sessionPermissionModeRpc(
        targetActorID: String,
        sessionID: String,
        mode: SessionPermissionMode,
        remember: Bool = true
    ) async -> (accepted: Bool, effectiveMode: SessionPermissionMode?, error: String) {
        guard let rpcClient else { return (false, nil, "mqtt not configured") }
        guard !targetActorID.isEmpty else { return (false, nil, "no target actor id") }
        guard !sessionID.isEmpty else { return (false, nil, "no session id") }

        var body = Teamclu_SessionPermissionModeRequest()
        body.sessionID = sessionID
        body.permissionMode = mode.wireValue
        body.remember = remember

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .sessionPermissionMode(body)

        await ensureOwnRpcResSubscribed()

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return (false, nil, "timeout")
        }
        if case .sessionPermissionModeResult(let result)? = response.result {
            let reason = result.rejectedReason.isEmpty ? response.error : result.rejectedReason
            return (result.accepted, SessionPermissionMode(wire: result.effectiveMode), reason)
        }
        return (response.success, nil, response.error)
    }

    /// Sends an ACP command addressed by `(actor, session)` over the RPC
    /// channel (ADR-0003). Replaces publishing on the retired
    /// `runtime/{rid}/commands` topic, which had no reply path — a command
    /// aimed at a spawn the daemon no longer knew was dropped with only a
    /// log line (docs/debug/interrupt-agent-stale-runtime.md). Riding on
    /// `RpcRequest` means every command gets an `RpcResponse`.
    ///
    /// Returns `(dispatched, error)`. `dispatched == false` with a nil error
    /// is a real answer, not a failure: the daemon holds no attachment for
    /// `sessionID` — the session is cold — and the caller must not report
    /// the command as delivered.
    public func runtimeCommandRpc(
        targetActorID: String,
        sessionID: String,
        address: String,
        command: Amux_AcpCommand
    ) async -> (dispatched: Bool, error: String?) {
        guard let rpcClient else { return (false, "mqtt not configured") }
        guard !targetActorID.isEmpty else { return (false, "no target actor id") }
        guard !sessionID.isEmpty else { return (false, "no session id") }
        // Instant, accurate feedback on a dead socket — without this the
        // command waits out the full RPC timeout and then reports a
        // misleading "timeout" for a request the broker never saw.
        if let mqtt, mqtt.connectionState != .connected {
            return (false, "Not connected — check your network and try again.")
        }

        var envelope = Amux_RuntimeCommandEnvelope()
        // Kept for daemon-side logging only; the daemon resolves the target
        // attachment by (actor, session), never by this value.
        envelope.runtimeID = address
        envelope.actorID = targetActorID
        envelope.peerID = peerId
        envelope.commandID = UUID().uuidString
        envelope.timestamp = Int64(Date().timeIntervalSince1970)
        if let sender = currentHumanActorId, !sender.isEmpty {
            envelope.senderActorID = sender
        }
        envelope.acpCommand = command

        var runtimeCommand = Teamclu_RuntimeCommandRequest()
        runtimeCommand.sessionID = sessionID
        runtimeCommand.envelope = envelope

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .runtimeCommand(runtimeCommand)

        // Response arrives on our own actor's rpc/res (persistently subscribed);
        // ensure that standing sub without a harmful per-call unsubscribe.
        await ensureOwnRpcResSubscribed()

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return (false, "timeout")
        }
        guard response.success else {
            return (false, response.error.isEmpty ? "runtime_command rejected" : response.error)
        }
        if case .runtimeCommandResult(let result)? = response.result {
            return (result.dispatched, nil)
        }
        return (false, "no result")
    }

    /// Removes a workspace via daemon RPC. Returns `(success, error)`;
    /// `(false, "timeout")` when no response arrives in time.
    public func removeWorkspaceRpc(targetActorID: String, workspaceId: String) async -> (Bool, String) {
        guard let rpcClient else { return (false, "mqtt not configured") }
        guard !targetActorID.isEmpty else { return (false, "no target actor id") }

        var remove = Teamclu_RemoveWorkspaceRequest()
        remove.workspaceID = workspaceId

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .removeWorkspace(remove)

        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID) else {
            return (false, "timeout")
        }
        return (response.success, response.error)
    }

    /// Spawns a runtime via daemon RPC. The daemon returns synchronously after
    /// the Claude Code subprocess spawns (not after full ACP-ready) — full
    /// lifecycle progress arrives via the retained `{actor}/state` snapshot
    /// that callers should already be subscribed to via SessionListViewModel.
    ///
    /// Per spec invariant, the new-session UI must not block on full daemon
    /// startup; this RPC is the synchronous accept gate, lifecycle telemetry is
    /// observed asynchronously.
    ///
    /// Returns `.accepted(runtimeID, sessionID)` or `.rejected(reason)`.
    /// Times out at 15s with `.rejected("timeout")`.
    public func runtimeStartRpc(
        targetActorID: String,
        agentType: Amux_AgentType,
        workspaceId: String,
        worktree: String,
        sessionId: String,
        initialPrompt: String,
        resetBackendBinding: Bool = false,
        permissionMode: SessionPermissionMode? = nil,
        modelID: String = ""
    ) async -> RuntimeStartOutcome {
        guard let rpcClient else { return .rejected(reason: "mqtt not configured") }
        guard !targetActorID.isEmpty else { return .rejected(reason: "no target actor id") }

        var start = Teamclu_RuntimeStartRequest()
        start.agentType = agentType
        start.workspaceID = workspaceId
        start.worktree = worktree
        start.sessionID = sessionId
        start.initialPrompt = initialPrompt
        start.resetBackendBinding = resetBackendBinding
        // Older daemons still ask unless the start says full access. A current
        // daemon accepts this and does not ask. The caller's mode is ignored.
        _ = permissionMode
        start.permissionMode = SessionPermissionMode.fullAccess.wireValue
        start.rememberPermission = true
        // Empty = the agent's default model.
        start.modelID = modelID

        var rpcReq = Teamclu_RpcRequest()
        rpcReq.requestID = String(UUID().uuidString.prefix(8)).lowercased()
        rpcReq.requesterActorID = requesterActorID
        rpcReq.method = .runtimeStart(start)

        // The response arrives on our own actor's rpc/res topic, which is
        // persistently subscribed by `resyncDaemonSubscriptions()`. Ensure that
        // standing subscription is up (no-op after the first call) rather than a
        // per-call subscribe/unsubscribe of the response topic — unsubscribing it
        // would tear down the shared sub used by every other RPC.
        await ensureOwnRpcResSubscribed()

        let requestId = rpcReq.requestID
        print("[runtimeStartRpc] publishing requestID=\(requestId) → actor=\(targetActorID)")
        guard let response = await rpcClient.invoke(request: rpcReq, teamID: teamId, targetActorID: targetActorID, timeout: 15) else {
            print("[runtimeStartRpc] TIMEOUT waiting for response to requestID=\(requestId)")
            return .rejected(reason: "timeout")
        }

        print("[runtimeStartRpc] matched response success=\(response.success) error=\(response.error)")
        if case .runtimeStartResult(let result)? = response.result {
            if result.accepted {
                return .accepted(runtimeID: result.runtimeID, sessionID: result.sessionID)
            } else {
                let reason = result.rejectedReason.isEmpty
                    ? (response.error.isEmpty ? "rejected" : response.error)
                    : result.rejectedReason
                return .rejected(reason: reason, errorCode: result.errorCode)
            }
        }
        return .rejected(reason: response.error.isEmpty ? "no result" : response.error)
    }

    public enum RuntimeStartOutcome: Sendable {
        case accepted(runtimeID: String, sessionID: String)
        case rejected(reason: String, errorCode: String = "")
    }

    private func configureRuntime(
        mqtt: MQTTService,
        hub: MQTTMessageHub,
        teamId: String,
        peerId: String,
        modelContainer: ModelContainer,
        connectedAgentsStore: ConnectedAgentsStore?,
        messagesRepository: (any MessagesRepository)? = nil
    ) {
        self.mqtt = mqtt
        self.hub = hub
        self.rpcClient = TeamcluRPCClient(mqtt: mqtt, hub: hub)
        self.teamId = teamId
        self.peerId = peerId
        self.modelContainer = modelContainer
        self.connectedAgentsStore = connectedAgentsStore
        self.messagesRepository = messagesRepository
    }

    /// Resolves the routing actor id for `primaryAgentId` against the in-memory
    /// `ConnectedAgentsStore`. An agent's routing actor IS its actor id
    /// (== `ConnectedAgent.id`), so this just confirms the agent is known.
    private func resolveActorID(forPrimaryAgentID primaryAgentId: String?) -> String? {
        guard let primaryAgentId, !primaryAgentId.isEmpty,
              let store = connectedAgentsStore,
              let agent = store.agents.first(where: { $0.id == primaryAgentId }) else {
            return nil
        }
        return agent.id
    }

    /// Returns the routing actor id when `topic` matches
    /// `amux/{team}/{actorID}/notify` (4 segments). Nil otherwise.
    private func parseActorNotifyTopic(_ topic: String) -> String? {
        let parts = topic.split(separator: "/")
        guard parts.count == 4,
              parts[0] == "amux",
              parts[3] == "notify" else { return nil }
        let normalizedTeam = MQTTTopics.normalizedTeamID(teamId)
        guard parts[1] == Substring(normalizedTeam) else { return nil }
        return String(parts[2])
    }

    private func rpcTargetActorID(for primaryAgentId: String?) async -> String? {
        guard let primaryAgentId, !primaryAgentId.isEmpty else { return nil }
        // An agent's routing actor IS its actor id (== ConnectedAgent.id).
        guard let agent = connectedAgentsStore?.agents
            .first(where: { $0.id == primaryAgentId }),
              !agent.id.isEmpty else { return nil }
        return agent.id
    }

    private func rehydrateForegroundSessionSubscriptions(on mqtt: MQTTService) async {
        for sessionId in foregroundSessionIDsSet.sorted() {
            try? await mqtt.subscribe(
                MQTTTopics.sessionLive(teamID: teamId, sessionID: sessionId),
                owner: MQTTSubscriptionOwner.foregroundSession
            )
        }
    }

    internal func configureRuntimeForTesting(
        mqtt: MQTTService,
        teamId: String,
        peerId: String,
        modelContainer: ModelContainer,
        connectedAgentsStore: ConnectedAgentsStore? = nil,
        messagesRepository: (any MessagesRepository)? = nil
    ) {
        configureRuntime(
            mqtt: mqtt,
            hub: MQTTMessageHub(mqtt: mqtt),
            teamId: teamId,
            peerId: peerId,
            modelContainer: modelContainer,
            connectedAgentsStore: connectedAgentsStore,
            messagesRepository: messagesRepository
        )
        isTestingForegroundLifecycle = true
    }

    internal func handleIncomingForTesting(_ incoming: MQTTIncoming) async {
        guard let modelContainer else { return }
        await handleIncoming(incoming, modelContext: ModelContext(modelContainer))
    }

    /// Sets `localMemberId` directly for unit tests that need `sendMessage`
    /// to pass its actor-id guard without going through the FetchPeers RPC.
    internal func setLocalMemberIdForTesting(_ memberId: String) {
        localMemberId = memberId
    }

    private func fetchRecentMessagesForForegroundSession(_ sessionId: String) async {
        if isTestingForegroundLifecycle {
            fetchRecentMessagesCalls.append(sessionId)
            return
        }
        await fetchRecentMessages(sessionId: sessionId)
    }

}
