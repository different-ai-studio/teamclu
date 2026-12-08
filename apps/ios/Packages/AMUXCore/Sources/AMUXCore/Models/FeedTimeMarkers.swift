import Foundation

/// A centred time label shown above a feed row, IM style: the day when the
/// conversation crosses midnight, otherwise just the time after a pause.
public enum FeedTimeMarker: Equatable, Sendable {
    /// First row of a calendar day (or of the feed): day and time.
    case day(Date)
    /// Same day as the row before, but after a gap: time only.
    case time(Date)
}

extension FeedItem {
    /// When the row happened, for time markers. A live turn has none — it is
    /// happening now and sits at the bottom.
    public var markerDate: Date? {
        switch self {
        case .userMessage(let e), .permission(let e), .todo(let e), .error(let e):
            return e.timestamp
        case .completedTurn(_, _, let finalEvent, _):
            return finalEvent.timestamp
        case .activeStream:
            return nil
        }
    }
}

/// Feed row id → the marker to draw above it. Rows without an entry get
/// none. A new day always gets a `.day`; within a day a pause longer than
/// `gap` (5 minutes, as in WeChat) gets a `.time`.
public func feedTimeMarkers(
    for items: [FeedItem],
    gap: TimeInterval = 5 * 60,
    calendar: Calendar = .current
) -> [String: FeedTimeMarker] {
    var markers: [String: FeedTimeMarker] = [:]
    var previous: Date?
    for item in items {
        guard let date = item.markerDate else { continue }
        if let previous, calendar.isDate(previous, inSameDayAs: date) {
            if date.timeIntervalSince(previous) > gap {
                markers[item.id] = .time(date)
            }
        } else {
            markers[item.id] = .day(date)
        }
        previous = date
    }
    return markers
}

// MARK: - Sender runs

extension FeedItem {
    /// Who the row speaks for, for grouping consecutive rows IM style. Nil
    /// for system rows (permission, todo, error), which break a run.
    public var senderActorID: String? {
        switch self {
        case .userMessage(let e):
            // A prompt not yet stamped with a sender is the local user's own
            // (outbox): "" keeps it a sender, distinct from system rows.
            return e.senderActorID ?? ""
        case .completedTurn(_, let agentID, _, _), .activeStream(_, let agentID, _):
            return agentID
        case .permission, .todo, .error:
            return nil
        }
    }
}

/// Ids of the rows that open a sender run: the first row after a different
/// sender, a system row, or a time marker. Only these draw the sender's name
/// and avatar; the rows after them sit tight underneath, as in WeChat or
/// Telegram, instead of repeating who said it on every message.
public func feedSenderRunStarts(
    for items: [FeedItem],
    markers: [String: FeedTimeMarker]
) -> Set<String> {
    var starts: Set<String> = []
    var previousSender: String?
    for item in items {
        let sender = item.senderActorID
        if let sender, sender == previousSender, markers[item.id] == nil {
            // Same speaker, no pause: a continuation.
        } else if sender != nil {
            starts.insert(item.id)
        }
        previousSender = sender
    }
    return starts
}
