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
}
