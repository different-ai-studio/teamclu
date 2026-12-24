import SwiftUI
import AMUXCore
import AMUXSharedUI

/// The agent detail's "Daemon" section.
///
/// Everyone who can open the page sees the daemon version(s) the agent has
/// reported (`GET /v1/actors/{id}` → `clientVersions`, `daemon` entries).
/// Only the agent's owner additionally gets the update controls: each step
/// mints a fresh single-use `daemon:update` grant and spends it on one
/// `DaemonUpdate` RPC (check, then install).
struct AgentDaemonSection: View {
    let agentID: String
    let store: ActorStore
    let teamcluService: TeamcluService?
    /// `ConnectedAgent.isOwner` for this agent.
    let isOwner: Bool
    let isOnline: Bool

    @State private var daemons: [ActorClientVersion] = []
    @State private var didLoadVersions = false
    @State private var versionsError: String?
    @State private var updateModel: AgentDaemonUpdateModel?
    @State private var showInstallConfirm = false

    private var newest: ActorClientVersion? { ActorClientVersion.newest(daemons) }

    var body: some View {
        Section {
            Group {
                versionRows
                if isOwner {
                    updateRows
                }
            }
            .listRowBackground(Color.amux.paper)
        } header: {
            Text("Daemon")
        }
        .task(id: agentID) {
            await loadVersions()
            if isOwner, updateModel == nil {
                updateModel = makeUpdateModel()
            }
        }
    }

    // MARK: - Versions (everyone)

    @ViewBuilder
    private var versionRows: some View {
        if !didLoadVersions {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Loading version…")
                    .font(.footnote)
                    .foregroundStyle(Color.amux.slate)
            }
        } else if let versionsError {
            Text(versionsError)
                .font(.footnote)
                .foregroundStyle(Color.amux.cinnabarDeep)
        } else if let newest {
            LabeledContent("Version") {
                Text(versionLabel(newest.version))
                    .font(.system(.body, design: .monospaced))
                    .foregroundStyle(Color.amux.basalt)
            }
            if daemons.count > 1 {
                ForEach(daemons, id: \.self) { entry in
                    HStack {
                        Text(versionLabel(entry.version))
                            .font(.system(.footnote, design: .monospaced))
                            .foregroundStyle(Color.amux.basalt)
                        Spacer()
                        if let at = entry.lastReportedAt {
                            Text(at.daemonRelative)
                                .font(.footnote)
                                .foregroundStyle(Color.amux.slate)
                        }
                    }
                }
            }
        } else {
            Text("No version reported yet.")
                .font(.footnote)
                .foregroundStyle(Color.amux.slate)
        }
    }

    private func loadVersions() async {
        do {
            let all = try await store.clientVersions(actorID: agentID)
            daemons = ActorClientVersion.daemons(all)
            versionsError = nil
        } catch {
            versionsError = error.localizedDescription
        }
        didLoadVersions = true
    }

    // MARK: - Update (owner only)

    @ViewBuilder
    private var updateRows: some View {
        if let model = updateModel {
            if case .updateAvailable(_, let latest)? = model.status {
                Button {
                    showInstallConfirm = true
                } label: {
                    HStack {
                        Text("Update to \(versionLabel(latest))")
                            .foregroundStyle(Color.amux.cinnabar)
                        Spacer()
                        if model.isWorking { ProgressView().controlSize(.small) }
                    }
                }
                .disabled(model.isWorking || !isOnline)
                .confirmationDialog(
                    "Update the daemon to \(versionLabel(latest))?",
                    isPresented: $showInstallConfirm,
                    titleVisibility: .visible
                ) {
                    Button("Update") { Task { await model.install() } }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("The daemon restarts once it is idle.")
                }
            } else {
                Button {
                    Task { await model.check() }
                } label: {
                    HStack {
                        Text("Check for Updates")
                            .foregroundStyle(isOnline ? Color.amux.basalt : Color.amux.slate.opacity(0.5))
                        Spacer()
                        if model.isWorking { ProgressView().controlSize(.small) }
                    }
                }
                .disabled(model.isWorking || !isOnline)
            }

            if let status = model.status {
                statusRow(status)
            }

            if !isOnline {
                Text("The agent is offline. Updates can be checked once it is back online.")
                    .font(.footnote)
                    .foregroundStyle(Color.amux.slate)
            }

            if let err = model.errorMessage {
                Text(err)
                    .font(.footnote)
                    .foregroundStyle(Color.amux.cinnabarDeep)
            }
        }
    }

    @ViewBuilder
    private func statusRow(_ status: DaemonUpdateStatus) -> some View {
        switch status {
        case .upToDate(let current):
            Text("Up to date (\(versionLabel(current)))")
                .font(.footnote)
                .foregroundStyle(Color.amux.basalt)
        case .updateAvailable(let current, _):
            Text("Running \(versionLabel(current))")
                .font(.footnote)
                .foregroundStyle(Color.amux.slate)
        case .updating:
            Text("Updating — the daemon restarts automatically once it is idle.")
                .font(.footnote)
                .foregroundStyle(Color.amux.basalt)
        case .unsupported(_, let detail):
            VStack(alignment: .leading, spacing: 4) {
                Text("Updates with the desktop app or however it was installed.")
                    .font(.footnote)
                    .foregroundStyle(Color.amux.basalt)
                if !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(Color.amux.slate)
                }
            }
        case .unknown(let raw, _):
            Text("Unexpected status: \(raw)")
                .font(.footnote)
                .foregroundStyle(Color.amux.slate)
        }
    }

    private func makeUpdateModel() -> AgentDaemonUpdateModel {
        let store = store
        let service = teamcluService
        return AgentDaemonUpdateModel(
            agentID: agentID,
            mintGrant: { agentID in
                try await store.daemonUpdateGrant(agentID: agentID)
            },
            sendUpdate: { agentID, grant, install in
                guard let service else { throw DaemonUpdateRPCError.notConfigured }
                return try await service.daemonUpdateRpc(targetActorID: agentID,
                                                         grant: grant,
                                                         install: install)
            }
        )
    }

    private func versionLabel(_ version: String) -> String {
        guard !version.isEmpty else { return "—" }
        return version.hasPrefix("v") ? version : "v\(version)"
    }
}

private extension Date {
    var daemonRelative: String {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return f.localizedString(for: self, relativeTo: .now)
    }
}
