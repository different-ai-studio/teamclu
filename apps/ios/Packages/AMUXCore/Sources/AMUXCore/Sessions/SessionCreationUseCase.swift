import Foundation
import SwiftData

// MARK: - Use case I/O types

/// Inputs for the agent-backed session-creation flow. Pre-resolved at the
/// call site (`NewSessionSheet`) so the use case sees concrete identifiers
/// and doesn't need to touch SwiftData or `ConnectedAgentsStore`.
public struct SessionCreationInput: Sendable {
    public let sessionID: String
    public let teamID: String
    public let currentActorID: String
    public let ideaID: String?
    /// The app the session belongs to. When set, every agent's spawn must
    /// already point at that agent's checkout of the app (see
    /// `appCheckoutWorkspace`) — the seats are bound to those workspaces at
    /// create, since `app_id` alone never moves an agent into the app's code.
    public let appID: String?
    public let title: String
    public let summary: String
    public let createdAt: Date
    public let participants: [SessionParticipantInput]
    /// Pre-built protobuf participants used by the local cache persist
    /// step (it builds a Teamclu_SessionInfo to seed the SwiftData row
    /// without round-tripping through the daemon). Mirrors `participants`
    /// but carries the display-name attribution the local cache wants to
    /// show immediately.
    public let participantInfos: [Teamclu_Participant]
    /// Agents to spawn after the first message lands. Empty for human-
    /// only sessions (which take the simpler local-only path elsewhere
    /// and don't reach this use case).
    public let agentSpawns: [AgentSpawn]
    /// Mention list stamped onto the first message. Build it with
    /// `autoMentionAgentIDs(agentSpawns:accessibleAgentIDs:)` so every
    /// entry point applies the same rule. Also seeds the session's lit
    /// agent chips, so follow-up sends keep engaging the same agents.
    public let mentionAgentActorIDs: [String]

    public struct AgentSpawn: Sendable {
        public let actorID: String
        public let routeActorID: String
        public let workspaceID: String
        public let workspacePath: String
        public let agentType: Amux_AgentType

        public init(actorID: String, routeActorID: String, workspaceID: String,
                    workspacePath: String, agentType: Amux_AgentType) {
            self.actorID = actorID
            self.routeActorID = routeActorID
            self.workspaceID = workspaceID
            self.workspacePath = workspacePath
            self.agentType = agentType
        }
    }

    public init(sessionID: String, teamID: String, currentActorID: String,
                ideaID: String?, appID: String? = nil,
                title: String, summary: String, createdAt: Date,
                participants: [SessionParticipantInput],
                participantInfos: [Teamclu_Participant],
                agentSpawns: [AgentSpawn],
                mentionAgentActorIDs: [String]) {
        self.sessionID = sessionID
        self.teamID = teamID
        self.currentActorID = currentActorID
        self.ideaID = ideaID
        self.appID = appID
        self.title = title
        self.summary = summary
        self.createdAt = createdAt
        self.participants = participants
        self.participantInfos = participantInfos
        self.agentSpawns = agentSpawns
        self.mentionAgentActorIDs = mentionAgentActorIDs
    }

    /// Who the first message mentions. Exactly one agent that the viewer can
    /// reach (`accessibleAgentIDs` — the ConnectedAgentsStore roster) is
    /// mentioned automatically; several agents, or one the viewer has no
    /// grant on, mention nobody and the user picks with @ in the session.
    ///
    /// Without a mention the daemon silent-queues the message, so a spawned
    /// runtime would show "starting" and then never reply.
    public static func autoMentionAgentIDs(agentSpawns: [AgentSpawn],
                                           accessibleAgentIDs: Set<String>) -> [String] {
        guard agentSpawns.count == 1, let only = agentSpawns.first,
              accessibleAgentIDs.contains(only.actorID)
        else { return [] }
        return [only.actorID]
    }

    /// Spawned agents named inline as `@Name` in the first message — the
    /// desktop's send-time resolution (`OutgoingMentionContent`). Without it
    /// a multi-agent session started with "@mini …" mentioned nobody and the
    /// daemon silent-queued the message.
    public static func inlineMentionAgentIDs(summary: String,
                                             agentSpawns: [AgentSpawn],
                                             participantInfos: [Teamclu_Participant]) -> [String] {
        let spawnIDs = Set(agentSpawns.map(\.actorID))
        return OutgoingMentionContent.resolveAgentIDs(
            in: summary,
            candidates: participantInfos
                .filter { spawnIDs.contains($0.actorID) }
                .map { .init(actorID: $0.actorID, displayName: $0.displayName) }
        )
    }

    /// First-message body: the desktop's `[Mentioned agents: …]` line for the
    /// mentioned agents, then the summary — the same shape the in-session
    /// composer sends (`SessionDetailViewModel.composeBodyWithMentions`), so
    /// every client shows who the message was addressed to.
    public var firstMessageContent: String {
        let names = mentionAgentActorIDs.compactMap { agentID in
            participantInfos.first(where: { $0.actorID == agentID })?.displayName
        }
        return OutgoingMentionContent.compose(body: summary, agentNames: names)
    }

