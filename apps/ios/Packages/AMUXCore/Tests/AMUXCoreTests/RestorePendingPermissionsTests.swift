import Foundation
import SwiftData
import Testing
@testable import AMUXCore

/// A device that opens a session after the live `permissionRequest` went by
/// still shows the approval, from the daemon's retained presence (2026-11-29).
@Suite("SessionDetailViewModel — pending approvals from presence")
@MainActor
struct RestorePendingPermissionsTests {
    private let sessionID = "5e3a1d2c-0b9f-4c8e-9a7d-6f5e4d3c2b1a"

    private func request(_ id: String) -> Amux_AcpPermissionRequest {
        var r = Amux_AcpPermissionRequest()
        r.requestID = id
        r.toolName = "bash"
        r.description_p = "git push origin main"
        var o = Amux_AcpPermissionOption()
        o.optionID = "allow"
        o.kind = "allow_once"
        o.name = "Allow"
        r.options = [o]
        return r
    }

    @Test("each pending approval appears once, with its options, and nothing is auto-approved")
    func restoresOnce() throws {
        let container = try ModelContainer(
            for: AgentEvent.self, Session.self, SessionMessage.self, AgentAttachment.self,
            configurations: ModelConfiguration(isStoredInMemoryOnly: true)
        )
        let ctx = ModelContext(container)
        let session = Session(sessionId: sessionID, teamId: "team-1")
        session.autoApprovePermissions = true
        ctx.insert(session)
        try ctx.save()
        let mqtt = MQTTService()
        let vm = SessionDetailViewModel(runtime: nil, mqtt: mqtt, hub: MQTTMessageHub(mqtt: mqtt),
                                        teamID: "team-1", peerId: "peer", session: session)
        vm._test_start(modelContext: ctx)

        let attachment = AgentAttachment(
            actorID: "agent-1", sessionID: sessionID,
            pendingPermissionsJSON: PendingPermissionRecord.encode([request("r1")])
        )
        let elsewhere = AgentAttachment(
            actorID: "agent-1", sessionID: "another-session",
            pendingPermissionsJSON: PendingPermissionRecord.encode([request("r9")])
        )
        vm.restorePendingPermissions(from: [attachment, elsewhere], modelContext: ctx)
        vm.restorePendingPermissions(from: [attachment, elsewhere], modelContext: ctx)

        let cards = vm.events.filter { $0.eventType == "permission_request" }
        #expect(cards.map(\.toolId) == ["r1"])
        #expect(cards.first?.senderActorID == "agent-1")
        #expect(vm.permissionOptionsByRequestID["r1"]?.first?.kind == "allow_once")
        #expect(!vm.isAgentWorking, "a restored approval is not a sign of new work")
    }
}
