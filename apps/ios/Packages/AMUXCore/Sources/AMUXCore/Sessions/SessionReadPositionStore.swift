import Foundation

/// How far the reader had read a session on this device, and where they
/// were scrolled when they left. Reopening lands on the first unread row,
/// else back where they were, else at the bottom (`sessionOpenTarget`).
///
/// Device-local. The server's read marker (`Session.lastReadAt`, from the
/// list) covers reading done on other devices; the detail view takes the
/// later of the two.
public struct SessionReadPosition: Codable, Equatable, Sendable {
    /// Newest row the reader has had on screen — a high-water mark over the
    /// whole visit, never the rows on screen at the moment they left: reading
    /// down to the newest message and then scrolling back up to reread does
    /// not make what came after unread.
    public var lastSeenAt: Date
    /// The feed row at the top of the screen when the reader left, or nil
    /// when they left at the bottom.
    public var anchorItemID: String?
    /// Where that row's top sat, in points from the top of the viewport
    /// (negative: scrolled partly off). Chat rows can be taller than the
    /// screen, so the row alone can put the reader a screen away.
    public var anchorOffset: Double?

    public init(lastSeenAt: Date, anchorItemID: String? = nil, anchorOffset: Double? = nil) {
        self.lastSeenAt = lastSeenAt
        self.anchorItemID = anchorItemID
        self.anchorOffset = anchorOffset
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

/// Where a session opens.
public enum SessionOpenTarget: Equatable, Sendable {
    /// The newest message.
    case bottom
    /// The first row someone else wrote since the reader last read.
    case firstUnread(String)
    /// The row the reader had at the top of the screen when they left.
    case restore(String)
}

/// Decides where a session opens, in this order:
///
/// 1. The list row showed unread messages → the first of them: after the
///    later of this device's high-water mark and the server's read marker,
///    or the row's count backed up over the last rows, whichever is later.
/// 2. The reader left somewhere mid-history → back to that row.
/// 3. Otherwise → the bottom.
///
/// The row's count gates step 1: when the list showed nothing unread the
/// session is read (the server marks it so when the screen closes), and
/// opening anywhere but where the reader was would contradict the list.
/// It also means a stale device mark older than every loaded row can no
/// longer send the reader to the top of the feed.
public func sessionOpenTarget(
    in items: [FeedItem],
    saved: SessionReadPosition?,
    serverLastReadAt: Date?,
    unreadRowCount: Int,
    excludingSender me: String?
) -> SessionOpenTarget {
    if unreadRowCount > 0 {
        let readUpTo = [saved?.lastSeenAt, serverLastReadAt].compactMap { $0 }.max()
        let byDate = readUpTo.flatMap { firstUnread(in: items, after: $0, excludingSender: me)?.id }
        let byCount = firstUnread(in: items, lastCount: unreadRowCount, excludingSender: me)
        // A read mark older than the loaded rows calls all of them unread;
        // the row's count is the server's own tally. Take whichever starts
        // later, so neither can overshoot to the top of the feed.
        let index = { (id: String?) in id.flatMap { id in items.firstIndex { $0.id == id } } ?? -1 }
        if let id = index(byDate) >= index(byCount) ? byDate : byCount {
            return .firstUnread(id)
        }
    }
    if let anchor = saved?.anchorItemID, items.contains(where: { $0.id == anchor }) {
        return .restore(anchor)
    }
    return .bottom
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
