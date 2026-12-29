import Foundation
import Observation
import SwiftData

// MARK: - SessionGroup

public struct SessionGroup: Identifiable {
    public let id: String
    public let title: String
    public var items: [Session]
}

extension Session {
    /// Sort/grouping key — most recent activity falls back to creation time.
    public var listDate: Date { lastMessageAt ?? createdAt }
}

@Observable @MainActor
public final class SessionListViewModel {
    /// Live attachments projected from every subscribed actor's `ActorPresence`
    /// retain, keyed `{actor}::{session}`. A session absent here is cold.
    public var attachments: [AgentAttachment] = []
    public var workspaces: [Workspace] = []
    public var sessions: [Session] = []
    public var isLoading = true
    public var searchText = ""
    /// Sessions whose cached messages contain `searchText`, refreshed by
    /// `updateContentSearch`. Local only: what this device has loaded.
    public private(set) var contentMatchSessionIDs: Set<String> = []
    private var task: Task<Void, Never>?
    private var inboxTask: Task<Void, Never>?
    /// The pending read-marker write for the session on screen; see
    /// `markFocusedSessionViewedSoon`.
    private var focusedReadTask: Task<Void, Never>?
    // Retained so markAsRead() can mutate the same context the ingest uses.
    private var ctx: ModelContext?


    public init() {}

    /// The session list's live-activity store. Held here because this view
    /// model already owns the `inbox/<user>` subscription, which is the one
    /// signal that says "something happened in session X" without the client
    /// having to watch every session.
    private weak var liveActivityStore: SessionLiveActivityStore?

    /// Written on every retained actor-state publish so presence dots have a
    /// broker-backed answer instead of heartbeat arithmetic. Held here because
    /// this view model already owns the only subscription to that topic.
    private var agentPresenceStore: AgentPresenceStore?

    public func start(mqtt: MQTTService,
                      hub: MQTTMessageHub,
                      teamID: String = "",
                      connectedAgentsStore: ConnectedAgentsStore?,
                      modelContext: ModelContext,
                      teamcluService: TeamcluService? = nil,
                      agentPresenceStore: AgentPresenceStore? = nil) {
        // Never clobber a live store with nil: start() is called from both
        // RootView and SessionsHome, and whichever ran last would otherwise
        // decide whether presence is recorded at all.
        if let agentPresenceStore { self.agentPresenceStore = agentPresenceStore }
        // Create a dedicated context from the same container for async work
        let container = modelContext.container
        let ctx = ModelContext(container)
        self.ctx = ctx

        // Load cached data immediately
        attachments = (try? ctx.fetch(FetchDescriptor<AgentAttachment>(sortBy: [SortDescriptor(\.lastEventTime, order: .reverse)]))) ?? []
        workspaces = (try? ctx.fetch(FetchDescriptor<Workspace>(sortBy: [SortDescriptor(\.displayName)]))) ?? []
        sessions = (try? ctx.fetch(FetchDescriptor<Session>(sortBy: [SortDescriptor(\.lastMessageAt, order: .reverse)]))) ?? []

        task?.cancel()

        // Each daemon publishes one retained `amux/{team}/{actor}/state`
        // carrying its whole presence: active backend, model catalogs, and the
        // sessions it currently holds an attachment for. One message per actor,
        // every field bounded — the per-spawn fan-out it replaced could not be
        // bounded because `runtime_id` was minted fresh on every start.
        task = Task { [weak self] in
            guard let self else { return }
            // Outer loop: each iteration represents a fresh MQTT connection
            // lifecycle. When the inner stream ends (disconnect clears
            // continuations), loop back, wait for reconnect, and resubscribe
            // so the broker re-delivers retained runtime/workspace lists.
            while !Task.isCancelled {
                var waited = 0
                while mqtt.connectionState != .connected {
                    try? await Task.sleep(for: .milliseconds(200))
                    if Task.isCancelled { return }
                    waited += 200
                    if waited >= 15_000 {
                        NSLog("[SessionListVM] timed out waiting for MQTT (state: %@)", String(describing: mqtt.connectionState))
                        isLoading = false
                        break
                    }
                }
                if Task.isCancelled { return }
                if mqtt.connectionState != .connected {
                    try? await Task.sleep(for: .seconds(1))
                    continue
                }

                // Hub-filtered stream: only actor-state topics for this team.
                // The per-actor subscriptions below decide which daemons the
                // broker actually delivers from; the predicate is the belt to
                // that suspenders.
                let stream = await hub.messages(matching: { [teamID] msg in
                    SessionListViewModel.parseActorStateTopic(msg.topic, teamID: teamID) != nil
                })

                // Per-agent subscription set, kept in sync with
                // connectedAgentsStore.agents via Observation tracking below.
                await self.resyncActorStateSubscriptions(
                    mqtt: mqtt,
                    teamID: teamID,
                    store: connectedAgentsStore
                )
                self.isLoading = false

                let observer = Task { [weak self] in
                    guard let self else { return }
                    while !Task.isCancelled {
                        await self.waitForAgentsMutation(store: connectedAgentsStore)
                        if Task.isCancelled { return }
                        await self.resyncActorStateSubscriptions(
                            mqtt: mqtt,
                            teamID: teamID,
                            store: connectedAgentsStore
                        )
                    }
                }

                if let teamcluService {
                    Task { [weak self] in
                        guard let self else { return }
                        let workspaces = await teamcluService.fetchWorkspaces()
                        self.syncWorkspaces(workspaces, modelContext: ctx)
                    }
                }

                for await msg in stream {
                    if let actorID = Self.parseActorStateTopic(msg.topic, teamID: teamID) {
                        guard let presence = try? ProtoMQTTCoder.decode(
                            Amux_ActorPresence.self, from: msg.payload
                        ) else { continue }

                        // Record presence from EVERY publish, the offline ones
                        // included. The daemon's Last Will is an ordinary
                        // encoded `ActorPresence { online: false }`, published
                        // retained by the broker the instant the connection
                        // drops (apps/daemon/src/mqtt/client.rs); a cleared
                        // retain is an empty payload, which decodes to the same
                        // defaults. This used to be dropped on the floor, which
                        // is why a dead agent kept a green dot until its
                        // heartbeat aged out.
                        self.agentPresenceStore?.record(actorID: actorID, online: presence.online)

                        // An empty payload carries no attachments either, so
                        // there is nothing to project — and projecting from it
                        // would prune live rows on a bare retain clear.
                        guard !msg.payload.isEmpty else { continue }
                        // Device catalog first; the default workspace's probed
                        // list while the catalog is still empty.
                        let catalog = presence.catalogModels.isEmpty
                            ? presence.defaultWorkspaceModels
                            : presence.catalogModels
                        self.agentPresenceStore?.recordCatalog(
                            actorID: actorID,
                            models: catalog.map { AvailableModel(id: $0.id, displayName: $0.displayName) }
                        )
                        self.syncActorPresence(presence, actorID: actorID, modelContext: ctx)
                        self.refreshSessions(modelContext: ctx)
                    }
                }
                observer.cancel()
                if Task.isCancelled { return }
                NSLog("[SessionListVM] stream ended, waiting to resubscribe…")
            }
        }
    }

