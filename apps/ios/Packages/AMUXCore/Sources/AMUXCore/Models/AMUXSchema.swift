import Foundation
import SwiftData

/// Canonical SwiftData schema for the app. Declaring this as a `VersionedSchema`
/// and passing it through a `SchemaMigrationPlan` stops SwiftData from falling
/// back to destructive migration when model shapes change.
///
/// Whenever you change the shape of ANY `@Model` class in this module:
/// 1. Snapshot the previous model shape into `AMUXSchemaV<N>`.
/// 2. Introduce a new schema version that points at the live models.
/// 3. Register a migration stage for the transition.
public enum AMUXSchemaV1: VersionedSchema {
    // 1.25.0: Session grew `permissionMode` — the daemon-side permission
    // mode chosen in the agents sheet. Additive with a default (empty = never
    // chosen), so lightweight migration covers it.
    // 1.24.0: Session grew `participantPreviewIds` — the first few
    // participants from the list, for the row avatar. Additive with a
    // default, so lightweight migration covers it; old rows draw from cached
    // senders until the next list refresh.
    // 1.23.0: Session grew `unreadCount` and `lastReadAt` — the caller's
    // server-side unread count and read marker from the list (#1701).
    // Additive with defaults, so lightweight migration covers it; old rows
    // read as "count unknown, never read" until the next list refresh.
    // `isPinned` keeps its column; it is now synced from `pinnedAt`.
    // 1.22.0: AgentEvent and OutboxMessage grew `replyToMessageID` — quoted
    // replies composed on iOS. Additive and optional, so lightweight
    // migration covers it; older rows read as "not a reply".
    // 1.21.0: Session grew `appId`, `appName` and `ideaTitle` — what the
    // session list's third line names. Additive with defaults, so lightweight
    // migration covers it; old rows read as "no context" until the next list
    // refresh fills them.
    // 1.20.0: SessionIdea grew `teamId`, `updatedAt` and `attachmentURLsJSON`
    // so the Ideas tab can draw its list from cache before the network (and,
    // at cold launch, the team runtime) is up. Additive with defaults, so
    // lightweight migration covers it; pre-1.20 rows have no team and are
    // skipped until the next list fetch rewrites them.
    // 1.19.0: CachedActor grew `roles` — the member's org role assignments
    // (`roles_users`), which replace `teamRole` as the source of truth for role
    // display. Additive with a default, so lightweight migration covers it and
    // pre-1.19 rows read as "no roles cached" until the next actors fetch.
    // 1.18.0: AgentEvent grew `attachmentsJSON` — the message's files as
    // stored in `metadata.attachments` (see `MessageAttachment`). Additive and
    // optional, so lightweight migration covers it and pre-1.18 rows read as
    // "no attachments" with nothing to backfill: the column is a mirror of
    // what the server already holds.
    // 1.17.0: AgentEvent grew diffPath/diffOldText/diffNewText and Session
    // grew autoApprovePermissions + source (additive, lightweight migration).
    public static var versionIdentifier: Schema.Version { Schema.Version(1, 25, 0) }

    public static var models: [any PersistentModel.Type] {
        [
            AgentAttachment.self,
            AgentEvent.self,
            CachedActor.self,
            Workspace.self,
            Session.self,
            SessionMessage.self,
            SessionIdea.self,
            OutboxMessage.self,
            CachedShortcut.self,
            AttachmentUpload.self,
        ]
    }
}
