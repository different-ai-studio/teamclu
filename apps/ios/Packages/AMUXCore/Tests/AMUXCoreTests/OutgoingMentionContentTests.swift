import XCTest
@testable import AMUXCore

final class OutgoingMentionContentTests: XCTestCase {
    private let agents: [OutgoingMentionContent.Candidate] = [
        .init(actorID: "a1", displayName: "研小蕉 Bot"),
        .init(actorID: "a2", displayName: "MACPRO"),
        .init(actorID: "a3", displayName: "研小蕉"),
    ]

    func test_atMentionNames_skipsFileTokensAndDuplicates() {
        XCTAssertEqual(
            OutgoingMentionContent.atMentionNames(in: "@macpro see @{a/b.md} and @macpro #x"),
            ["macpro"]
        )
    }

    func test_resolve_caseInsensitive() {
        XCTAssertEqual(OutgoingMentionContent.resolveAgentIDs(in: "@macpro hi", candidates: agents), ["a2"])
    }

    func test_resolve_cjkNameFollowedByPunctuation() {
        // No space after a CJK name: the token runs into the punctuation, and
        // the token-has-name-prefix rule still matches it.
        let ids = OutgoingMentionContent.resolveAgentIDs(in: "@研小蕉，帮我看看", candidates: [agents[2]])
        XCTAssertEqual(ids, ["a3"])
    }

    func test_resolve_unknownNameYieldsNothing() {
        XCTAssertEqual(OutgoingMentionContent.resolveAgentIDs(in: "@nobody hi", candidates: agents), [])
    }

    func test_resolve_noAtSignYieldsNothing() {
        XCTAssertEqual(OutgoingMentionContent.resolveAgentIDs(in: "MACPRO hi", candidates: agents), [])
    }

    func test_compose_matchesDesktopShape() {
        XCTAssertEqual(
            OutgoingMentionContent.compose(body: "  hello \n", agentNames: ["A", "B"]),
            "[Mentioned agents: A, B]\n\nhello"
        )
    }

    func test_compose_noNamesLeavesBody() {
        XCTAssertEqual(OutgoingMentionContent.compose(body: "hello", agentNames: []), "hello")
    }

    func test_compose_doesNotDoublePrefix() {
        let once = OutgoingMentionContent.compose(body: "hi", agentNames: ["A"])
        XCTAssertEqual(OutgoingMentionContent.compose(body: once, agentNames: ["A"]), once)
    }

    func test_compose_roundTripsThroughDisplayText() {
        let body = OutgoingMentionContent.compose(body: "深圳有什么好吃的?", agentNames: ["SPRBOT"])
        XCTAssertEqual(
            MentionDisplayText.segments(body),
            [.init(.mention, "@SPRBOT"), .init(.text, " 深圳有什么好吃的?")]
        )
    }
}
