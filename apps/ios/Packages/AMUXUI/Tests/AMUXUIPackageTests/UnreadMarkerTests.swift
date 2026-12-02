import Testing
@testable import AMUXUI

@Suite("UnreadMarker")
struct UnreadMarkerTests {
    @Test func readSessionShowsNothing() {
        #expect(UnreadMarker(hasUnread: false, count: 0) == .none)
    }

    @Test func countsUpTo99AreShown() {
        #expect(UnreadMarker(hasUnread: true, count: 1) == .count(1))
        #expect(UnreadMarker(hasUnread: true, count: 99) == .count(99))
    }

    @Test func pastNinetyNineIsADot() {
        #expect(UnreadMarker(hasUnread: true, count: 100) == .dot)
    }

    @Test func unreadWithoutACountIsADot() {
        // Older server (no count) or a session marked unread by hand.
        #expect(UnreadMarker(hasUnread: true, count: 0) == .dot)
    }

    @Test func aCountAloneStillShows() {
        // Optimistic inbox bump can land before hasUnread is reconciled.
        #expect(UnreadMarker(hasUnread: false, count: 3) == .count(3))
    }
}
