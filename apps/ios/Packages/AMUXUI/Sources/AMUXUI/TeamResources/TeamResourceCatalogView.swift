import SwiftUI
import AMUXCore
import AMUXSharedUI

/// The team-wide catalog the drawer opens: every skill or MCP server the team
/// has published (installed ones marked for the chosen agent), or the team's
/// environment keys.
///
/// Read-only, like `ActorResourceListView`: installing writes a local
/// lockfile next to the server row, which only the desktop can do.
struct TeamResourceCatalogView: View {
    let kind: TeamResourceKind
    let teamID: String?
    let repository: (any TeamResourceRepository)?
    /// The team's agents the viewer can see. Skills and MCP installs belong to
    /// an agent, so those two lists speak for one picked from these, like the
    /// desktop's agent menu (`ResourceSubjectAgent`).
    var agents: [ConnectedAgent] = []
    /// The member's default agent: the first choice when nothing is stored.
    var preferredAgentID: String?
    /// Fetches `agents` when they have not been loaded yet.
    var reloadAgents: (() async -> Void)?

    @AppStorage(ResourceSubjectAgent.storageKey) private var storedAgentID = ""

    private var usesAgent: Bool { kind != .env }
    private var manageableAgents: [ConnectedAgent] { ResourceSubjectAgent.manageable(agents) }
    /// The agent whose installs the list marks; nil until one exists.
    private var subjectAgentID: String? {
        ResourceSubjectAgent.pick(agents: agents, stored: storedAgentID.isEmpty ? nil : storedAgentID,
                                  preferred: preferredAgentID)
    }

    /// Set in the middle column of the wide layout: rows open their page in
    /// the detail column. On a phone the rows are read-only.
    @Environment(\.columnRouteOpener) private var columnRouteOpener

    @State private var skills: [TeamSkillRecord] = []
    @State private var servers: [TeamMcpServerRecord] = []
    @State private var envKeys: [TeamEnvSecretRecord] = []
    @State private var isLoading = true
    @State private var hasLoaded = false
    @State private var errorMessage: String?

    var body: some View {
        List {
            if usesAgent {
                Section { agentMenu }
            }
            if let errorMessage {
                Section {
                    Text(errorMessage)
                        .font(.callout)
                        .foregroundStyle(Color.amux.cinnabarDeep)
                }
            } else if isLoading && !hasLoaded {
                Section { ProgressView().frame(maxWidth: .infinity) }
                    .listRowBackground(Color.clear)
            } else if isEmpty {
                Section {
                    ContentUnavailableView(
                        emptyTitle,
                        systemImage: kind.symbol,
                        description: Text(emptyDescription)
                    )
                }
                .listRowBackground(Color.clear)
            } else {
                Section {
                    rows
                } header: {
                    if let header { Text(header) }
                } footer: {
                    Text(footnote)
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.amux.mist)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .refreshable { await load() }
        .task(id: subjectAgentID) { await load() }
        .task {
            if usesAgent, agents.isEmpty { await reloadAgents?() }
        }
    }

    /// "Agent: 名字 ⌄", the desktop's selector at the top of Skills and MCP.
    @ViewBuilder
    private var agentMenu: some View {
        if manageableAgents.isEmpty {
            Label {
                Text(verbatim: agents.isEmpty ? "正在载入 Agent…" : "没有可管理的 Agent")
                    .foregroundStyle(.secondary)
            } icon: {
                Image(systemName: "cpu")
            }
        } else {
            Menu {
                ForEach(manageableAgents) { agent in
                    Button {
                        storedAgentID = agent.id
                    } label: {
                        if agent.id == subjectAgentID {
                            Label(agent.displayName, systemImage: "checkmark")
                        } else {
                            Text(agent.displayName)
                        }
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "cpu")
                        .foregroundStyle(.secondary)
                    Text(manageableAgents.first { $0.id == subjectAgentID }?.displayName ?? "选择 Agent")
                        .foregroundStyle(Color.amux.onyx)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("teamResources.agentMenu")
        }
    }

    @ViewBuilder
    private var rows: some View {
        switch kind {
        case .skills:
            ForEach(skills) { skill in
                openable(.skill(skill)) { TeamSkillRow(skill: skill, showsInstalled: true, showsWhenToUse: true) }
            }
        case .mcp:
            ForEach(servers) { server in
                openable(.mcp(server)) { TeamMcpServerRow(server: server, showsInstalled: true, showsDescription: true) }
            }
        case .env:
            ForEach(envKeys) { key in
                openable(.env(key)) { TeamEnvKeyRow(key: key) }
            }
        }
    }

    @ViewBuilder
    private func openable<Row: View>(_ detail: ColumnDetail, @ViewBuilder row: () -> Row) -> some View {
        if let columnRouteOpener {
            let isSelected = columnRouteOpener.selected == detail.key
            Button { columnRouteOpener.show(detail) } label: {
                HStack(spacing: 0) {
                    row()
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowBackground(isSelected ? Color.amux.pebble : nil)
        } else {
            row()
        }
    }

    private var title: String {
        switch kind {
        case .skills: "技能"
        case .mcp: "MCP"
        case .env: "密钥保险箱"
        }
    }

    private var header: String? {
        switch kind {
        case .skills:
            let installed = skills.filter(\.installed).count
            return subjectAgentID == nil ? "\(skills.count) 个技能" : "\(skills.count) 个技能 · 已安装 \(installed)"
        case .mcp:
            let installed = servers.filter(\.installed).count
            return subjectAgentID == nil ? "\(servers.count) 个服务" : "\(servers.count) 个服务 · 已安装 \(installed)"
        case .env:
            return "\(envKeys.count) 个密钥"
        }
    }

    private var footnote: String {
        switch kind {
        case .skills, .mcp:
            "安装与更新请在桌面端操作。"
        case .env:
            "全团队共享。值已加密，只能在桌面端使用，手机上看不到。"
        }
    }

    private var isEmpty: Bool {
        switch kind {
        case .skills: skills.isEmpty
        case .mcp: servers.isEmpty
        case .env: envKeys.isEmpty
        }
    }

    private var emptyTitle: String {
        switch kind {
        case .skills: "还没有技能"
        case .mcp: "还没有 MCP 服务"
        case .env: "还没有密钥"
        }
    }

    private var emptyDescription: String {
        switch kind {
        case .skills: "团队发布的技能会出现在这里。"
        case .mcp: "团队共享的 MCP 服务会出现在这里。"
        case .env: "团队共享的环境变量会出现在这里。"
        }
    }

    private func load() async {
        guard let repository, let teamID, !teamID.isEmpty else {
            errorMessage = "未加入团队。"
            isLoading = false
            return
        }
        isLoading = true
        do {
            switch kind {
            case .skills:
                skills = try await repository.listSkills(teamID: teamID, actorID: subjectAgentID)
            case .mcp:
                servers = try await repository.listMcpServers(teamID: teamID, actorID: subjectAgentID)
            case .env:
                envKeys = try await repository.listEnvSecrets(teamID: teamID)
            }
            errorMessage = nil
            hasLoaded = true
        } catch is CancellationError {
            // A pull-to-refresh released mid-flight; keep what is shown.
        } catch {
            if !hasLoaded { errorMessage = error.localizedDescription }
        }
        isLoading = false
    }
}
