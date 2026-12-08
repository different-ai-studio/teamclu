import Foundation

/// How far the reader had read a session on this device. Reopening lands on
/// the first row after it, or at the bottom when nothing is newer.
///
/// Device-local. The server's read marker (`Session.lastReadAt`, from the
/// list) covers reading done on other devices; the detail view takes the
/// later of the two.
public struct SessionReadPosition: Codable, Equatable, Sendable {
    /// Newest row the reader had on screen.
    public var lastSeenAt: Date
    /// No longer written: reopening goes to the first unread row, not back
    /// to where the reader was scrolled. Kept so stored positions decode.
    public var anchorItemID: String?

    public init(lastSeenAt: Date, anchorItemID: String? = nil) {
        self.lastSeenAt = lastSeenAt
        self.anchorItemID = anchorItemID
    }
}

@MainActor
public final class SessionReadPositionStore {
    public static let shared = SessionReadPositionStore()

    private static let storageKey = "sessionReadPositions.v1"
    private let defaults: UserDefaults
    private var positions: [String: SessionReadPosition]

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let data = defaults.data(forKey: Self.storageKey),
           let decoded = try? JSONDecoder().decode([String: SessionReadPosition].self, from: data) {
            positions = decoded
        } else {
            positions = [:]
        }
    }

    public func position(for sessionID: String) -> SessionReadPosition? {
        positions[sessionID]
    }

    public func save(_ position: SessionReadPosition, for sessionID: String) {
        guard !sessionID.isEmpty, positions[sessionID] != position else { return }
        positions[sessionID] = position
        persist()
    }

    /// Sign-out: another account's reading positions are meaningless.
    public func removeAll() {
        guard !positions.isEmpty else { return }
        positions = [:]
        persist()
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(positions) {
            defaults.set(data, forKey: Self.storageKey)
        }
    }
}

/// The first feed row newer than `lastSeenAt` that someone else wrote, and
/// how many such rows there are. Nil when nothing is unread. The reader's
/// own messages never count — they read those as they wrote them.
public func firstUnread(
    in items: [FeedItem],
    after lastSeenAt: Date,
    excludingSender me: String?
) -> (id: String, count: Int)? {
    var first: String?
    var count = 0
    for item in items {
        guard let date = item.markerDate, date > lastSeenAt else { continue }
        if case .userMessage(let event) = item, let me, event.senderActorID == me { continue }
        if first == nil { first = item.id }
        count += 1
    }
    return first.map { ($0, count) }
}

/// The row that starts the last `count` rows someone else wrote: where the
/// unread run begins when the server counted it but no read marker says
/// since when (a session never opened anywhere). Nil when `count` is 0 or
/// the feed holds fewer such rows, so the caller opens at the bottom.
public func firstUnread(
    in items: [FeedItem],
    lastCount count: Int,
    excludingSender me: String?
) -> String? {
    guard count > 0 else { return nil }
    var seen = 0
    for item in items.reversed() {
        guard item.markerDate != nil else { continue }
        if case .userMessage(let event) = item, let me, event.senderActorID == me { continue }
        seen += 1
        if seen == count { return item.id }
    }
    return nil
}

/// The unread count a session row showed when it was tapped. The list
/// zeroes the count as it opens the session, before the detail view decides
/// where to land, so the count is handed over here.
@MainActor
public final class SessionOpenUnreadCounts {
    public static let shared = SessionOpenUnreadCounts()
    private var counts: [String: Int] = [:]

    public init() {}

    public func record(_ count: Int, for sessionID: String) {
        counts[sessionID] = count > 0 ? count : nil
    }

    /// The recorded count, once.
    public func take(for sessionID: String) -> Int {
        counts.removeValue(forKey: sessionID) ?? 0
    }
}
