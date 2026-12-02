import Testing
import Foundation
@testable import AMUXCore

// `TimelineState.containsMessage(id:)` decides whether a live `message.created`
// from our own actor is a loopback of this device's send (already on screen)
// or a message the same account sent from another device (must be drawn).

@Suite("TimelineState.containsMessage — own-account loopback vs other device")
struct TimelineContainsMessageTests {
    private func stateWithLocalSend(_ clientID: String) -> TimelineState {
        var state = TimelineState()
        ChatTimelineReducer.apply(
            .localPrompt(LocalPromptInput(clientID: clientID,
                                          senderActorID: "user-1",
                                          content: "hi",
                                          createdAt: Date(timeIntervalSince1970: 100))),
            to: &state
        )
        return state
    }

    @Test("this device's optimistic send is found by its message id")
    func findsLocalSend() {
        let state = stateWithLocalSend("736cca17-3f68-406d-a499-b083be81d71f")
        #expect(state.containsMessage(id: "736cca17-3f68-406d-a499-b083be81d71f"))
    }

    @Test("matching ignores case (uuid columns hand ids back lowercase)")
    func caseInsensitive() {
        let state = stateWithLocalSend("736cca17-3f68-406d-a499-b083be81d71f")
        #expect(state.containsMessage(id: "736CCA17-3F68-406D-A499-B083BE81D71F"))
    }

    @Test("a message sent from another device is not on the timeline")
    func otherDeviceMessageIsNew() {
        let state = stateWithLocalSend("736cca17-3f68-406d-a499-b083be81d71f")
        #expect(!state.containsMessage(id: "e6e1b21c-bdb8-4ba9-b4d5-ef65b1a22f72"))
    }

    @Test("a send already adopted under its server id is still found")
    func adoptedEntryFound() {
        var state = stateWithLocalSend("m-1")
        ChatTimelineReducer.apply(
            .liveMessage(LiveMessageInput(messageID: "m-1", clientLocalID: "m-1",
                                          senderActorID: "user-1", content: "hi",
                                          createdAt: Date(timeIntervalSince1970: 101),
                                          replyToMessageID: nil)),
            to: &state
        )
        #expect(state.entries.count == 1)
        #expect(state.containsMessage(id: "m-1"))
    }

    @Test("an empty id never matches")
    func emptyId() {
        #expect(!TimelineState().containsMessage(id: ""))
    }
}