    /// Seat bindings sent with the create. Only app sessions bind seats
    /// explicitly; plain sessions keep each agent on its default workspace,
    /// which the server fills in itself (and which may have no path, which an
    /// explicit binding would be refused for).
    public var seatWorkspaceByActorID: [String: String] {
        guard appID != nil else { return [:] }
        return Dictionary(agentSpawns.map { ($0.actorID, $0.workspaceID) },
                          uniquingKeysWith: { first, _ in first })
    }

    /// The workspace that is `agentID`'s checkout of `app`, or nil when that
    /// agent's machine has none iOS can see.
    ///
    /// Only the app's own row (`apps.workspace_id`) is trusted, and only when
    /// it belongs to this agent and has a path. A second machine's checkout is
    /// a separate row with nothing linking it to the app (the daemon's workdir
    /// is user-movable, so its path proves nothing either); guessing would seat
    /// the agent on a directory that is not on its machine.
    public static func appCheckoutWorkspace(app: TeamAppRecord, agentID: String,
                                            workspaces: [WorkspaceRecord]) -> WorkspaceRecord? {
        guard let workspaceID = app.workspaceID, !workspaceID.isEmpty else { return nil }
        return workspaces.first {
            $0.id == workspaceID && $0.agentID == agentID
                && !$0.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    /// The workspace a new session seats `agentID` on: the agent's
    /// `default_workspace_id` when it is in `workspaces`, otherwise the
    /// first workspace the agent owns. Never another agent's workspace.
    ///
    /// Every entry point must use this. The daemon keeps one pi host per
    /// worktree and only prewarms the default workspace's, so seating a
    /// session anywhere else pays a cold host spawn (~12s on a small ARM
    /// box) before the agent sees the first prompt.
    public static func defaultWorkspace(agentID: String, defaultWorkspaceID: String?,
                                        workspaces: [WorkspaceRecord]) -> WorkspaceRecord? {
        if let defaultWorkspaceID,
           let workspace = workspaces.first(where: { $0.id == defaultWorkspaceID }) {
            return workspace
        }
        return workspaces.first { $0.agentID == agentID }
    }
}

public enum SessionCreationOutcome: Sendable {
    case created(sessionID: String, partial: SessionCreationPartial?)
    case failed(SessionCreationFailure)
}

/// Non-fatal degradations: the session exists and is navigable, but some
/// downstream step did not complete. The view should land the user on the
/// session and surface a non-blocking banner; failure-mode UX must not
/// roll the session back, since it is already persisted in Supabase.
///
/// `runtimeStart` outcomes are intentionally absent: per-agent spawns
/// fire in detached tasks so the sheet can dismiss before ACP bring-up
/// (~6s per daemon). The chip bar in the destination view reflects
/// the attachment's status (yellow=spawning → green=active → red=failed),
/// which is the source of truth for per-agent spawn state.
public struct SessionCreationPartial: Sendable {
    /// false when local persistence succeeded but the MQTT publish for
    /// the first message failed — the message lives in the outbox and
    /// will retry on next reconnect.
    public let firstMessagePersisted: Bool

    public init(firstMessagePersisted: Bool) {
        self.firstMessagePersisted = firstMessagePersisted
    }

    /// True when every downstream step the use case can observe landed
    /// cleanly — used by the caller to decide whether to suppress the
    /// banner entirely.
    public var isCleanSuccess: Bool { firstMessagePersisted }
}

public enum SessionCreationFailure: Sendable {
    /// Supabase `INSERT sessions` failed — no session row exists; the
    /// view should stay on the sheet for retry.
    case supabaseCreate(String)
    /// Local SwiftData persistence failed for the session row.
    /// (Subscribe-live is fire-and-forget on `TeamcluService` and
    /// can't surface a failure here today; intentionally absent.)
    case localCachePersist(String)
    /// First-message persist + publish both failed (i.e. nothing went
    /// to Supabase or the outbox). Distinct from a publish-only failure,
    /// which is surfaced via `partial.firstMessagePersisted == false`.
    case firstMessageRejected(sessionID: String, String)

    /// Single-line message suitable for inline display under the composer.
    /// The internal detail is the underlying error's `localizedDescription`
    /// captured at throw time.
    public var userFacingMessage: String {
        switch self {
        case .supabaseCreate(let msg),
             .localCachePersist(let msg),
             .firstMessageRejected(_, let msg):
            return msg
        }
    }
}

// MARK: - Use case

/// Orchestrates the six-step new-session flow that used to live inline in
/// `NewSessionSheet.createSession`:
///
/// 1. Create the Supabase `sessions` + `session_participants` rows.
/// 2. Subscribe to `session/{id}/live` so live events aren't missed.
/// 3. Persist the local SwiftData `Session` row.
/// 4. Persist the first message (FC fans it out; the daemon's post-spawn
///    catchup finds the row).
/// 5. Spawn each agent runtime via `runtimeStart` RPC (best-effort).
/// 6. Return the outcome so the caller can navigate.
///
/// The view passes the use case's outcome straight back through to
/// navigation: `.created` dismisses the sheet and pushes session detail;
/// `.failed` stays on the sheet with `errorMessage` set.
@MainActor
public final class SessionCreationUseCase {
    private let repository: SessionRepository
    private let teamcluService: TeamcluService
    private let modelContext: ModelContext

    public init(repository: SessionRepository,
                teamcluService: TeamcluService,
                modelContext: ModelContext) {
        self.repository = repository
        self.teamcluService = teamcluService
        self.modelContext = modelContext
    }

    /// `uploadAttachments` runs once the session row exists (uploads are
    /// filed under its id) and returns the storage URLs the first message
    /// carries. It does not fail: a file that would not upload is left out
    /// and the message still goes — the session already exists, and
    /// stopping here would strand it empty (the caller tells the user).
    public func create(
        _ input: SessionCreationInput,
        uploadAttachments: ((String) async -> [URL])? = nil
    ) async -> SessionCreationOutcome {
        // Step 1: Supabase create. Hard failure — without this row, no
        // other step can do useful work.
        do {
            try await repository.createSession(
                SessionCreateInput(
                    id: input.sessionID,
                    teamID: input.teamID,
                    ideaID: input.ideaID,
                    appID: input.appID,
                    createdByActorID: input.currentActorID,
                    primaryAgentID: nil,
                    title: input.title,
                    summary: input.summary,
                    participants: input.participants,
                    workspaceByActorID: input.seatWorkspaceByActorID
                )
            )
        } catch {
            return .failed(.supabaseCreate(error.localizedDescription))
        }

        // Step 2: Subscribe live before spawning so no events are missed.
        // TeamcluService.subscribeToSession is fire-and-forget; we can't
        // surface a failure here. Best-effort.
        teamcluService.subscribeToSession(input.sessionID)

        // Step 3: Local cache persist. Hard failure — without the local
        // row, navigation to the detail view would land on an empty state.
        do {
            try persistLocalSession(input)
        } catch {
            return .failed(.localCachePersist(error.localizedDescription))
        }

        // Step 4: First message. The Cloud insert is the delivery — FC
        // publishes the row on session/live and to the mentioned agents'
        // inboxes — and the daemon's post-spawn catchup query finds it.
        // A failed insert is a hard failure.
        var attachmentURLs: [URL] = []
        if let uploadAttachments {
            attachmentURLs = await uploadAttachments(input.sessionID)
        }
        do {
            _ = try await teamcluService.sendMessage(
                sessionId: input.sessionID,
                content: input.firstMessageContent,
                mentionActorIDs: input.mentionAgentActorIDs,
                attachmentURLs: attachmentURLs,
                // The structured refs too, like the outbox sends: every client
                // renders a message's files from these (#2455).
                attachments: MessageFiles.resolve(
                    content: "",
                    attachments: [],
                    attachmentURLs: attachmentURLs.map(\.absoluteString)
                )
            )
        } catch {
            return .failed(.firstMessageRejected(sessionID: input.sessionID,
                                                error.localizedDescription))
        }

        // Step 5: Spawn agent runtimes in detached tasks — fire-and-forget
        // so the sheet dismisses immediately and the user lands on the
        // session detail right away. The daemon takes ~6s per agent to
        // bring ACP up; spawn outcomes manifest via the actor retain
        // status updates that the chip bar reflects directly.
        spawnRuntimes(input)

        return .created(sessionID: input.sessionID, partial: nil)
    }

    // MARK: - Steps 3 & 5

    private func persistLocalSession(_ input: SessionCreationInput) throws {
        let sessionID = input.sessionID
        let fetch = FetchDescriptor<Session>(
            predicate: #Predicate { $0.sessionId == sessionID }
        )
        let session = (try? modelContext.fetch(fetch))?.first ?? {
            let newSession = Session(
                sessionId: input.sessionID,
                teamId: input.teamID,
                title: input.title,
                createdBy: input.currentActorID,
                createdAt: input.createdAt,
                summary: input.summary,
                participantCount: input.participantInfos.count,
                lastMessagePreview: input.summary,
                lastMessageAt: nil,
                ideaId: input.ideaID ?? ""
            )
            modelContext.insert(newSession)
            return newSession
        }()

        session.teamId = input.teamID
        session.title = input.title
        session.createdBy = input.currentActorID
        session.createdAt = input.createdAt
        session.summary = input.summary
        session.participantCount = input.participantInfos.count
        session.lastMessagePreview = input.summary
        session.lastMessageAt = nil
        session.ideaId = input.ideaID ?? ""
        session.appId = input.appID ?? ""
        session.primaryAgentId = nil
        session.selectedAgentIds = input.mentionAgentActorIDs.sorted()
        try modelContext.save()
    }

    private func spawnRuntimes(_ input: SessionCreationInput) {
        let service = teamcluService
        let sessionID = input.sessionID
        for spawn in input.agentSpawns {
            Task.detached {
                _ = await service.runtimeStartRpc(
                    targetActorID: spawn.routeActorID,
                    agentType: spawn.agentType,
                    workspaceId: spawn.workspaceID,
                    worktree: spawn.workspacePath,
                    sessionId: sessionID,
                    initialPrompt: ""
                )
            }
        }
    }
}
