import XCTest
@testable import AMUXCore

@MainActor
final class SessionReadPositionTests: XCTestCase {
    private let suite = "SessionReadPositionTests"
    private var defaults: UserDefaults!

    override func setUp() {
        defaults = UserDefaults(suiteName: suite)
        defaults.removePersistentDomain(forName: suite)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suite)
    }

    private func message(_ seconds: TimeInterval, from sender: String) -> FeedItem {
        let event = AgentEvent(agentId: "s", sequence: 0, eventType: "user_prompt")
        event.timestamp = Date(timeIntervalSince1970: seconds)
        event.senderActorID = sender
        return .userMessage(event)
    }

    func testPositionSurvivesANewStore() {
        let position = SessionReadPosition(lastSeenAt: Date(timeIntervalSince1970: 100), anchorItemID: "row-7")
        SessionReadPositionStore(defaults: defaults).save(position, for: "s1")
        XCTAssertEqual(SessionReadPositionStore(defaults: defaults).position(for: "s1"), position)
        XCTAssertNil(SessionReadPositionStore(defaults: defaults).position(for: "s2"))
    }

    /// Positions stored before `anchorOffset` existed still decode.
    func testPositionWithoutOffsetDecodes() throws {
        let json = #"{"lastSeenAt": 100, "anchorItemID": "row-3"}"#
        let position = try JSONDecoder().decode(SessionReadPosition.self, from: Data(json.utf8))
        XCTAssertEqual(position.anchorItemID, "row-3")
        XCTAssertNil(position.anchorOffset)
    }

    func testRemoveAllForgetsEverything() {
        let store = SessionReadPositionStore(defaults: defaults)
        store.save(SessionReadPosition(lastSeenAt: .now), for: "s1")
        store.removeAll()
        XCTAssertNil(SessionReadPositionStore(defaults: defaults).position(for: "s1"))
    }

    func testFirstUnreadSkipsWhatWasSeenAndWhatIWrote() throws {
        let seen = message(100, from: "other")
        let mine = message(200, from: "me")
        let new1 = message(300, from: "other")
        let new2 = message(400, from: "other")
        let result = try XCTUnwrap(firstUnread(
            in: [seen, mine, new1, new2],
            after: Date(timeIntervalSince1970: 150),
            excludingSender: "me"
        ))
        XCTAssertEqual(result.id, new1.id)
        XCTAssertEqual(result.count, 2)
    }

    func testNothingUnreadIsNil() {
        let items = [message(100, from: "other"), message(200, from: "me")]
        XCTAssertNil(firstUnread(in: items, after: Date(timeIntervalSince1970: 100), excludingSender: "me"))
    }

    func testUnreadCountBacksUpOverOthersRowsOnly() {
        let a = message(100, from: "other")
        let b = message(200, from: "other")
        let mine = message(300, from: "me")
        let c = message(400, from: "other")
        let items = [a, b, mine, c]
        XCTAssertEqual(firstUnread(in: items, lastCount: 2, excludingSender: "me"), b.id)
        XCTAssertEqual(firstUnread(in: items, lastCount: 1, excludingSender: "me"), c.id)
        XCTAssertNil(firstUnread(in: items, lastCount: 0, excludingSender: "me"))
        XCTAssertNil(firstUnread(in: items, lastCount: 9, excludingSender: "me"))
    }

    func testOpenUnreadCountIsTakenOnce() {
        let counts = SessionOpenUnreadCounts()
        counts.record(3, for: "s1")
        XCTAssertEqual(counts.take(for: "s1"), 3)
        XCTAssertEqual(counts.take(for: "s1"), 0)
    }

    // MARK: - Where a session opens

    private func feed(_ count: Int) -> [FeedItem] {
        (0..<count).map { message(Double($0 + 1) * 100, from: $0 % 3 == 0 ? "me" : "other") }
    }

    private func date(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: seconds) }

    func testOpensAtBottomWithNothingSaved() {
        XCTAssertEqual(
            sessionOpenTarget(in: feed(10), saved: nil, serverLastReadAt: nil, unreadRowCount: 0, excludingSender: "me"),
            .bottom
        )
    }

    func testLeftMidHistoryReturnsThere() {
        let items = feed(30)
        let saved = SessionReadPosition(lastSeenAt: date(3000), anchorItemID: items[12].id)
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: date(3000), unreadRowCount: 0, excludingSender: "me"),
            .restore(items[12].id)
        )
    }

    /// The reported bug: reading down to the newest, scrolling back up, and
    /// leaving used to store the mid rows as "last seen", so everything below
    /// read as unread and the reopen jumped. With no unread on the row, the
    /// date is never used to pick a row.
    func testStaleDeviceMarkWithoutUnreadNeverJumps() {
        let items = feed(30)
        let saved = SessionReadPosition(lastSeenAt: date(50), anchorItemID: nil)
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: nil, unreadRowCount: 0, excludingSender: "me"),
            .bottom
        )
    }

    func testLeftAtBottomOpensAtBottom() {
        let items = feed(30)
        let saved = SessionReadPosition(lastSeenAt: date(3000), anchorItemID: nil)
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: nil, unreadRowCount: 0, excludingSender: "me"),
            .bottom
        )
    }

    func testAnchorNoLongerInFeedOpensAtBottom() {
        let saved = SessionReadPosition(lastSeenAt: date(3000), anchorItemID: "gone")
        XCTAssertEqual(
            sessionOpenTarget(in: feed(30), saved: saved, serverLastReadAt: nil, unreadRowCount: 0, excludingSender: "me"),
            .bottom
        )
    }

    func testUnreadWinsOverSavedAnchor() {
        let items = feed(30) // rows at 100…3000
        let saved = SessionReadPosition(lastSeenAt: date(2650), anchorItemID: items[5].id)
        // Others' rows after 2650: 2700 (index 26), 2900, 3000 — index 27 (2800) is "me".
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: nil, unreadRowCount: 3, excludingSender: "me"),
            .firstUnread(items[26].id)
        )
    }

    func testServerMarkCoversReadingOnAnotherDevice() {
        let items = feed(30)
        let saved = SessionReadPosition(lastSeenAt: date(500), anchorItemID: nil)
        // Read elsewhere up to 2850: only 2900 and 3000 are new.
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: date(2850), unreadRowCount: 2, excludingSender: "me"),
            .firstUnread(items[28].id)
        )
    }

    /// A device mark older than every loaded row would call the whole feed
    /// unread and open at its top; the row's count keeps it near the end.
    func testMarkOlderThanLoadedRowsDefersToTheCount() {
        let items = feed(30)
        let saved = SessionReadPosition(lastSeenAt: date(1), anchorItemID: nil)
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: nil, unreadRowCount: 2, excludingSender: "me"),
            .firstUnread(items[28].id)
        )
    }

    func testNeverOpenedAnywhereBacksUpByCount() {
        let items = feed(30)
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: nil, serverLastReadAt: nil, unreadRowCount: 1, excludingSender: "me"),
            .firstUnread(items[29].id)
        )
    }

    func testUnreadCountButNothingNewerFallsBackToAnchor() {
        let items = feed(30)
        let saved = SessionReadPosition(lastSeenAt: date(9000), anchorItemID: items[4].id)
        XCTAssertEqual(
            sessionOpenTarget(in: items, saved: saved, serverLastReadAt: nil, unreadRowCount: 40, excludingSender: "me"),
            .restore(items[4].id)
        )
    }
}
