import Foundation

/// Which agent the Skills and MCP catalogs speak for. Installs belong to an
/// agent, never to the member looking at the list, so "installed" only means
/// something once one is chosen. Mirrors the desktop's Skills/MCP agent menu
/// (`TeamShareListColumn` + `pickDefaultSubjectActor`): the menu lists the
/// agents the viewer owns or administers, and the default is the last pick,
/// then the member's default agent, then the first one.
public enum ResourceSubjectAgent {
    /// `UserDefaults` key for the last pick (an agent id), shared by the list
    /// and the detail column so both read the same agent.
    public static let storageKey = "teamResources.subjectAgentID"

    public static func manageable(_ agents: [ConnectedAgent]) -> [ConnectedAgent] {
        agents.filter { $0.isOwner || $0.permissionLevel == "admin" }
    }

    public static func pick(agents: [ConnectedAgent], stored: String?, preferred: String?) -> String? {
        let ids = Set(manageable(agents).map(\.id))
        for candidate in [stored, preferred] {
            if let candidate, ids.contains(candidate) { return candidate }
        }
        return manageable(agents).first?.id
    }
}
