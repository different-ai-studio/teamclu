import XCTest
@testable import AMUXCore

final class FeedSenderRunTests: XCTestCase {
    private var sequence = 0

    private func message(from sender: String) -> FeedItem {
        sequence += 1
        let event = AgentEvent(agentId: "s", sequence: sequence, eventType: "user_prompt")
        event.senderActorID = sender
        return .userMessage(event)
    }

    private func turn(by agent: String) -> FeedItem {
        sequence += 1
        let event = AgentEvent(agentId: agent, sequence: sequence, eventType: "output")
        return .completedTurn(id: "turn-\(sequence)", agentID: agent, finalEvent: event, runtimeEvents: [])
    }

    private func error() -> FeedItem {
        sequence += 1
        return .error(AgentEvent(agentId: "s", sequence: sequence, eventType: "error"))
    }

    func testConsecutiveMessagesFromOneSenderShareOneHeader() {
        let a = message(from: "alice"), b = message(from: "alice"), c = message(from: "bob")
        let starts = feedSenderRunStarts(for: [a, b, c], markers: [:])
        XCTAssertEqual(starts, [a.id, c.id])
    }

    func testAnAgentTurnIsItsOwnSender() {
        let a = message(from: "alice"), t1 = turn(by: "agent"), t2 = turn(by: "agent")
        let starts = feedSenderRunStarts(for: [a, t1, t2], markers: [:])
        XCTAssertEqual(starts, [a.id, t1.id])
    }

    func testATimeMarkerStartsANewRun() {
        let a = message(from: "alice"), b = message(from: "alice")
        let starts = feedSenderRunStarts(for: [a, b], markers: [b.id: .time(.now)])
        XCTAssertEqual(starts, [a.id, b.id])
    }

    func testASystemRowBreaksTheRunAndStartsNone() {
        let a = message(from: "alice"), e = error(), b = message(from: "alice")
        let starts = feedSenderRunStarts(for: [a, e, b], markers: [:])
        XCTAssertEqual(starts, [a.id, b.id])
    }
}
