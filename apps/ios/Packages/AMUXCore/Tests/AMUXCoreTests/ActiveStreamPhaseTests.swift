import XCTest
@testable import AMUXCore

final class ActiveStreamPhaseTests: XCTestCase {
    private var sequence = 0

    private func event(_ type: String, text: String? = nil, tool: String? = nil, complete: Bool = false) -> AgentEvent {
        sequence += 1
        let e = AgentEvent(agentId: "agent", sequence: sequence, eventType: type)
        e.text = text
        e.toolName = tool
        e.isComplete = complete
        return e
    }

    func testNothingBackYetIsPending() {
        XCTAssertEqual(ActiveStreamPhase.resolve(liveText: "", events: []), .pending)
    }

    func testThinkingShowsTheStageNotTheText() {
        let phase = ActiveStreamPhase.resolve(liveText: "", events: [event("thinking", text: "secret plan")])
        XCTAssertEqual(phase, .thinking)
    }

    func testARunningToolShowsItsName() {
        let phase = ActiveStreamPhase.resolve(liveText: "", events: [event("tool_use", tool: " bash ")])
        XCTAssertEqual(phase, .tool(name: "bash"))
    }

    func testAReturnedToolIsBetweenSteps() {
        let phase = ActiveStreamPhase.resolve(liveText: "", events: [event("tool_use", tool: "bash", complete: true)])
        XCTAssertEqual(phase, .working)
    }

    func testLiveTextWinsAndFoldsOntoOneLine() {
        let phase = ActiveStreamPhase.resolve(
            liveText: "First line\n\n  second   line",
            events: [event("tool_use", tool: "bash")]
        )
        XCTAssertEqual(phase, .replying(snippet: "First line second line"))
    }

    func testTheSnippetKeepsOnlyTheTail() {
        let long = String(repeating: "a", count: 500) + "END"
        guard case .replying(let snippet) = ActiveStreamPhase.resolve(liveText: long, events: []) else {
            return XCTFail("expected replying")
        }
        XCTAssertEqual(snippet.count, 240)
        XCTAssertTrue(snippet.hasSuffix("END"))
    }
}
