import Foundation
import SwiftData

@Model
public final class Session {
    @Attribute(.unique) public var sessionId: String
    public var teamId: String
    public var title: String
    public var createdBy: String
    public var createdAt: Date
    public var summary: String
    public var participantCount: Int
    public var lastMessagePreview: String
    public var lastMessageAt: Date?
    public var ideaId: String
    public var primaryAgentId: String?
    /// User-pinned: floats to the top "Pinned" group in the session list.
    /// Per person and synced: the list RPC returns the caller's `pinnedAt`
    /// (20261202000000) and `PUT/DELETE /v1/sessions/:id/pin` writes it, so a
    /// pin follows the user to every device and never moves anyone else's list.
    public var isPinned: Bool = false
    /// User-archived: hidden from the main session list. Soft-delete only;
    /// no unarchive UI yet. Local-only.
    public var isArchived: Bool = false
    /// Set by NewSessionSheet to the first user message, cleared once the
    /// first message is persisted. The detail view treats this as a
    /// "loading" gate: composer disabled while non-nil so the user can't
    /// race in a second message before the first one has been delivered.
    public var pendingFirstMessage: String?
    /// Server-driven unread flag, computed by `list_current_actor_sessions`
    /// (sessions.last_message_at > session_read_markers.last_read_at).
    /// Set on inbox MQTT ping (FC fan-out after message INSERT); cleared
    /// when the user opens the session via `mark_current_actor_session_viewed`.
    /// The only unread signal. A local client-side flag used to be OR'd in,
    /// but it rode on fields the actor retain does not carry (ADR-0004).
    public var hasUnread: Bool = false
    /// Messages from others since the caller's server read marker, capped at
    /// 100 by the server. 0 with `hasUnread` true is a valid state (marked
    /// unread by hand, or a server that predates the count): draw the dot.
    public var unreadCount: Int = 0
    /// The caller's server read marker (`session_read_markers.last_read_at`),
    /// as of the last list refresh — the same on every device, so opening a
    /// session can jump to the first unread row even when it was read
    /// elsewhere. nil when never read, or when the server predates it.
    public var lastReadAt: Date?
    /// Agent actorIDs the user has selected via the composer's `[@]` button or
    /// inline `@` mention. Persisted so reopening the session restores
    /// selection. Empty array preserves broadcast semantics on send (mention
    /// all agents on the daemon side).
    public var selectedAgentIds: [String] = []
    /// Session-level "full access": incoming ACP permission requests are
    /// auto-granted (allow-once) instead of waiting on a tap. A client-side
    /// fallback kept in step with `permissionMode` — it covers daemons that
    /// have not applied the mode yet, while this session is open.
    public var autoApprovePermissions: Bool = false
    /// The permission mode the user chose for this session, as a daemon wire
    /// value (`default` | `full_access`); empty when never chosen here, in
    /// which case the daemon decides (its session record, then the device
    /// default). Sent live via `SessionPermissionModeRequest` and again on
    /// every runtime start, so a cold session resumes with it.
    public var permissionMode: String = ""
    /// How the session was created: `user` | `cron` | `gateway` (empty on
    /// rows synced before the column existed). The list hides `cron`
    /// sessions unless the scheduled-sessions view is toggled on,
    /// mirroring the desktop's clock view.
    public var source: String = ""
    /// The app this session was created from (`sessions.app_id`); empty for
    /// ordinary sessions.
    public var appId: String = ""
    /// Cached names for the session list's third line. Written on refresh
    /// (`SessionListViewModel.applyAppNames` / `applyIdeaTitles`) and kept
    /// across launches, so the row names its app or idea before the network
    /// answers. May lag a rename until the next refresh.
    public var appName: String = ""
    public var ideaTitle: String = ""
    /// The first participants by join time, at most 4, as of the last list
    /// refresh (`GET /v1/sessions` → `participantActorIds`). Only what the
    /// list row's avatar needs; the full roster is read per session.
    public var participantPreviewIds: [String] = []

    public init(
        sessionId: String,
        teamId: String = "",
        title: String = "",
        createdBy: String = "",
        createdAt: Date = .now,
        summary: String = "",
        participantCount: Int = 0,
        lastMessagePreview: String = "",
        lastMessageAt: Date? = nil,
        ideaId: String = "",
        isPinned: Bool = false,
        isArchived: Bool = false,
        pendingFirstMessage: String? = nil,
        hasUnread: Bool = false
    ) {
        self.sessionId = sessionId
        self.teamId = teamId
        self.title = title
        self.createdBy = createdBy
        self.createdAt = createdAt
        self.summary = summary
        self.participantCount = participantCount
        self.lastMessagePreview = lastMessagePreview
        self.lastMessageAt = lastMessageAt
        self.ideaId = ideaId
        self.isPinned = isPinned
        self.isArchived = isArchived
        self.pendingFirstMessage = pendingFirstMessage
        self.hasUnread = hasUnread
    }
}
