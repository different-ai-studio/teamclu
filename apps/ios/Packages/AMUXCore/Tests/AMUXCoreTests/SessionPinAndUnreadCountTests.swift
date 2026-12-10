import XCTest
import SwiftData
@testable import AMUXCore

/// #1701 on the client: the list's per-caller state (unread count, read
/// marker, pin) lands in SwiftData, pins go through the server, and inbox
/// pings keep the local copy honest between refreshes.
@MainActor
final class SessionPinAndUnreadCountTests: XCTestCase {
    private actor PinRepository: SessionsRepository {
        private(set) var pins: [(String, Bool)] = []
        private var failing: Set<String> = []

        func fail(_ id: String) { failing.insert(id) }

        func listSessions(teamID: String) async throws -> [SessionRecord] { [] }
        func markSessionViewed(sessionId: String, lastReadMessageId: String?) async throws {}
        func markSessionUnread(sessionId: String) async throws {}
        func renameSession(sessionId: String, title: String) async throws {}
        func setSessionArchived(sessionId: String, archivedAt: Date?) async throws {}
        func setSessionPinned(sessionId: String, pinned: Bool) async throws {
            if failing.contains(sessionId) { throw CloudAPIError.invalidResponse }
            pins.append((sessionId, pinned))
        }
    }

