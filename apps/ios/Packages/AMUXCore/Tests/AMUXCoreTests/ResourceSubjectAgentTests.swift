import Testing
@testable import AMUXCore

@Suite struct ResourceSubjectAgentTests {
    private func agent(_ id: String, owner: Bool = false, level: String = "view") -> ConnectedAgent {
        ConnectedAgent(id: id, displayName: id, permissionLevel: level, lastActiveAt: nil, isOwner: owner)
    }

    @Test func listsOnlyAgentsTheViewerOwnsOrAdministers() {
        let agents = [agent("a", owner: true), agent("b", level: "admin"), agent("c", level: "use")]
        #expect(ResourceSubjectAgent.manageable(agents).map(\.id) == ["a", "b"])
    }

    @Test func prefersTheStoredPickThenTheDefaultAgentThenTheFirst() {
        let agents = [agent("a", owner: true), agent("b", owner: true), agent("c", level: "use")]
        #expect(ResourceSubjectAgent.pick(agents: agents, stored: "b", preferred: "a") == "b")
        #expect(ResourceSubjectAgent.pick(agents: agents, stored: "gone", preferred: "b") == "b")
        // A default agent the viewer cannot manage is not offered.
        #expect(ResourceSubjectAgent.pick(agents: agents, stored: nil, preferred: "c") == "a")
        #expect(ResourceSubjectAgent.pick(agents: [agent("c")], stored: "c", preferred: nil) == nil)
    }
}
