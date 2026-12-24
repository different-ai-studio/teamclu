import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI

// MARK: - AddAgentSheet

/// Picker presented from `SessionDetailView` when the user taps "Add agent"
/// in the session member sheet. Each row is a `ConnectedAgent` candidate
/// (already filtered to exclude agents currently in the session); tapping
/// one pushes `AddAgentConfigView`, where the workspace, model and permission
/// are picked before `onConfirm` fires.
///
/// The workspace starts on the agent's stored default, then its first own
/// workspace. Never borrow another agent's team-visible row.
public struct AddAgentSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Query private var cachedActors: [CachedActor]

    let candidates: [ConnectedAgent]
    let teamID: String
    let workspacesRepository: (any WorkspaceRepository)?
    let agentPresenceStore: AgentPresenceStore?
    /// The session's current mode; the permission choice starts on it.
    let permissionMode: SessionPermissionMode
    let onConfirm: (AddAgentSelection) -> Void

    @State private var workspaceStore: WorkspaceStore?
    @State private var errorMessage: String?
    @State private var configuringAgent: ConnectedAgent?
    /// Each agent's own workspaces: the team-wide list is one capped page.
    @State private var workspacesByAgent: [String: [WorkspaceRecord]] = [:]

    public init(candidates: [ConnectedAgent],
                teamID: String,
                workspacesRepository: (any WorkspaceRepository)? = nil,
                agentPresenceStore: AgentPresenceStore? = nil,
                permissionMode: SessionPermissionMode = .ask,
                onConfirm: @escaping (AddAgentSelection) -> Void) {
        self.candidates = candidates
        self.teamID = teamID
        self.workspacesRepository = workspacesRepository
        self.agentPresenceStore = agentPresenceStore
        self.permissionMode = permissionMode
        self.onConfirm = onConfirm
    }

    private func isOnline(_ agent: ConnectedAgent) -> Bool {
        agent.isOnline(devicePresence: agentPresenceStore?.presence(forAgent: agent.id) ?? .unknown)
    }

    private var workspaces: [WorkspaceRecord] { workspaceStore?.workspaces ?? [] }

    public var body: some View {
        NavigationStack {
            List {
                if candidates.isEmpty {
                    ContentUnavailableView(
                        "No agents available",
                        systemImage: "person.crop.circle.badge.questionmark",
                        description: Text("All connected agents are already in this session, or no agents are reachable.")
                    )
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(candidates) { agent in
                        Button {
                            handleTap(agent)
                        } label: {
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(isOnline(agent) ? .green : .gray.opacity(0.4))
                                    .frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(agent.displayName).font(.body)
                                    if let agentType = agent.defaultAgentType, !agentType.isEmpty {
                                        Text(AgentConfigSheet.AgentType.fromStoredValue(agentType).label)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .contentShape(Rectangle())
                        }
                        .tint(.primary)
                    }
                }
                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.amux.mist)
            .navigationDestination(item: $configuringAgent) { agent in
                AddAgentConfigView(
                    agent: agent,
                    workspaces: workspaceChoices(for: agent),
                    isLoadingWorkspaces: workspacesByAgent[agent.id] == nil,
                    models: agentPresenceStore?.catalogModels(forAgent: agent.id) ?? [],
                    initialWorkspaceID: defaultWorkspace(for: agent)?.id,
                    initialPermission: permissionMode
                ) { workspace, modelID, permission in
                    onConfirm(AddAgentSelection(
                        actorID: agent.id,
                        workspaceID: workspace.id,
                        workspacePath: workspace.path,
                        agentType: agentType(for: agent),
                        modelID: modelID,
                        permissionMode: permission
                    ))
                    dismiss()
                }
                .task { await loadWorkspaces(for: agent.id) }
            }
            .navigationTitle("Add Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.title3)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .task {
            guard workspaceStore == nil, !teamID.isEmpty else { return }
            if let repository = workspacesRepository {
                workspaceStore = WorkspaceStore(teamID: teamID, repository: repository)
                await workspaceStore?.reload(agentID: nil)
            }
        }
    }

    private func handleTap(_ agent: ConnectedAgent) {
        errorMessage = nil
        configuringAgent = agent
    }

    private func cachedActor(for agent: ConnectedAgent) -> CachedActor? {
        cachedActors.first(where: { $0.actorId == agent.id })
    }

    /// The agent's own rows (and unbound ones), falling back to its rows in
    /// the team-wide page until the per-agent fetch lands. Default first.
    private func workspaceChoices(for agent: ConnectedAgent) -> [WorkspaceRecord] {
        let rows = workspacesByAgent[agent.id] ?? workspaces.filter { $0.agentID == agent.id }
        guard let preferred = defaultWorkspace(for: agent),
              let index = rows.firstIndex(where: { $0.id == preferred.id }) else { return rows }
        var ordered = rows
        ordered.remove(at: index)
        return [preferred] + ordered
    }

    private func defaultWorkspace(for agent: ConnectedAgent) -> WorkspaceRecord? {
        SessionCreationInput.defaultWorkspace(
            agentID: agent.id,
            defaultWorkspaceID: cachedActor(for: agent)?.defaultWorkspaceId,
            workspaces: (workspacesByAgent[agent.id] ?? []) + workspaces
        )
    }

    private func agentType(for agent: ConnectedAgent) -> AgentConfigSheet.AgentType {
        let cached = cachedActor(for: agent)
        let agentTypes = cached?.agentTypes.isEmpty == false ? (cached?.agentTypes ?? []) : agent.agentTypes
        let kindString = cached?.defaultAgentType ?? agent.defaultAgentType ?? agentTypes.first
        let allowedTypes = AgentConfigSheet.AgentType.supported(from: agentTypes)
        let defaultType = AgentConfigSheet.AgentType.fromStoredValue(kindString)
        return allowedTypes.isEmpty || allowedTypes.contains(defaultType) ? defaultType : (allowedTypes.first ?? .pi)
    }

    private func loadWorkspaces(for agentID: String) async {
        guard workspacesByAgent[agentID] == nil else { return }
        guard let workspacesRepository, !teamID.isEmpty else {
            workspacesByAgent[agentID] = workspaces.filter { $0.agentID == agentID }
            return
        }
        let rows = (try? await workspacesRepository.listWorkspaces(teamID: teamID, agentID: agentID))
            ?? workspaces.filter { $0.agentID == agentID }
        workspacesByAgent[agentID] = rows.filter { $0.agentID == nil || $0.agentID == agentID }
    }
}

// MARK: - AddAgentSelection

public struct AddAgentSelection: Sendable, Equatable {
    public let actorID: String
    public let workspaceID: String
    public let workspacePath: String
    public let agentType: AgentConfigSheet.AgentType
    /// Nil = the agent's own default model.
    public let modelID: String?
    public let permissionMode: SessionPermissionMode
}

// MARK: - AddAgentConfigView

/// Second step of Add Agent: where the agent works, which model it runs and
/// whether it asks before using tools. Workspaces are listed by full path —
/// two checkouts that end in the same folder name are otherwise the same row.
struct AddAgentConfigView: View {
    let agent: ConnectedAgent
    let workspaces: [WorkspaceRecord]
    let isLoadingWorkspaces: Bool
    let models: [AvailableModel]
    let initialWorkspaceID: String?
    let initialPermission: SessionPermissionMode
    let onAdd: (WorkspaceRecord, String?, SessionPermissionMode) -> Void

    @State private var selectedWorkspaceID: String?
    @State private var selectedModelID: String?
    @State private var permission: SessionPermissionMode?

    /// Starts on the session's mode, so inviting does not quietly change it.
    private var selectedPermission: SessionPermissionMode { permission ?? initialPermission }

    private var selectedWorkspace: WorkspaceRecord? {
        let id = selectedWorkspaceID ?? initialWorkspaceID
        return workspaces.first(where: { $0.id == id }) ?? workspaces.first
    }

    var body: some View {
        List {
            Section("Workspace") {
                if workspaces.isEmpty {
                    if isLoadingWorkspaces {
                        ProgressView().frame(maxWidth: .infinity)
                    } else {
                        Text("No workspaces available — add one to this agent first.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } else {
                    ForEach(workspaces) { workspace in
                        checkRow(isSelected: selectedWorkspace?.id == workspace.id) {
                            selectedWorkspaceID = workspace.id
                        } label: {
                            Text(verbatim: workspace.path.isEmpty ? workspace.displayName : workspace.path)
                                .font(.callout.monospaced())
                                .foregroundStyle(Color.amux.onyx)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .accessibilityIdentifier("addAgent.workspace.\(workspace.id)")
                    }
                }
            }

            Section {
                checkRow(isSelected: selectedModelID == nil) {
                    selectedModelID = nil
                } label: {
                    Text("Agent default").foregroundStyle(Color.amux.onyx)
                }
                ForEach(models) { model in
                    checkRow(isSelected: selectedModelID == model.id) {
                        selectedModelID = model.id
                    } label: {
                        Text(verbatim: model.displayName.isEmpty ? model.id : model.displayName)
                            .foregroundStyle(Color.amux.onyx)
                    }
                }
            } header: {
                Text("Model")
            } footer: {
                if models.isEmpty {
                    Text("The agent isn't reporting models yet.")
                }
            }

            Section("Permissions") {
                ForEach(SessionPermissionMode.allCases) { mode in
                    checkRow(isSelected: selectedPermission == mode) {
                        permission = mode
                    } label: {
                        Image(systemName: mode.symbolName)
                            .foregroundStyle(.secondary)
                            .frame(width: 20)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(mode.title).foregroundStyle(Color.amux.onyx)
                            Text(mode.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("addAgent.permission.\(mode.rawValue)")
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.amux.mist)
        .navigationTitle(Text(verbatim: agent.displayName))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                ToolbarIconButton(.confirm, "Add") {
                    guard let workspace = selectedWorkspace else { return }
                    onAdd(workspace, selectedModelID, selectedPermission)
                }
                .disabled(selectedWorkspace == nil)
                .accessibilityIdentifier("addAgent.confirm")
            }
        }
    }

    private func checkRow<Label: View>(isSelected: Bool,
                                       action: @escaping () -> Void,
                                       @ViewBuilder label: () -> Label) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                label()
                Spacer(minLength: 8)
                Image(systemName: "checkmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Color.amux.cinnabar)
                    .opacity(isSelected ? 1 : 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}