    private var container: ModelContainer!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        defaults = UserDefaults(suiteName: "SessionPinAndUnreadCountTests.\(UUID().uuidString)")
    }

    private func makeContext() throws -> ModelContext {
        container = try ModelContainer(for: Schema(AMUXSchemaV1.models),
                                       configurations: ModelConfiguration(isStoredInMemoryOnly: true))
        return container.mainContext
    }

    private func record(_ id: String, state: SessionCallerState?, hasUnread: Bool = false) -> SessionRecord {
        SessionRecord(
            id: id, teamID: "t", ideaID: nil, createdByActorID: "me", primaryAgentID: nil,
            mode: "collab", title: id, summary: "", participantCount: 1, lastMessagePreview: "",
            lastMessageAt: nil, createdAt: .now, source: "user", hasUnread: hasUnread,
            callerState: state
        )
    }

    private func session(_ id: String, in ctx: ModelContext) throws -> Session {
        try XCTUnwrap(try ctx.fetch(FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == id })).first)
    }

    func test_syncAppliesCountReadMarkerAndPin() throws {
        let ctx = try makeContext()
        let list = SessionListViewModel()
        let read = Date(timeIntervalSince1970: 1_000)
        defaults.set(true, forKey: SessionListViewModel.localPinsUploadedKey(teamID: "t"))

        let upload = list.syncSessionRecords([
            record("a", state: SessionCallerState(unreadCount: 7, lastReadAt: read, pinnedAt: .now), hasUnread: true),
            record("b", state: SessionCallerState(unreadCount: 0)),
        ], modelContext: ctx, defaults: defaults)

        XCTAssertEqual(upload, [])
        let a = try session("a", in: ctx)
        XCTAssertEqual(a.unreadCount, 7)
        XCTAssertEqual(a.lastReadAt, read)
        XCTAssertTrue(a.isPinned)
        let b = try session("b", in: ctx)
        XCTAssertEqual(b.unreadCount, 0)
        XCTAssertNil(b.lastReadAt)
        XCTAssertFalse(b.isPinned)
    }

    /// An older FC set has_unread when the newest message was the caller's
    /// own, with nothing to read (count 0): the count wins.
    func test_unreadCountDecidesTheDotWhenPresent() throws {
        let ctx = try makeContext()
        defaults.set(true, forKey: SessionListViewModel.localPinsUploadedKey(teamID: "t"))
        _ = SessionListViewModel().syncSessionRecords([
            record("own-last", state: SessionCallerState(unreadCount: 0), hasUnread: true),
            record("counted", state: SessionCallerState(unreadCount: 2), hasUnread: false),
            record("legacy", state: nil, hasUnread: true),
        ], modelContext: ctx, defaults: defaults)

        XCTAssertFalse(try session("own-last", in: ctx).hasUnread)
        XCTAssertTrue(try session("counted", in: ctx).hasUnread)
        XCTAssertTrue(try session("legacy", in: ctx).hasUnread)
    }

    func test_olderServerLeavesLocalStateAlone() throws {
        let ctx = try makeContext()
        let local = Session(sessionId: "a", teamId: "t", isPinned: true)
        local.unreadCount = 3
        ctx.insert(local)
        try ctx.save()

        let upload = SessionListViewModel().syncSessionRecords(
            [record("a", state: nil)], modelContext: ctx, defaults: defaults)

        XCTAssertEqual(upload, [])
        XCTAssertTrue(try session("a", in: ctx).isPinned)
        XCTAssertEqual(try session("a", in: ctx).unreadCount, 3)
    }

    func test_preSyncLocalPinsAreKeptAndUploadedOnce() async throws {
        let ctx = try makeContext()
        ctx.insert(Session(sessionId: "local-pin", teamId: "t", isPinned: true))
        ctx.insert(Session(sessionId: "plain", teamId: "t"))
        try ctx.save()
        let list = SessionListViewModel()
        let repo = PinRepository()

        let first = list.syncSessionRecords([
            record("local-pin", state: SessionCallerState(unreadCount: 0)),
            record("plain", state: SessionCallerState(unreadCount: 0)),
        ], modelContext: ctx, defaults: defaults)
        XCTAssertEqual(first, ["local-pin"])
        XCTAssertTrue(try session("local-pin", in: ctx).isPinned, "kept until the server has it")

        await list.uploadLocalPins(first, teamID: "t", sessionsRepo: repo, defaults: defaults)
        let pins = await repo.pins
        XCTAssertEqual(pins.map(\.0), ["local-pin"])
        XCTAssertTrue(defaults.bool(forKey: SessionListViewModel.localPinsUploadedKey(teamID: "t")))

        // From now on the server is the truth: an unpin elsewhere sticks.
        let second = list.syncSessionRecords([
            record("local-pin", state: SessionCallerState(unreadCount: 0)),
        ], modelContext: ctx, defaults: defaults)
        XCTAssertEqual(second, [])
        XCTAssertFalse(try session("local-pin", in: ctx).isPinned)
    }

    func test_failedUploadIsRetriedNextRefresh() async throws {
        let ctx = try makeContext()
        ctx.insert(Session(sessionId: "p", teamId: "t", isPinned: true))
        try ctx.save()
        let list = SessionListViewModel()
        let repo = PinRepository()
        await repo.fail("p")

        let ids = list.syncSessionRecords([record("p", state: SessionCallerState(unreadCount: 0))],
                                          modelContext: ctx, defaults: defaults)
        await list.uploadLocalPins(ids, teamID: "t", sessionsRepo: repo, defaults: defaults)
        XCTAssertFalse(defaults.bool(forKey: SessionListViewModel.localPinsUploadedKey(teamID: "t")))

        let again = list.syncSessionRecords([record("p", state: SessionCallerState(unreadCount: 0))],
                                            modelContext: ctx, defaults: defaults)
        XCTAssertEqual(again, ["p"])
        XCTAssertTrue(try session("p", in: ctx).isPinned)
    }

    func test_setSessionPinnedIsOptimisticAndRollsBack() async throws {
        let ctx = try makeContext()
        ctx.insert(Session(sessionId: "ok", teamId: "t"))
        ctx.insert(Session(sessionId: "bad", teamId: "t"))
        try ctx.save()
        let list = SessionListViewModel()
        let repo = PinRepository()
        await repo.fail("bad")

        await list.setSessionPinned(sessionId: "ok", pinned: true, sessionsRepo: repo, modelContext: ctx)
        await list.setSessionPinned(sessionId: "bad", pinned: true, sessionsRepo: repo, modelContext: ctx)

        XCTAssertTrue(try session("ok", in: ctx).isPinned)
        XCTAssertFalse(try session("bad", in: ctx).isPinned, "a refused pin moves back")
        let pins = await repo.pins
        XCTAssertEqual(pins.map(\.0), ["ok"])
    }

    func test_inboxPingsMoveTheCount() async throws {
        let ctx = try makeContext()
        ctx.insert(Session(sessionId: "s", teamId: "t"))
        try ctx.save()
        let list = SessionListViewModel()

        for _ in 0..<3 {
            await list.applyInboxPing(InboxPing(sessionID: "s", type: "message", ts: 1),
                                      teamID: "t", sessionsRepo: nil, modelContext: ctx)
        }
        XCTAssertEqual(try session("s", in: ctx).unreadCount, 3)
        XCTAssertTrue(try session("s", in: ctx).hasUnread)

        await list.applyInboxPing(InboxPing(sessionID: "s", type: "read", ts: 2),
                                  teamID: "t", sessionsRepo: nil, modelContext: ctx)
        XCTAssertEqual(try session("s", in: ctx).unreadCount, 0)
        XCTAssertFalse(try session("s", in: ctx).hasUnread)
    }

    func test_unknownPingTypeIsNotAMessage() async throws {
        let ctx = try makeContext()
        ctx.insert(Session(sessionId: "s", teamId: "t"))
        try ctx.save()

        await SessionListViewModel().applyInboxPing(InboxPing(sessionID: "s", type: "something.new", ts: 1),
                                                    teamID: "t", sessionsRepo: nil, modelContext: ctx)
        XCTAssertFalse(try session("s", in: ctx).hasUnread)
        XCTAssertEqual(try session("s", in: ctx).unreadCount, 0)
    }

    func test_messagePingCountStopsAtTheServerCap() async throws {
        let ctx = try makeContext()
        let s = Session(sessionId: "s", teamId: "t")
        s.unreadCount = SessionListViewModel.unreadCountCap
        ctx.insert(s)
        try ctx.save()

        await SessionListViewModel().applyInboxPing(InboxPing(sessionID: "s", type: "message", ts: 1),
                                                    teamID: "t", sessionsRepo: nil, modelContext: ctx)
        XCTAssertEqual(try session("s", in: ctx).unreadCount, SessionListViewModel.unreadCountCap)
    }
}
