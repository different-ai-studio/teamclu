import XCTest
import SwiftData
@testable import AMUXCore

/// Regenerate re-asks the prompt that started a turn, addressed to that
/// turn's agent, without disturbing the composer's agent selection.
@MainActor
final class RegenerateReplyTests: XCTestCase {

    private func makeViewModel(repo: RecordingMessagesRepository) throws -> (SessionDetailViewModel, ModelContext, ModelContainer) {
        let mqtt = MQTTService(
            subscribeHook: { _ in }, unsubscribeHook: { _ in },
            publishHook: { _, _, _ in }
        )
        let container = try ModelContainer(
            for: Session.self, AgentAttachment.self, AgentEvent.self,
            configurations: ModelConfiguration(isStoredInMemoryOnly: true)
        )
        let service = TeamcluService()
        service.configureRuntimeForTesting(mqtt: mqtt, teamId: "team-1", peerId: "p",
                                           modelContainer: container, messagesRepository: repo)
        service.setLocalMemberIdForTesting("human-1")
        let context = container.mainContext
        let session = Session(sessionId: "session-1", teamId: "team-1")
        context.insert(session)
        let vm = SessionDetailViewModel(
            mqtt: mqtt, hub: MQTTMessageHub(mqtt: mqtt), teamID: "team-1", peerId: "p",
            session: session, teamcluService: service
        )
        vm._installPerfFixture(turns: 3, modelContext: context)
        return (vm, context, container)
    }

    private func lastTurn(_ vm: SessionDetailViewModel) throws -> (id: String, agentID: String) {
        for item in vm.feedItems.reversed() {
            if case .completedTurn(let id, let agentID, _, _) = item { return (id, agentID) }
        }
        throw XCTSkip("fixture has no completed turn")
    }

    func testFindsThePromptDirectlyAboveTheTurn() throws {
        let (vm, _, container) = try makeViewModel(repo: RecordingMessagesRepository())
        let turn = try lastTurn(vm)
        let index = try XCTUnwrap(vm.feedItems.firstIndex { $0.id == turn.id })
        let expected = vm.feedItems[..<index].reversed().compactMap { item -> AgentEvent? in
            if case .userMessage(let e) = item { return e }
            return nil
        }.first
        XCTAssertNotNil(expected)
        XCTAssertTrue(vm.promptForRegeneration(turnItemID: turn.id) === expected)
        withExtendedLifetime(container) {}
    }

    func testAPromptWithFilesIsNotOfferedForRegeneration() throws {
        let (vm, _, container) = try makeViewModel(repo: RecordingMessagesRepository())
        let turn = try lastTurn(vm)
        let prompt = try XCTUnwrap(vm.promptForRegeneration(turnItemID: turn.id))
        prompt.attachments = [MessageAttachment(filename: "b.png", mime: "image/png", size: 1, bucketPath: "a/b.png")]
        XCTAssertNil(vm.promptForRegeneration(turnItemID: turn.id))
        withExtendedLifetime(container) {}
    }

    func testRegenerateMentionsTheTurnsAgentAndLeavesTheChipsAlone() async throws {
        let repo = RecordingMessagesRepository()
        let (vm, context, container) = try makeViewModel(repo: repo)
        let turn = try lastTurn(vm)
        let prompt = try XCTUnwrap(vm.promptForRegeneration(turnItemID: turn.id)?.text)
        vm.setAgentChipSelection([])

        try await vm.regenerate(turnItemID: turn.id, agentID: turn.agentID, modelContext: context)

        let inserted = await repo.inserted
        let sent = try XCTUnwrap(inserted.last)
        XCTAssertEqual(sent.mentionActorIDs, [turn.agentID])
        XCTAssertTrue(sent.content.hasSuffix(prompt))
        XCTAssertTrue(vm.agentChipSelection.isEmpty)
        withExtendedLifetime(container) {}
    }
}
