import Foundation

public extension MentionTarget {
    enum Kind: Sendable, Equatable, Hashable {
        case member
        case agent
    }
}

/// Lightweight handle for an actor that can be `@`-mentioned in the
/// composer. Carries display name (used both as the matching needle and
/// the rendered token) and the underlying actor id (so the caller can
/// either insert it inline or toggle a routing chip).
public struct MentionTarget: Identifiable, Equatable, Hashable, Sendable {
    public let id: String          // actor id
    public let displayName: String
    /// Profile picture, drawn in the picker the way the feed draws the
    /// sender; nil falls back to initials.
    public let avatarURL: String?
    public let kind: Kind

    public init(id: String,
                displayName: String,
                avatarURL: String? = nil,
                kind: Kind = .member) {
        self.id = id
        self.displayName = displayName
        self.avatarURL = avatarURL
        self.kind = kind
    }
}

#if DEBUG
public extension MentionTarget {
    /// Convenience factory for unit tests.
    static func testFixture(
        actorID: String,
        kind: Kind,
        displayName: String,
        avatarURL: String? = nil
    ) -> MentionTarget {
        MentionTarget(id: actorID, displayName: displayName, avatarURL: avatarURL, kind: kind)
    }
}
#endif
