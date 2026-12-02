import XCTest
@testable import AMUXCore

/// `LiveSession.pending_permissions` round-trips through the attachment's
/// JSON column back into the live event shape (2026-11-29 approvals fix).
final class PendingPermissionRecordTests: XCTestCase {
    private func request(_ id: String) -> Amux_AcpPermissionRequest {
        var r = Amux_AcpPermissionRequest()
        r.requestID = id
        r.toolName = "bash"
        r.description_p = "git push origin main"
        r.params = ["requester_actor_id": "member-1"]
        var o = Amux_AcpPermissionOption()
        o.optionID = "allow"
        o.kind = "allow_once"
        o.name = "Allow"
        r.options = [o]
        return r
    }

    func test_roundTrip_restoresTheLiveEvent() {
        let json = PendingPermissionRecord.encode([request("r1"), request("r2")])
        let records = PendingPermissionRecord.decode(json)
        XCTAssertEqual(records.map(\.requestID), ["r1", "r2"])
        guard case .permissionRequest(let pr) = records[0].acpEvent.event else {
            return XCTFail("expected a permissionRequest event")
        }
        XCTAssertEqual(pr, request("r1"))
    }

    func test_nothingPending_isEmpty() {
        XCTAssertEqual(PendingPermissionRecord.encode([]), "")
        XCTAssertEqual(PendingPermissionRecord.decode(""), [])
        XCTAssertEqual(PendingPermissionRecord.decode("not json"), [])
    }

    func test_attachmentExposesItsPendingApprovals() {
        let att = AgentAttachment(actorID: "a1", sessionID: "s1",
                                  pendingPermissionsJSON: PendingPermissionRecord.encode([request("r1")]))
        XCTAssertEqual(att.pendingPermissions.first?.toolName, "bash")
    }
}