    public func stop() {
        task?.cancel(); task = nil
        inboxTask?.cancel(); inboxTask = nil
    }

    // MARK: - Inbox red-dot subscription
    //
    // Server fans out a `{session_id, ts}` ping to `inbox/<actor_id>` after
    // every message INSERT in a session the actor belongs to (see FC
    // push-dispatch fan-out, PR #98). The client subscribes to this single
    // per-user topic and updates the local Session.hasUnread cache.
    // has_unread itself is computed server-side from `session_read_markers`
    // + `sessions.last_message_at` — see SupabaseSessionsRepository.

    /// Subscribes to `inbox/<userID>` on the MQTT broker and updates
    /// Session.hasUnread on each ping. Safe to call after start(); cancels
    /// any previous inbox subscription.
    ///
    /// `userID` is the **authenticated user id**, not the member actor id.
    /// FC publishes to `inbox/<auth user id>` (`push-dispatch.ts`), and the
    /// two are different UUIDs — subscribing with the actor id, as this did
    /// until 2026-09-21, yields a topic nothing is ever published to, so the
    /// unread dot and the list re-sort never fired on iOS at all.
    public func startInboxSubscription(
        mqtt: MQTTService,
        hub: MQTTMessageHub,
        userID: String,
        teamID: String,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext,
        liveActivityStore: SessionLiveActivityStore? = nil
    ) {
        if let liveActivityStore { self.liveActivityStore = liveActivityStore }
        guard !userID.isEmpty else {
            NSLog("[SessionListVM] startInboxSubscription: empty userID, skipping")
            return
        }
        let topic = "inbox/\(userID)"

        inboxTask?.cancel()
        let container = modelContext.container
        inboxTask = Task { [weak self] in
            guard let self else { return }
            let ctx = ModelContext(container)

            // Listen first, so a ping published the moment the SUBACK lands
            // is not missed.
            let stream = await hub.messages(matching: { msg in msg.topic == topic })

            // Subscribe until it takes — however long MQTT takes to come up —
            // and again after every reconnect. Giving up after one wait, as
            // this did (15 s), left the unread dot dead for the whole run.
            let subscriber = Task {
                await Self.keepSubscribed(topic: topic, mqtt: mqtt)
            }
            defer { subscriber.cancel() }

            for await msg in stream {
                if Task.isCancelled { return }
                switch parseInboxEnvelope(topic: msg.topic, payload: msg.payload, expectedUserID: userID) {
                case .success(let ping):
                    await self.applyInboxPing(ping, teamID: teamID, sessionsRepo: sessionsRepo, modelContext: ctx)
                case .failure(.ignoredHint):
                    break
                case .failure(let err):
                    NSLog("[SessionListVM] inbox: parse failed (%@)", String(describing: err))
                }
            }
        }
    }

