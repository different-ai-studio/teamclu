import XCTest
@testable import AMUXCore

final class PushPayloadTests: XCTestCase {
    /// What FC sent before #2050: everything under `data`.
    private let nested: [AnyHashable: Any] = [
        "aps": ["alert": ["title": "Agent", "body": "hi"]],
        "data": [
            "session_id": "s-1", "team_id": "t-1", "message_id": "m-1",
            "sender_actor_id": "agent-1", "preview": "**hi**",
            "sender_kind": "agent", "sender_avatar_url": "https://x/a.png",
        ] as [String: Any],
    ]

    /// What FC sends now: the same keys copied to the top level as well.
    private let flat: [AnyHashable: Any] = [
        "aps": ["alert": ["title": "Agent", "body": "hi"]],
        "session_id": "s-top", "team_id": "t-1", "message_id": "m-1",
        "data": ["session_id": "s-nested"] as [String: Any],
    ]

    func testReadsTheNestedDataObject() {
        XCTAssertEqual(PushPayload.string(PushPayload.sessionID, in: nested), "s-1")
        XCTAssertEqual(PushPayload.string(PushPayload.teamID, in: nested), "t-1")
        XCTAssertEqual(PushPayload.string(PushPayload.messageID, in: nested), "m-1")
        XCTAssertEqual(PushPayload.string(PushPayload.senderActorID, in: nested), "agent-1")
        XCTAssertEqual(PushPayload.string(PushPayload.preview, in: nested), "**hi**")
        XCTAssertEqual(PushPayload.string(PushPayload.senderKind, in: nested), "agent")
        XCTAssertEqual(PushPayload.string(PushPayload.senderAvatarURL, in: nested), "https://x/a.png")
    }

    func testTopLevelWinsOverData() {
        XCTAssertEqual(PushPayload.string(PushPayload.sessionID, in: flat), "s-top")
        XCTAssertEqual(PushPayload.string(PushPayload.teamID, in: flat), "t-1")
    }

    func testMissingNullAndEmptyReadAsNil() {
        let payload: [AnyHashable: Any] = [
            "team_id": "",
            "data": ["team_id": NSNull(), "preview": ""] as [String: Any],
        ]
        XCTAssertNil(PushPayload.string(PushPayload.teamID, in: payload))
        XCTAssertNil(PushPayload.string(PushPayload.preview, in: payload))
        XCTAssertNil(PushPayload.string(PushPayload.sessionID, in: payload))
    }

    func testAnEmptyTopLevelFallsBackToData() {
        let payload: [AnyHashable: Any] = ["session_id": "", "data": ["session_id": "s-1"]]
        XCTAssertEqual(PushPayload.string(PushPayload.sessionID, in: payload), "s-1")
    }

    func testReplyTargetReadsTheNestedShape() {
        XCTAssertEqual(
            NotificationReply.target(from: nested),
            .init(sessionID: "s-1", teamID: "t-1", messageID: "m-1", senderActorID: "agent-1")
        )
    }
}
