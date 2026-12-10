import XCTest
@testable import AMUXCore

/// After a reconnect the seed pages back until it meets a message already
/// shown, instead of taking only the newest page and leaving a hole.
@MainActor
final class GapFillPagingTests: XCTestCase {
    private func row(_ n: Int) -> MessageRecord {
        MessageRecord(
            id: "msg-\(n)", teamID: "team-1", sessionID: "s-1", senderActorID: "human-2",
            kind: "user_message", content: "message \(n)",
            createdAt: Date(timeIntervalSince1970: TimeInterval(n * 60)), updatedAt: nil, model: nil,
            turnID: nil, replyToMessageID: nil, mentionActorIDs: [], sequence: 0, trace: nil
        )
    }

    /// Pages of two, newest first: cursor "p<k>" serves page k (1-based from newest).
    private func pages(total: Int) -> (first: MessagePage, fetch: (String) async throws -> MessagePage) {
        let pageCount = (total + 1) / 2
        func page(_ k: Int) -> MessagePage {
            let newest = total - (k - 1) * 2
            let rows = [newest - 1, newest].filter { $0 >= 1 }.map(row)
            return MessagePage(messages: rows, nextCursor: k < pageCount ? "p\(k + 1)" : nil)
        }
        return (page(1), { cursor in page(Int(cursor.dropFirst())!) })
    }

    func testNothingKnownTakesOnlyTheNewestPage() async {
        let (first, fetch) = pages(total: 10)
        let fill = await SessionDetailViewModel.fetchNewestUntilOverlap(
            first: first, knownIDs: [], maxPages: 10, fetchPage: fetch)
        XCTAssertEqual(fill.records.map(\.id), ["msg-9", "msg-10"])
        XCTAssertEqual(fill.nextCursor, "p2")
        XCTAssertTrue(fill.overlapped)
    }

    func testPagesBackUntilAKnownMessage() async {
        let (first, fetch) = pages(total: 10)
        let fill = await SessionDetailViewModel.fetchNewestUntilOverlap(
            first: first, knownIDs: ["msg-3", "msg-4"], maxPages: 10, fetchPage: fetch)
        XCTAssertEqual(Set(fill.records.map(\.id)), Set((3...10).map { "msg-\($0)" }))
        XCTAssertTrue(fill.overlapped)
        XCTAssertEqual(fill.nextCursor, "p5")
    }

    func testOverlapOnTheFirstPageFetchesNoMore() async {
        let (first, _) = pages(total: 10)
        let fill = await SessionDetailViewModel.fetchNewestUntilOverlap(
            first: first, knownIDs: ["msg-9"], maxPages: 10,
            fetchPage: { _ in XCTFail("should not page"); return MessagePage(messages: [], nextCursor: nil) })
        XCTAssertEqual(fill.records.count, 2)
        XCTAssertTrue(fill.overlapped)
    }

    func testTheCapLeavesAGapWithACursor() async {
        let (first, fetch) = pages(total: 40)
        let fill = await SessionDetailViewModel.fetchNewestUntilOverlap(
            first: first, knownIDs: ["msg-1"], maxPages: 3, fetchPage: fetch)
        XCTAssertEqual(fill.records.count, 6)
        XCTAssertFalse(fill.overlapped)
        XCTAssertEqual(fill.nextCursor, "p4")
    }

    func testReachingTheStartIsNotAGap() async {
        let (first, fetch) = pages(total: 6)
        let fill = await SessionDetailViewModel.fetchNewestUntilOverlap(
            first: first, knownIDs: ["deleted-message"], maxPages: 10, fetchPage: fetch)
        XCTAssertEqual(fill.records.count, 6)
        XCTAssertTrue(fill.overlapped)
        XCTAssertNil(fill.nextCursor)
    }
}