    /// Subscribes to `topic`, retrying with backoff (1 s doubling to 30 s)
    /// until the broker acknowledges, then re-subscribes on every accepted
    /// connection. Runs until cancelled.
    nonisolated static func keepSubscribed(
        topic: String,
        mqtt: MQTTService,
        initialDelay: Duration = .seconds(1),
        maxDelay: Duration = .seconds(30)
    ) async {
        // Opened before the first attempt so a connect that lands during it
        // is not missed.
        let accepted = mqtt.connectionAccepted()
        var delay = initialDelay
        while !Task.isCancelled {
            if mqtt.connectionState == .connected {
                do {
                    try await mqtt.subscribe(topic)
                    NSLog("[SessionListVM] inbox: subscribed to %@", topic)
                    break
                } catch {
                    NSLog("[SessionListVM] inbox: subscribe failed (%@); retrying", String(describing: error))
                }
            }
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, maxDelay)
        }
        for await _ in accepted {
            if Task.isCancelled { return }
            // The broker forgot every subscription with the old connection.
            // `restoreSubscriptions` replays claimed topics too; this covers
            // the case where the replay's SUBSCRIBE was lost.
            try? await mqtt.subscribe(topic)
        }
    }

    @MainActor
    func applyInboxPing(
        _ ping: InboxPing,
        teamID: String,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext
    ) async {
        let sid = ping.sessionID
        let descriptor = FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == sid })

        // A roster hint is not a message. Leave unread and live activity alone.
        if ping.type == "session.participants" {
            return
        }

        // Only "message" (or no type: the original payload) is a new message.
        // Any other type this build does not know is ignored rather than read
        // as one, so the server can add ping types without lighting false
        // unread badges here.
        let isMessage = ping.type == nil || ping.type == "message"
        if ping.type != "read" && !isMessage {
            return
        }

        // A message means someone else moved in this session, which is the
        // trigger for watching its `session/live` feed. A "read" ping is this
        // user on another device clearing a badge, and says nothing about an
        // agent.
        if isMessage {
            liveActivityStore?.noteActivity(sessionID: sid)
        }

        if ping.type == "read" {
            // Another device marked this session read — clear the badge locally.
            if let session = try? modelContext.fetch(descriptor).first,
               session.hasUnread || session.unreadCount > 0 {
                session.hasUnread = false
                session.unreadCount = 0
                try? modelContext.save()
                reloadSessions(modelContext: modelContext)
            }
            return
        }

        // The user is looking at this session: the message is read as it
        // lands. Counting it would leave a badge waiting on the list when
        // they go back, and so would the server, whose marker still says
        // "read when opened" — so move that marker forward instead.
        if sid == CurrentSessionFocus.sessionID {
            markFocusedSessionViewedSoon(sessionId: sid, sessionsRepo: sessionsRepo)
            return
        }

        // type == "message" or nil (legacy) — a new message arrived. FC sends
        // it to everyone but the sender, so each one is one more message from
        // someone else: what the server's count measures.
        if let session = try? modelContext.fetch(descriptor).first {
            // Optimistic local update — the next list refresh replaces the
            // count with the server's. Capped where the server caps it.
            session.hasUnread = true
            session.unreadCount = min(session.unreadCount + 1, Self.unreadCountCap)
            try? modelContext.save()
            reloadSessions(modelContext: modelContext)
        }
        // An unknown session id (a brand-new session) gets its row, flag
        // included, from the next `listSessions` refresh. Fetching unread
        // flags here could not help: they only update rows that exist.
    }

    /// Clears the unread flag locally for immediate UI feedback and tells
    /// the server via `mark_current_actor_session_viewed`. Fire-and-forget:
    /// the server call's success is not awaited — the next inbox ping or
    /// list refresh will reconcile if the write was lost.
    @MainActor
    public func markSessionViewed(
        sessionId: String,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext,
        lastReadMessageId: String? = nil
    ) {
        let sid = sessionId
        let descriptor = FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == sid })
        if let session = try? modelContext.fetch(descriptor).first,
           session.hasUnread || session.unreadCount > 0 {
            session.hasUnread = false
            session.unreadCount = 0
            try? modelContext.save()
            reloadSessions(modelContext: modelContext)
        }
        if let repo = sessionsRepo {
            Task {
                try? await repo.markSessionViewed(sessionId: sid, lastReadMessageId: lastReadMessageId)
            }
        }
    }

    /// Moves the server read marker for the session on screen, once per burst:
    /// an agent reply arrives as several messages, and one write after the
    /// last of them covers them all (the marker is the server's `now()`).
    @MainActor
    private func markFocusedSessionViewedSoon(sessionId: String, sessionsRepo: SessionsRepository?) {
        guard let repo = sessionsRepo else { return }
        focusedReadTask?.cancel()
        focusedReadTask = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            try? await repo.markSessionViewed(sessionId: sessionId, lastReadMessageId: nil)
        }
    }

    /// Server cap on `unreadCount` (20261202000000); a client draws "99+".
    public static let unreadCountCap = 100

    /// Pins or unpins the session in this user's own list, on every device.
    /// Optimistic: the row moves at once and moves back if the server
    /// refuses.
    public func setSessionPinned(
        sessionId: String,
        pinned: Bool,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext
    ) async {
        let sid = sessionId
        let descriptor = FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == sid })
        guard let session = try? modelContext.fetch(descriptor).first, session.isPinned != pinned else { return }
        session.isPinned = pinned
        try? modelContext.save()
        reloadSessions(modelContext: modelContext)

        guard let repo = sessionsRepo else { return }
        do {
            try await repo.setSessionPinned(sessionId: sid, pinned: pinned)
        } catch {
            session.isPinned = !pinned
            try? modelContext.save()
            reloadSessions(modelContext: modelContext)
        }
    }

    /// Pins made before they were synced lived only in this device's
    /// SwiftData. The first refresh from a server that serves `pinnedAt`
    /// hands them back from `syncSessionRecords`; this sends them up once,
    /// and records that the team is done only when every one landed — a
    /// failure leaves the local pins in place for the next refresh to retry.
    public func uploadLocalPins(
        _ sessionIDs: [String],
        teamID: String,
        sessionsRepo: SessionsRepository,
        defaults: UserDefaults = .standard
    ) async {
        var allLanded = true
        for id in sessionIDs {
            do {
                try await sessionsRepo.setSessionPinned(sessionId: id, pinned: true)
            } catch {
                allLanded = false
            }
        }
        if allLanded {
            defaults.set(true, forKey: Self.localPinsUploadedKey(teamID: teamID))
        }
    }

    public static func localPinsUploadedKey(teamID: String) -> String {
        "sessionPins.uploaded.v1.\(teamID)"
    }

    /// Flags the session unread again — optimistic local flip for instant
    /// row feedback, then the server rewind so other devices agree. Unlike
    /// `markSessionViewed` the remote write is awaited: a failed rewind
    /// must roll the local flag back, otherwise the red dot would silently
    /// vanish on the next list refresh anyway.
    @MainActor
    public func markSessionUnread(
        sessionId: String,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext
    ) async {
        let sid = sessionId
        let descriptor = FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == sid })
        guard let session = try? modelContext.fetch(descriptor).first, !session.hasUnread else { return }
        session.hasUnread = true
        try? modelContext.save()
        reloadSessions(modelContext: modelContext)

        guard let repo = sessionsRepo else { return }
        do {
            try await repo.markSessionUnread(sessionId: sid)
        } catch {
            session.hasUnread = false
            try? modelContext.save()
            reloadSessions(modelContext: modelContext)
        }
    }

    /// Renames the session for every participant. Optimistic: the local row
    /// flips immediately and reverts if the server rejects the change.
    public func renameSession(
        sessionId: String,
        newTitle: String,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext
    ) async {
        let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        let sid = sessionId
        let descriptor = FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == sid })
        guard let session = try? modelContext.fetch(descriptor).first, session.title != title else { return }
        let previous = session.title
        session.title = title
        try? modelContext.save()
        reloadSessions(modelContext: modelContext)

        guard let repo = sessionsRepo else { return }
        do {
            try await repo.renameSession(sessionId: sid, title: title)
        } catch {
            session.title = previous
            try? modelContext.save()
            reloadSessions(modelContext: modelContext)
        }
    }

    /// Archives the session server-side (`archived_at`), removing it from
    /// every device's list — not just this one. The local flag mirrors the
    /// change so the row hides immediately; the next server sync deletes the
    /// cached row for real. Reverts the local flag if the server rejects.
    public func archiveSession(
        sessionId: String,
        sessionsRepo: SessionsRepository?,
        modelContext: ModelContext
    ) async {
        let sid = sessionId
        let descriptor = FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == sid })
        guard let session = try? modelContext.fetch(descriptor).first, !session.isArchived else { return }
        session.isArchived = true
        try? modelContext.save()
        reloadSessions(modelContext: modelContext)

        guard let repo = sessionsRepo else { return }
        do {
            try await repo.setSessionArchived(sessionId: sid, archivedAt: Date())
        } catch {
            session.isArchived = false
            try? modelContext.save()
            reloadSessions(modelContext: modelContext)
        }
    }

    /// Clears the unread badge for the given runtime in the same ModelContext
    /// the ingest uses, so the session list row updates immediately.
    /// Clears the local unread dot for a session. The authoritative flag is
    /// server-computed and arrives on the next list fetch; this just stops the
    /// dot lingering between opening the session and that refresh.
    public func markAsRead(sessionId: String) {
        guard !sessionId.isEmpty,
              let session = sessions.first(where: { $0.sessionId == sessionId }),
              session.hasUnread || session.unreadCount > 0 else { return }
        SessionOpenUnreadCounts.shared.record(session.unreadCount, for: sessionId)
        session.hasUnread = false
        session.unreadCount = 0
        try? ctx?.save()
    }

    /// Diffs the desired agent actor-id set against the currently subscribed
    /// set and adjusts `{actor}/state` subscriptions accordingly. Idempotent.
    private func resyncActorStateSubscriptions(
        mqtt: MQTTService,
        teamID: String,
        store: ConnectedAgentsStore?
    ) async {
        let desired: Set<String> = {
            guard let store else { return [] }
            return Set(store.agents.map(\.id).filter { !$0.isEmpty })
        }()
        // Diagnostic: if `desired` is empty we never subscribe to any actor
        // state topic, which is the single most common reason slash commands
        // never reach the composer popup (the daemon's retained state with
        // availableCommands never gets delivered).
        // Either ConnectedAgentsStore hasn't reloaded yet, or an agent
        // arrived with an empty actor id (its routing actor == its id).
        let agentCount = store?.agents.count ?? 0
        let missingActorCount = (store?.agents ?? []).filter {
            $0.id.isEmpty
        }.count
        NSLog("[SessionListVM] resync subs: desired=%d agents=%d missing-actor=%d",
              desired.count, agentCount, missingActorCount)
        let toAdd = desired.subtracting(subscribedActorIDs)
        let toRemove = subscribedActorIDs.subtracting(desired)
        for id in toAdd {
            let actorTopic = MQTTTopics.actorState(teamID: teamID, actorID: id)
            try? await mqtt.subscribe(actorTopic)
            NSLog("[SessionListVM] subscribed to %@", actorTopic)
        }
        for id in toRemove {
            try? await mqtt.unsubscribe(MQTTTopics.actorState(teamID: teamID, actorID: id))
        }
        subscribedActorIDs = desired
    }

    /// Suspends until any tracked property of `store.agents` mutates. Returns
    /// immediately if the store is nil.
    private func waitForAgentsMutation(store: ConnectedAgentsStore?) async {
        guard let store else {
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

    /// Returns the actor-id when `topic` matches `amux/{team}/{actor}/state`
    /// (4 segments) — the one retained topic per actor. `nonisolated` so the
    /// MQTTMessageHub predicate (running on the hub actor) can call it without
    /// hopping to the main actor for what is pure string-splitting.
    nonisolated static func parseActorStateTopic(_ topic: String, teamID: String) -> String? {
        let parts = topic.split(separator: "/")
        guard parts.count == 4, parts[0] == "amux", parts[3] == "state" else { return nil }
        let normalizedTeam = MQTTTopics.normalizedTeamID(teamID)
        guard parts[1] == Substring(normalizedTeam) else { return nil }
        return String(parts[2])
    }



    /// Ingest the one retained topic per actor, projecting each attached
    /// session into an `AgentAttachment` row.
    ///
    /// Rows are keyed `(actor, session)`, not by a spawn id. A spawn id is
    /// minted per start and stale the moment it is recorded, whereas exactly
    /// one attachment serves a session per actor at a time.
    ///
    /// A session absent from `live_sessions` is pruned rather than left behind:
    /// absence is the signal for "cold", i.e. the next message will spawn.
    private func syncActorPresence(
        _ presence: Amux_ActorPresence,
        actorID: String,
        modelContext: ModelContext
    ) {
        // Device-level, not per-worktree (#742). Looking catalogs up by
        // `live.worktree` was the "multi-worktree device shows no models" bug:
        // the key routinely matched nothing, so every session on such a device
        // reported an empty list — and iOS has no loopback fallback the way the
        // desktop does. `catalog_models` is already the device-wide union of
        // everything probed for the active backend.
        let deviceModels = presence.catalogModels.map {
            AvailableModel(id: $0.id, displayName: $0.displayName)
        }
        // Older daemons send only the per-worktree copies; fall back to the
        // first so this build keeps working against one until it is upgraded.
        let legacyCatalog = presence.worktrees.first
        // NOTE: no client MRU here on purpose. An attachment records *facts*
        // about a live runtime; folding this install's preference in made it
        // outrank `session_participants.model` at every read site, which is
        // backwards (ADR-0005/0007). The MRU is applied at resolve time
        // instead — see `AgentModelResolution`.
        //
        // `presence.default_model` is the daemon's own MRU head, which ADR-0007
        // removes; it stays only until the field stops being sent, so a daemon
        // that still fills it keeps working meanwhile.
        let deviceDefaultModel = presence.defaultModel.isEmpty
            ? (legacyCatalog?.defaultModel ?? "")
            : presence.defaultModel
        let deviceCommands = presence.availableCommands.isEmpty
            ? (legacyCatalog?.availableCommands ?? [])
            : presence.availableCommands
        let modelsJSON = Self.encodeJSON(deviceModels)
        let commandsJSON = Self.encodeJSON(deviceCommands.map {
            SlashCommand(name: $0.name, description: $0.description_p, inputHint: $0.inputHint)
        })

        var liveIDs: Set<String> = []
        for live in presence.liveSessions where !live.sessionID.isEmpty {
            let id = AgentAttachment.makeID(actorID: actorID, sessionID: live.sessionID)
            liveIDs.insert(id)

            // `default_model` is the device's MRU head — a memory of what was
            // last used, owned by the daemon. Never shadow a live value.
            let resolvedModel = live.currentModel.isEmpty
                ? deviceDefaultModel
                : live.currentModel
            let pendingJSON = PendingPermissionRecord.encode(live.pendingPermissions)

            let descriptor = FetchDescriptor<AgentAttachment>(
                predicate: #Predicate { $0.id == id }
            )
            if let existing = try? modelContext.fetch(descriptor).first {
                if existing.status != Int(live.status.rawValue)
                    || existing.lifecycle != Int(live.lifecycle.rawValue) {
                    existing.lastEventTime = .now
                }
                existing.lifecycle = Int(live.lifecycle.rawValue)
                existing.status = Int(live.status.rawValue)
                existing.agentType = Int(presence.activeAgentType.rawValue)
                existing.stage = live.stage
                existing.errorCode = live.errorCode
                existing.errorMessage = live.errorMessage
                existing.failedStage = live.failedStage
                existing.workspaceID = live.workspaceID
                existing.worktree = live.worktree
                existing.currentModel = resolvedModel.isEmpty ? nil : resolvedModel
                // A cold-spawned attachment publishes an empty catalog until the
                // backend finishes probing; never blow away a known list with it.
                if !modelsJSON.isEmpty { existing.availableModelsJSON = modelsJSON }
                if !commandsJSON.isEmpty { existing.availableCommandsJSON = commandsJSON }
                // Unlike the catalog, an empty list is meaningful here: the
                // approvals were answered or timed out.
                existing.pendingPermissionsJSON = pendingJSON
            } else {
                let row = AgentAttachment(
                    actorID: actorID,
                    sessionID: live.sessionID,
                    lifecycle: Int(live.lifecycle.rawValue),
                    status: Int(live.status.rawValue),
                    agentType: Int(presence.activeAgentType.rawValue),
                    stage: live.stage,
                    errorCode: live.errorCode,
                    errorMessage: live.errorMessage,
                    failedStage: live.failedStage,
                    workspaceID: live.workspaceID,
                    worktree: live.worktree,
                    currentModel: resolvedModel.isEmpty ? nil : resolvedModel,
                    availableModelsJSON: modelsJSON,
                    availableCommandsJSON: commandsJSON,
                    lastEventTime: .now,
                    pendingPermissionsJSON: pendingJSON
                )
                modelContext.insert(row)
            }
        }

        // Absence from `live_sessions` is the signal for "detached / cold", so
        // prune this actor's rows that the retain no longer lists. Only rows
        // this actor owns — another machine serving the same session has its
        // own row under its own actor id.
        let ownedPrefix = "\(actorID)::"
        let stale = (try? modelContext.fetch(FetchDescriptor<AgentAttachment>()))?.filter {
            $0.id.hasPrefix(ownedPrefix) && !liveIDs.contains($0.id)
        } ?? []
        for row in stale { modelContext.delete(row) }

        try? modelContext.save()
        attachments = (try? modelContext.fetch(
            FetchDescriptor<AgentAttachment>(sortBy: [SortDescriptor(\.lastEventTime, order: .reverse)])
        )) ?? []
    }

    private static func encodeJSON<T: Encodable>(_ value: [T]) -> String {
        guard !value.isEmpty,
              let data = try? JSONEncoder().encode(value),
              let str = String(data: data, encoding: .utf8)
        else { return "" }
        return str
    }


    private func syncWorkspaces(_ infos: [Amux_WorkspaceInfo], modelContext: ModelContext) {
        for proto in infos {
            let id = proto.workspaceID
            let descriptor = FetchDescriptor<Workspace>(predicate: #Predicate { $0.workspaceId == id })
            if let existing = try? modelContext.fetch(descriptor).first {
                existing.path = proto.path
                existing.displayName = proto.displayName
                NSLog("[SessionListVM] updated workspace: %@ (%@)", proto.displayName, id)
            } else {
                modelContext.insert(Workspace(
                    workspaceId: proto.workspaceID,
                    path: proto.path,
                    displayName: proto.displayName
                ))
                NSLog("[SessionListVM] inserted workspace: %@ (%@)", proto.displayName, id)
            }
        }
        do {
            try modelContext.save()
            NSLog("[SessionListVM] save OK")
        } catch {
            NSLog("[SessionListVM] save FAILED: %@", error.localizedDescription)
        }
        let fetched = (try? modelContext.fetch(FetchDescriptor<Workspace>(sortBy: [SortDescriptor(\.displayName)]))) ?? []
        NSLog("[SessionListVM] fetched %d workspaces from SwiftData, setting viewModel.workspaces", fetched.count)
        workspaces = fetched
    }

    private func refreshSessions(modelContext: ModelContext) {
        sessions = (try? modelContext.fetch(FetchDescriptor<Session>(sortBy: [SortDescriptor(\.lastMessageAt, order: .reverse)]))) ?? []
    }

    /// Authoritative session IDs for the active team, fetched from Supabase.
    /// When non-nil, `reloadSessions` prunes any local SwiftData rows whose
    /// `sessionId` isn't in the set — this is how we keep MQTT-retained
    /// session garbage on the shared broker from showing up in the list.
    public var validSessionIDs: Set<String>?

    /// Agent actor-ids whose `{actor}/state` topic we currently hold an
    /// active subscription on. Mutated only by `resyncActorStateSubscriptions`.
    private var subscribedActorIDs: Set<String> = []

    /// Call this from views when sessions are known to have changed (e.g. after TeamcluService sync).
    public func reloadSessions(modelContext: ModelContext) {
        if let validIDs = validSessionIDs {
            let all = (try? modelContext.fetch(FetchDescriptor<Session>())) ?? []
            var didDelete = false
            // Perf fixtures are local by design (DEBUG only), never on the server.
            for row in all where !validIDs.contains(row.sessionId) && !PerfFixtures.isFixture(row.sessionId) {
                modelContext.delete(row)
                didDelete = true
            }
            if didDelete { try? modelContext.save() }
        }
        sessions = (try? modelContext.fetch(FetchDescriptor<Session>(sortBy: [SortDescriptor(\.lastMessageAt, order: .reverse)]))) ?? []
    }

    /// Reload after this device created `sessionID` locally. The id joins
    /// `validSessionIDs` first: that set is the last cloud sync's, which
    /// predates the session, so a plain `reloadSessions` deleted the row just
    /// written, and the re-sync recreated it bare, losing `selectedAgentIds`
    /// (the composer's lit @ agent).
    public func adoptCreatedSession(_ sessionID: String, modelContext: ModelContext) {
        validSessionIDs?.insert(sessionID)
        reloadSessions(modelContext: modelContext)
    }

    /// Upsert-only sync from Supabase `workspaces`. Does NOT delete missing
    /// entries — MQTT publishes the authoritative live set; Supabase here
    /// just provides offline-resilient name + path so rows can show a
    /// workspace label even when the daemon hasn't sent a retained state.
    public func syncWorkspaceRecords(_ records: [WorkspaceRecord], modelContext: ModelContext) {
        for record in records {
            let id = record.id
            let descriptor = FetchDescriptor<Workspace>(predicate: #Predicate { $0.workspaceId == id })
            if let existing = try? modelContext.fetch(descriptor).first {
                existing.displayName = record.displayName
                if !record.path.isEmpty { existing.path = record.path }
            } else {
                let new = Workspace(
                    workspaceId: record.id,
                    path: record.path,
                    displayName: record.displayName
                )
                modelContext.insert(new)
            }
        }
        try? modelContext.save()
        workspaces = (try? modelContext.fetch(FetchDescriptor<Workspace>(sortBy: [SortDescriptor(\.displayName)]))) ?? []
    }


    /// Writes the server's rows into SwiftData. Returns the sessions this
    /// device pinned locally before pins were synced and that the server does
    /// not know yet — pass them to `uploadLocalPins`. Empty once that has
    /// succeeded for the team, or when the server predates per-caller state.
    @discardableResult
    public func syncSessionRecords(
        _ records: [SessionRecord],
        modelContext: ModelContext,
        defaults: UserDefaults = .standard
    ) -> [String] {
        validSessionIDs = Set(records.map(\.id))
        let localPinsUploaded = records.first.map {
            defaults.bool(forKey: Self.localPinsUploadedKey(teamID: $0.teamID))
        } ?? true
        var localPinsToUpload: [String] = []

        let existing = (try? modelContext.fetch(FetchDescriptor<Session>())) ?? []
        var byID = Dictionary(uniqueKeysWithValues: existing.map { ($0.sessionId, $0) })

        for record in records {
            let session = byID.removeValue(forKey: record.id) ?? {
                let created = Session(sessionId: record.id)
                modelContext.insert(created)
                return created
            }()

            session.teamId = record.teamID
            session.title = record.title
            session.createdBy = record.createdByActorID
            session.createdAt = record.createdAt
            session.summary = record.summary
            session.participantCount = record.participantCount
            session.lastMessagePreview = record.lastMessagePreview
            session.lastMessageAt = record.lastMessageAt
            let ideaID = record.ideaID ?? ""
            if session.ideaId != ideaID {
                session.ideaId = ideaID
                session.ideaTitle = ""
            }
            session.primaryAgentId = record.primaryAgentID
            if let source = record.source { session.source = source }
            if let hasUnread = record.hasUnread { session.hasUnread = hasUnread }
            if let state = record.callerState {
                session.unreadCount = state.unreadCount
                // The count is the finer signal: an older FC flagged a session
                // unread when its newest message was the caller's own, which
                // drew an empty dot with nothing to read.
                session.hasUnread = state.unreadCount > 0
                session.lastReadAt = state.lastReadAt
                if state.pinnedAt == nil && session.isPinned && !localPinsUploaded {
                    // A pre-sync local pin: keep it and send it up.
                    localPinsToUpload.append(record.id)
                } else {
                    session.isPinned = state.pinnedAt != nil
                }
            }
            if let ids = record.participantActorIDs, session.participantPreviewIds != ids {
                session.participantPreviewIds = ids
            }
            let appID = record.appID ?? ""
            if session.appId != appID {
                session.appId = appID
                session.appName = ""
            }
        }

        for stale in byID.values where !PerfFixtures.isFixture(stale.sessionId) {
            modelContext.delete(stale)
        }

        fillIdeaTitlesFromCache(modelContext: modelContext)
        try? modelContext.save()
        reloadSessions(modelContext: modelContext)
        return localPinsToUpload
    }

    /// Idea ids some session points at with no title cached yet — the caller fetches
    /// the ideas only when this is non-empty.
    public func ideaIDsMissingTitle(modelContext: ModelContext) -> Set<String> {
        let sessions = (try? modelContext.fetch(FetchDescriptor<Session>())) ?? []
        return Set(sessions.filter { !$0.ideaId.isEmpty && $0.ideaTitle.isEmpty }.map(\.ideaId))
    }

    /// Copies idea titles from the `SessionIdea` cache (kept by the Ideas
    /// tab) onto the sessions that belong to them.
    public func fillIdeaTitlesFromCache(modelContext: ModelContext) {
        let ideas = (try? modelContext.fetch(FetchDescriptor<SessionIdea>())) ?? []
        let titles = Dictionary(
            ideas.map { ($0.ideaId, $0.displayTitle) },
            uniquingKeysWith: { a, _ in a }
        )
        applyIdeaTitles(titles, modelContext: modelContext)
    }

    /// Writes idea titles onto the sessions that belong to them. Ids absent
    /// from `titles` keep what they had cached.
    public func applyIdeaTitles(_ titles: [String: String], modelContext: ModelContext) {
        let sessions = (try? modelContext.fetch(FetchDescriptor<Session>())) ?? []
        var changed = false
        for session in sessions where !session.ideaId.isEmpty {
            guard let title = titles[session.ideaId], !title.isEmpty,
                  title != session.ideaTitle else { continue }
            session.ideaTitle = title
            changed = true
        }
        if changed { try? modelContext.save() }
    }

    /// Writes app names onto the sessions created from those apps. Ids absent
    /// from `names` (an app the caller can no longer see) keep their cached
    /// name rather than going blank.
    public func applyAppNames(_ names: [String: String], modelContext: ModelContext) {
        let sessions = (try? modelContext.fetch(FetchDescriptor<Session>())) ?? []
        var changed = false
        for session in sessions where !session.appId.isEmpty {
            guard let name = names[session.appId], !name.isEmpty,
                  name != session.appName else { continue }
            session.appName = name
            changed = true
        }
        if changed { try? modelContext.save() }
    }

    /// Looks `searchText` up in the cached messages of every session, so a
    /// list search finds conversations by what was said in them, not only
    /// by title. Two characters minimum: one matches nearly everything.
    public func updateContentSearch(modelContext: ModelContext) {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.count >= 2 else {
            if !contentMatchSessionIDs.isEmpty { contentMatchSessionIDs = [] }
            return
        }
        let prompt = "user_prompt", output = "output"
        let descriptor = FetchDescriptor<AgentEvent>(
            predicate: #Predicate { $0.eventType == prompt || $0.eventType == output }
        )
        let rows = (try? modelContext.fetch(descriptor)) ?? []
        contentMatchSessionIDs = Set(rows.compactMap { row in
            guard let text = row.text, MentionDisplayText.plainText(text).localizedStandardContains(query) else { return nil }
            return row.agentId
        })
    }

    // MARK: - Time Grouping

    /// When true the list shows ONLY scheduled (cron-created) sessions —
    /// the desktop's "clock view". Off by default: unattended cron runs
    /// would otherwise flood the list several times an hour.
    public var showCronSessions = false

    public var groupedSessions: [SessionGroup] {
        let q = searchText.lowercased()
        let visible = sessions
            .filter { !$0.isArchived }
            .filter { ($0.source == "cron") == showCronSessions }
            .filter {
                q.isEmpty
                    || $0.title.lowercased().contains(q)
                    || $0.lastMessagePreview.lowercased().contains(q)
                    || contentMatchSessionIDs.contains($0.sessionId)
            }
            .sorted { $0.listDate > $1.listDate }

        let pinned = visible.filter { $0.isPinned }
        let unpinned = visible.filter { !$0.isPinned }

        var groups: [SessionGroup] = []
        if !pinned.isEmpty {
            groups.append(SessionGroup(id: "pinned", title: "Pinned", items: pinned))
        }

        let calendar = Calendar.current
        let now = Date()

        var today: [Session] = []
        var yesterday: [Session] = []
        var thisWeek: [Session] = []
        var thisMonth: [Session] = []
        var older: [Session] = []

        for item in unpinned {
            let date = item.listDate
            if calendar.isDateInToday(date) {
                today.append(item)
            } else if calendar.isDateInYesterday(date) {
                yesterday.append(item)
            } else if let weekAgo = calendar.date(byAdding: .day, value: -7, to: now), date > weekAgo {
                thisWeek.append(item)
            } else if let monthAgo = calendar.date(byAdding: .month, value: -1, to: now), date > monthAgo {
                thisMonth.append(item)
            } else {
                older.append(item)
            }
        }

        if !today.isEmpty { groups.append(SessionGroup(id: "today", title: "Today", items: today)) }
        if !yesterday.isEmpty { groups.append(SessionGroup(id: "yesterday", title: "Yesterday", items: yesterday)) }
        if !thisWeek.isEmpty { groups.append(SessionGroup(id: "week", title: "This Week", items: thisWeek)) }
        if !thisMonth.isEmpty { groups.append(SessionGroup(id: "month", title: "This Month", items: thisMonth)) }
        if !older.isEmpty { groups.append(SessionGroup(id: "older", title: "Older", items: older)) }

        return groups
    }
}
