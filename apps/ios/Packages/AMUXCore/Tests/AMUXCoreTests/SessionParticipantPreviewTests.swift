import XCTest
import SwiftData
@testable import AMUXCore

/// The list's `participantActorIds` land on `Session.participantPreviewIds`
/// for the row avatar; an older server that omits them leaves the cache alone.
@MainActor
final class SessionParticipantPreviewTests: XCTestCase {
    private var container: ModelContainer!

    private func makeContext() throws -> ModelContext {
        container = try ModelContainer(for: Schema(AMUXSchemaV1.models),
                                       configurations: ModelConfiguration(isStoredInMemoryOnly: true))
        return container.mainContext
    }

    private func record(_ id: String, participants: [String]?) -> SessionRecord {
        SessionRecord(
            id: id, teamID: "t", ideaID: nil, createdByActorID: "me", primaryAgentID: nil,
            mode: "collab", title: id, summary: "", participantCount: 3, lastMessagePreview: "",
            lastMessageAt: nil, createdAt: .now, source: "user",
            participantActorIDs: participants
        )
    }

    private func session(_ id: String, in ctx: ModelContext) throws -> Session {
        try XCTUnwrap(try ctx.fetch(FetchDescriptor<Session>(predicate: #Predicate { $0.sessionId == id })).first)
    }

    func test_syncStoresParticipantPreview() throws {
        let ctx = try makeContext()
        _ = SessionListViewModel().syncSessionRecords(
            [record("a", participants: ["x", "y", "z"])], modelContext: ctx)
        XCTAssertEqual(try session("a", in: ctx).participantPreviewIds, ["x", "y", "z"])
    }

    func test_olderServerKeepsCachedPreview() throws {
        let ctx = try makeContext()
        let local = Session(sessionId: "a", teamId: "t")
        local.participantPreviewIds = ["x"]
        ctx.insert(local)
        _ = SessionListViewModel().syncSessionRecords([record("a", participants: nil)], modelContext: ctx)
        XCTAssertEqual(try session("a", in: ctx).participantPreviewIds, ["x"])
    }
}
