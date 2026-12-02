import XCTest
import SwiftData
@testable import AMUXCore

/// Live `message.created` from our own account: FC publishes every persisted
/// human message, so a message this account sent from the desktop arrives on
/// iOS and must be drawn, while a re-arrival of one already shown must not.
@MainActor
final class OwnAccountLiveMessageTests: XCTestCase {
    private func makeViewModel() throws -> (SessionDetailViewModel, ModelContainer) {
        let mqtt = MQTTService(subscribeHook: { _ in }, unsubscribeHook: { _ in })
        let container = try ModelContainer(
            for: Session.self, AgentAttachment.self, AgentEvent.self,
            configurations: ModelConfiguration(isStoredInMemoryOnly: true)
        )
        let service = TeamcluService()
        service.configureRuntimeForTesting(mqtt: mqtt, teamId: "team-1", peerId: "p",
                                           modelContainer: container,
                                           messagesRepository: RecordingMessagesRepository())
        service.setLocalMemberIdForTesting("human-1")
        let session = Session(sessionId: "session-1", teamId: "team-1")
        container.mainContext.insert(session)
        let vm = SessionDetailViewModel(
            mqtt: mqtt, hub: MQTTMessageHub(mqtt: mqtt), teamID: "team-1", peerId: "p",
            session: session, teamcluService: service
        )
        return (vm, container)
    }

    private func message(id: String, text: String, from sender: String = "human-1") -> Teamclu_Message {
        var m = Teamclu_Message()
        m.messageID = id
        m.sessionID = "session-1"
        m.senderActorID = sender
        m.kind = .text
        m.content = text
        m.createdAt = Int64(Date().timeIntervalSince1970)
        return m
    }

    private func prompts(_ vm: SessionDetailViewModel) -> [String] {
        vm.events.filter { $0.eventType == "user_prompt" }.compactMap(\.text)
    }

    func testSameTextTwiceFromAnotherDeviceIsDrawnTwice() throws {
        let (vm, container) = try makeViewModel()
        vm._test_handleIncomingChatMessage(message(id: "m-1", text: "continue"))
        vm._test_handleIncomingChatMessage(message(id: "m-2", text: "continue"))
        XCTAssertEqual(prompts(vm), ["continue", "continue"])
        withExtendedLifetime(container) {}
    }

    func testARearrivalOfTheSameIdIsDrawnOnce() throws {
        let (vm, container) = try makeViewModel()
        vm._test_handleIncomingChatMessage(message(id: "m-1", text: "hi"))
        vm._test_handleIncomingChatMessage(message(id: "m-1", text: "hi"))
        XCTAssertEqual(prompts(vm), ["hi"])
        withExtendedLifetime(container) {}
    }

    func testThisDevicesOwnSendIsNotDrawnAgain() async throws {
        let (vm, container) = try makeViewModel()
        try await vm.sendPrompt("hello", modelContext: container.mainContext)
        let id = try XCTUnwrap(vm.events.compactMap(\.outboxMessageID).first)
        vm._test_handleIncomingChatMessage(message(id: id, text: "hello"))
        XCTAssertEqual(prompts(vm).count, 1)
        withExtendedLifetime(container) {}
    }
}
