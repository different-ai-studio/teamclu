import SwiftUI
import AMUXCore
import AMUXSharedUI

// MARK: - AgentsSheet

/// Sheet presented from the composer's [@] button. Shows all agents
/// participating in the current session, lets the user toggle which agents
/// receive the next send, and surfaces per-agent model pickers, interrupt
/// controls, and the session's permission mode (ask / full access).
///
/// `AgentsSheetSubtitleFormatter` (pure, in AMUXCore) drives the section
/// header so the formatting logic stays unit-testable.
struct AgentsSheet: View {
    @Environment(\.dismiss) private var dismiss

    /// All agents in the current session.
    let agents: [MemberSheetAgent]
    /// Which agent IDs are currently selected to receive the next send.
    @Binding var selection: Set<String>
    /// Agent IDs that have an in-flight streaming reply.
    let streamingAgentIDs: Set<String>
    /// Resolves the live `AgentAttachment` for a given agent.
    /// Kept as a closure so the sheet itself doesn't hold a SwiftData query.
    let attachmentForAgent: (MemberSheetAgent) -> AgentAttachment?
    /// Called when the user picks a different model for an agent.
    let onApplyModel: (MemberSheetAgent, String) -> Void
    /// Called when the user confirms they want to interrupt an agent's reply.
    let onInterrupt: (MemberSheetAgent) -> Void
    /// The session's permission mode, shown in the Permissions section.
    let permissionMode: SessionPermissionMode
    /// Called when the user picks a different permission mode.
    let onSetPermissionMode: (SessionPermissionMode) -> Void

    @State private var pendingTerminate: MemberSheetAgent?

    var body: some View {
        NavigationStack {
            List {
                Section(header: header) {
                    if agents.isEmpty {
                        emptyState
                    } else {
                        ForEach(agents) { agent in
                            agentRow(for: agent)
                        }
                    }
                }
                if !agents.isEmpty {
                    permissionSection
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.amux.mist)
            .navigationTitle("Agents")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    ToolbarIconButton(.confirm, "Done") { dismiss() }
                }
            }
            .alert(
                "Stop agent?",
                isPresented: Binding(
                    get: { pendingTerminate != nil },
                    set: { if !$0 { pendingTerminate = nil } }
                ),
                presenting: pendingTerminate
            ) { agent in
                Button("Cancel", role: .cancel) {}
                Button("Stop", role: .destructive) {
                    onInterrupt(agent)
                }
            } message: { agent in
                Text("\"\(agent.displayName)\" is currently responding. Stopping will interrupt the reply mid-stream.")
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    // MARK: - Subviews

    private var header: some View {
        Text(AgentsSheetSubtitleFormatter.string(
            selected: selection.count,
            total: agents.count
        ))
        .font(.footnote)
        .foregroundStyle(.secondary)
    }

    /// Session-level, like the desktop composer's dropdown: one choice for
    /// every agent here, applied by each agent's daemon.
    private var permissionSection: some View {
        Section {
            ForEach(SessionPermissionMode.allCases) { mode in
                Button {
                    guard mode != permissionMode else { return }
                    Haptics.selection()
                    onSetPermissionMode(mode)
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: mode.symbolName)
                            .foregroundStyle(.secondary)
                            .frame(width: 20)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(mode.title)
                                .foregroundStyle(.primary)
                            Text(mode.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if mode == permissionMode {
                            Image(systemName: "checkmark")
                                .foregroundStyle(Color.amux.cinnabar)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(mode == permissionMode ? .isSelected : [])
                .accessibilityIdentifier("agentsSheet.permission.\(mode.rawValue)")
            }
        } header: {
            Text("Permissions")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }

    private var emptyState: some View {
        Text("No agents in this session yet. Add one from session settings.")
            .font(.callout)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 24)
            .listRowBackground(Color.clear)
    }

    @ViewBuilder
    private func agentRow(for agent: MemberSheetAgent) -> some View {
        let isSelected = selection.contains(agent.id)
        let isRunning = streamingAgentIDs.contains(agent.id)
        let runtime = attachmentForAgent(agent)

        HStack(spacing: 12) {
            // Selection indicator
            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(isSelected ? Color.amux.cinnabar : .secondary)
                .accessibilityHidden(true)

            // Agent name
            Text(agent.displayName)
                .lineLimit(1)

            Spacer()

            // Model picker — from the live runtime's catalog, else the
            // member row's (a cold agent still has one to pick from).
            let options = modelOptions(agent: agent, runtime: runtime)
            if !options.isEmpty {
                let currentID = currentModelID(agent: agent, runtime: runtime)
                Menu {
                    ForEach(options, id: \.id) { model in
                        Button {
                            onApplyModel(agent, model.id)
                        } label: {
                            if model.id == currentID {
                                Label(model.name, systemImage: "checkmark")
                            } else {
                                Text(model.name)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 2) {
                        Text(options.first(where: { $0.id == currentID })?.name
                             ?? currentID ?? String(localized: "Model"))
                            .font(.caption)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.caption2)
                    }
                    .foregroundStyle(.secondary)
                }
                .accessibilityIdentifier("agentsSheet.model.\(agent.id)")
            }

            // Running / idle indicator + interrupt button
            if isRunning {
                HStack(spacing: 4) {
                    Circle()
                        .fill(Color.amux.sage)
                        .frame(width: 6, height: 6)
                    Text("Running")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Button {
                    pendingTerminate = agent
                } label: {
                    Image(systemName: "stop.fill")
                        .foregroundStyle(Color.amux.cinnabarDeep)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop \(agent.displayName)")
                .accessibilityHint("Stops this agent's current reply")
            } else {
                Text("idle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .onTapGesture {
            toggleSelection(agent)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel(agent: agent, isSelected: isSelected, isRunning: isRunning))
    }

    // MARK: - Helpers

    private func modelOptions(agent: MemberSheetAgent, runtime: AgentAttachment?) -> [(id: String, name: String)] {
        if let runtime, !runtime.availableModels.isEmpty {
            return runtime.availableModels.map { ($0.id, $0.displayName) }
        }
        return agent.availableModels.map { ($0, $0) }
    }

    private func currentModelID(agent: MemberSheetAgent, runtime: AgentAttachment?) -> String? {
        for candidate in [runtime?.currentModel, agent.currentModel] {
            if let id = candidate, !id.isEmpty { return id }
        }
        return nil
    }

    private func toggleSelection(_ agent: MemberSheetAgent) {
        Haptics.selection()
        if selection.contains(agent.id) {
            selection.remove(agent.id)
        } else {
            selection.insert(agent.id)
        }
    }

    private func accessibilityLabel(agent: MemberSheetAgent, isSelected: Bool, isRunning: Bool) -> String {
        var parts = [agent.displayName]
        parts.append(isSelected ? String(localized: "selected") : String(localized: "unselected"))
        parts.append(isRunning ? String(localized: "running") : String(localized: "idle"))
        return parts.joined(separator: ", ")
    }
}

/// Shared with `AddAgentConfigView`.
extension SessionPermissionMode {
    var title: LocalizedStringKey {
        switch self {
        case .ask: return "Ask"
        case .fullAccess: return "Full access"
        }
    }

    var detail: LocalizedStringKey {
        switch self {
        case .ask: return "Approve each tool request"
        case .fullAccess: return "Agents run tools without asking"
        }
    }

    var symbolName: String {
        switch self {
        case .ask: return "hand.raised"
        case .fullAccess: return "checkmark.shield"
        }
    }
}
