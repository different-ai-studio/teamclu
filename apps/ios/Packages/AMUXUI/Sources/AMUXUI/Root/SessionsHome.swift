import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI
import os

private let sessionsHomeLogger = Logger(subsystem: "com.teamclu.mobile", category: "SessionsHome")

/// The app's one root screen: the session list, with the actors list behind
/// the top-right button, the navigation drawer (`NavDrawer`: contacts,
/// skills, documents, apps, and under 更多 ideas, shortcuts, MCP and the key
/// vault — plus settings) behind the top-left button, and a new session one
/// tap away at the bottom.
///
/// Its NavigationStack is the only one in the app. Every page pushes onto
/// `navigationPath` as a string — `"session:<id>"`, `"ideas"`, `"idea:<id>"`,
/// `"members"`, `"actor:<id>"`, `"skills"`, `"documents"`, `"shortcuts"`,
/// `"team-mcp"`, `"team-env"` — and `destination(for:)` below resolves every
/// one of them, so a session opened from an idea, or a push notification,
/// lands on the same stack.
///
/// At regular width (iPhone Duo's inner display, iPad, a large iPhone in
/// landscape) the list moves into a sidebar and the stack becomes the detail
/// column of a `NavigationSplitView`. `navigationPath` stays the one source
/// of truth in both layouts, so folding or unfolding keeps what was open.
public struct SessionsHome: View {
    let mqtt: MQTTService
    let hub: MQTTMessageHub
    let pairing: PairingManager
    let teamcluService: TeamcluService?
    let activeTeam: TeamSummary?
    let currentActorID: String?
    @Bindable var viewModel: SessionListViewModel
    let refreshSessionsFromBackend: () async -> Void
    let connectedAgentsStore: ConnectedAgentsStore?
    let actorStore: ActorStore?
    /// Broker-backed agent presence for the dots drawn further down.
    let agentPresenceStore: AgentPresenceStore?
    let shortcutsStore: ShortcutsStore?
    /// nil when the deployment has the apps feature off, or no Cloud API
    /// config was available to build a repository from.
    let teamAppsStore: TeamAppsStore?
    /// Owned by RootView so the ideas list and an idea's detail, two
    /// separate pushes, read the same store.
    let ideaStore: IdeaStore?
    let messagesRepository: (any MessagesRepository)?
    let workspacesRepository: (any WorkspaceRepository)?
    let sessionsRepository: (any SessionRepository)?
    /// The unread-domain repository (list/flags/mark-viewed/mark-unread);
    /// distinct from `sessionsRepository` above, which is the
    /// create/participants `SessionRepository`.
    let sessionsListRepository: (any SessionsRepository)?
    let teamRepository: (any TeamRepository)?
    let actorRepository: (any ActorRepository)?
    let agentAccessRepository: (any AgentAccessRepository)?
    let teamResourceRepository: (any TeamResourceRepository)?
    let teamDocumentRepository: (any TeamDocumentRepository)?
    var onReconnect: (() -> Void)?
    var onSignOut: (() -> Void)?
    /// The bottom bar's mic. RootView runs the capture over this screen.
    let onStartVoice: () -> Void
    let preferencesAPI: (any PushPreferencesAPI)?
    let notificationPrefsStore: NotificationPrefsStore?
    /// Drives the session rows' leading dots. Owned by RootView so it
    /// outlives this screen's view identity.
    let liveActivityStore: SessionLiveActivityStore?

    @Environment(\.modelContext) private var modelContext
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var showDrawer = false
    @State private var showSettings = false
    @State private var showApps = false
    @State private var showNewSession = false
    /// Files picked from the home bar's `+` sheet, handed to the next
    /// new-session sheet and cleared once it closes.
    @State private var newSessionAttachments: [URL] = []
    @State private var showInvite = false
    @State private var showNewApp = false
    @State private var showDefaultAgentPicker = false
    /// Set by RootView (the zero-agent reminder) to land on the actors list
    /// with its invite sheet open.
    @Binding var showMembersInvite: Bool
    @Binding var navigationPath: [String]

    @State private var isEditing = false
    @State private var selectedIDs: Set<String> = []
    /// The viewer's effective default agent, resolved against the agents
    /// they can reach. Names the bottom bar's placeholder and is the agent
    /// the new-session sheet starts with.
    @State private var defaultAgentID: String?

    @Namespace private var sheetTransition

    public init(mqtt: MQTTService,
                hub: MQTTMessageHub,
                pairing: PairingManager,
                teamcluService: TeamcluService?,
                activeTeam: TeamSummary?,
                currentActorID: String?,
                viewModel: SessionListViewModel,
                refreshSessionsFromBackend: @escaping () async -> Void,
                navigationPath: Binding<[String]>,
                showMembersInvite: Binding<Bool>,
                connectedAgentsStore: ConnectedAgentsStore? = nil,
                actorStore: ActorStore? = nil,
                agentPresenceStore: AgentPresenceStore? = nil,
                shortcutsStore: ShortcutsStore? = nil,
                teamAppsStore: TeamAppsStore? = nil,
                ideaStore: IdeaStore? = nil,
                messagesRepository: (any MessagesRepository)? = nil,
                workspacesRepository: (any WorkspaceRepository)? = nil,
                sessionsRepository: (any SessionRepository)? = nil,
                sessionsListRepository: (any SessionsRepository)? = nil,
                teamRepository: (any TeamRepository)? = nil,
                actorRepository: (any ActorRepository)? = nil,
                agentAccessRepository: (any AgentAccessRepository)? = nil,
                teamResourceRepository: (any TeamResourceRepository)? = nil,
                teamDocumentRepository: (any TeamDocumentRepository)? = nil,
                onReconnect: (() -> Void)? = nil,
                onSignOut: (() -> Void)? = nil,
                onStartVoice: @escaping () -> Void = {},
                preferencesAPI: (any PushPreferencesAPI)? = nil,
                notificationPrefsStore: NotificationPrefsStore? = nil,
                liveActivityStore: SessionLiveActivityStore? = nil) {
        self.mqtt = mqtt
        self.hub = hub
        self.pairing = pairing
        self.teamcluService = teamcluService
        self.activeTeam = activeTeam
        self.currentActorID = currentActorID
        self.viewModel = viewModel
        self.refreshSessionsFromBackend = refreshSessionsFromBackend
        self._navigationPath = navigationPath
        self._showMembersInvite = showMembersInvite
        self.connectedAgentsStore = connectedAgentsStore
        self.actorStore = actorStore
        self.agentPresenceStore = agentPresenceStore
        self.shortcutsStore = shortcutsStore
        self.teamAppsStore = teamAppsStore
        self.ideaStore = ideaStore
        self.messagesRepository = messagesRepository
        self.workspacesRepository = workspacesRepository
        self.sessionsRepository = sessionsRepository
        self.sessionsListRepository = sessionsListRepository
        self.teamRepository = teamRepository
        self.actorRepository = actorRepository
        self.agentAccessRepository = agentAccessRepository
        self.teamResourceRepository = teamResourceRepository
        self.teamDocumentRepository = teamDocumentRepository
        self.onReconnect = onReconnect
        self.onSignOut = onSignOut
        self.onStartVoice = onStartVoice
        self.preferencesAPI = preferencesAPI
        self.notificationPrefsStore = notificationPrefsStore
        self.liveActivityStore = liveActivityStore
    }

    public var body: some View {
        ZStack(alignment: .leading) {
            if usesSplitLayout {
                NavigationSplitView {
                    sessionList(path: sidebarPath, selectedSessionID: selectedSessionID)
                        .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 440)
                } detail: {
                    NavigationStack(path: detailPath) {
                        detailRoot
                            .navigationDestination(for: String.self) { id in
                                destination(for: id)
                            }
                    }
                }
            } else {
                NavigationStack(path: $navigationPath) {
                    sessionList(path: $navigationPath, selectedSessionID: nil)
                        .navigationDestination(for: String.self) { id in
                            destination(for: id)
                        }
                }
            }

            NavDrawer(isPresented: $showDrawer,
                      currentActorID: currentActorID,
                      activeTeam: activeTeam,
                      activeDestination: activeDrawerDestination,
                      hiddenDestinations: hiddenDrawerDestinations,
                      appsStore: teamAppsStore,
                      onOpenSettings: { showSettings = true },
                      onNavigate: navigate(to:),
                      allowsEdgeOpen: isListVisible && !isEditing)
        }
        // Actor and app pages present their own "new session" sheet from
        // this, so it stacks on whatever they sit in (the apps sheet).
        .environment(\.newSessionSheet, NewSessionSheetFactory { intent in
            AnyView(newSessionSheet(intent))
        })
        // The `+` sheet's shortcuts, on the home bar and in every session.
        .environment(\.composerQuickActions, quickActions)
        .onChange(of: navigationPath) { old, new in
            // M1 starts at the push itself — list tap, push notification
            // and new session all land here — so it includes building the
            // destination, not just what the view model does. The split
            // layout's sidebar replaces the path rather than growing it.
            guard new.count >= old.count, let pushed = new.last, pushed != old.last,
                  pushed.hasPrefix("session:") else { return }
            ChatMetrics.shared.begin(.openSession, key: String(pushed.dropFirst("session:".count)), restart: true)
        }
        .onChange(of: showMembersInvite) { _, show in
            // The actors list opens its own invite sheet off this binding.
            guard show, navigationPath.last != "members" else { return }
            navigationPath = ["members"]
        }
        // The navbar stays put while the drawer is open: the drawer runs up
        // under the status bar and covers it. Hiding it instead re-laid the
        // large-title list out during the slide, which read as a stutter.
        .overlay(alignment: .top) {
            if navigationPath.isEmpty {
                ConnectionBannerOverlay(mqtt: mqtt, onReconnect: onReconnect)
            }
        }
    }

    /// Two columns once the window is wide enough to hold them. The outer
    /// display of iPhone Duo, and every other iPhone in portrait, is compact.
    private var usesSplitLayout: Bool { horizontalSizeClass == .regular }

    /// The sidebar list never leaves the screen in the split layout.
    private var isListVisible: Bool { usesSplitLayout || navigationPath.isEmpty }

    /// The sidebar's view of `navigationPath`. Everything the list opens
    /// (a row, an app's session, the actors list) appends; in the split
    /// layout that replaces the detail column instead of stacking a second
    /// session on top of the first.
    private var sidebarPath: Binding<[String]> {
        Binding(
            get: { navigationPath },
            set: { newValue in
                if newValue.count > navigationPath.count, let opened = newValue.last {
                    navigationPath = [opened]
                } else {
                    navigationPath = newValue
                }
            }
        )
    }

    /// The detail column's root is `navigationPath`'s first element, so a
    /// session opened from the list has no back button to an empty column;
    /// the stack holds only what was pushed on top of it.
    private var detailPath: Binding<[String]> {
        Binding(
            get: { Array(navigationPath.dropFirst()) },
            set: { newValue in
                navigationPath = Array(navigationPath.prefix(1)) + newValue
            }
        )
    }

    @ViewBuilder
    private var detailRoot: some View {
        if let root = navigationPath.first {
            destination(for: root)
                .id(root)
        } else {
            detailPlaceholder
        }
    }

    /// The session shown at the root of the detail column, highlighted in
    /// the sidebar.
    private var selectedSessionID: String? {
        guard let first = navigationPath.first, first.hasPrefix("session:") else { return nil }
        return String(first.dropFirst("session:".count))
    }

    private var detailPlaceholder: some View {
        ContentUnavailableView("No Session Selected",
                               systemImage: "bubble.left.and.bubble.right",
                               description: Text("Pick a session from the list, or start a new one."))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.amux.mist)
    }

    /// The drawer only opens on the root page, so this is almost always
    /// `.sessions`; it follows the stack anyway for a deep-linked open.
    private var activeDrawerDestination: NavDrawerDestination {
        guard let first = navigationPath.first else { return .sessions }
        return NavDrawerDestination.allCases.first { $0.route == first } ?? .sessions
    }

    /// Destinations with nothing behind them on this team or deployment.
    private var hiddenDrawerDestinations: Set<NavDrawerDestination> {
        var hidden: Set<NavDrawerDestination> = []
        if shortcutsStore == nil { hidden.insert(.shortcuts) }
        if teamResourceRepository == nil { hidden.formUnion([.skills, .mcp, .env]) }
        if teamDocumentRepository == nil { hidden.insert(.documents) }
        if teamAppsStore == nil { hidden.insert(.apps) }
        return hidden
    }

    /// Called by the drawer on the tick after it starts closing. A drawer
    /// destination replaces the stack, like picking a section in the
    /// desktop's sidebar, rather than piling onto it.
    private func navigate(to destination: NavDrawerDestination) {
        switch destination {
        case .sessions:
            navigationPath = []
        case .apps:
            showApps = true
        default:
            guard let route = destination.route else { return }
            navigationPath = [route]
        }
    }

    private var quickActions: ComposerQuickActions {
        var actions = ComposerQuickActions()
        if teamAppsStore != nil {
            actions.addApp = { showNewApp = true }
        }
        if actorStore != nil {
            actions.inviteMember = { showInvite = true }
        }
        return actions
    }

    private func sessionList(path: Binding<[String]>, selectedSessionID: String?) -> some View {
        SessionListContent(
            viewModel: viewModel,
            refreshSessionsFromBackend: refreshSessionsFromBackend,
            navigationPath: path,
            isEditing: $isEditing,
            selectedIDs: $selectedIDs,
            teamcluService: teamcluService,
            actorId: "ios-\(pairing.authToken.prefix(6))",
            currentActorID: currentActorID,
            noAccessibleAgent: connectedAgentsStore?.agents.isEmpty == true,
            onInviteFirstAgent: actorStore == nil ? nil : { showInvite = true },
            notificationPrefsStore: notificationPrefsStore,
            sessionsListRepository: sessionsListRepository,
            liveActivityStore: liveActivityStore,
            teamAppsStore: teamAppsStore,
            selectedSessionID: selectedSessionID
        )
        .navigationTitle("Sessions")
        .navigationBarTitleDisplayMode(.large)
        // Nothing on this page types: the bottom composer is a button that
        // opens NewSessionSheet. Without this the bar rides the keyboard's
        // safe area, and popping back from a session with its keyboard up
        // could leave that area stale — the bar parked mid-screen at the
        // keyboard's height. Only the list root; pushed pages keep theirs.
        .ignoresSafeArea(.keyboard, edges: .bottom)
        .onChange(of: viewModel.sessions.isEmpty, initial: true) { _, isEmpty in
            // M4 ends when the list first shows rows. No-op once
            // ended, and on every later launch-less change.
            guard !isEmpty else { return }
            ChatMetrics.shared.set(.coldStart, "sessions", Double(viewModel.sessions.count))
            ChatMetrics.shared.end(.coldStart)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            // Stays in the layout while the drawer is open, faded
            // out under its scrim. Removing it changed the list's bottom
            // inset: the list re-laid out mid-slide and jumped back to the
            // top when the panel closed. Opacity keeps the layout as it is.
            if !isEditing {
                HomeComposerBar(
                    agentName: defaultAgentName,
                    agent: defaultAgentID.flatMap { id in
                        defaultAgentName.map { ComposerAgentButton.Agent(id: id, displayName: $0) }
                    },
                    transitionNamespace: sheetTransition,
                    onCompose: { showNewSession = true },
                    onVoice: onStartVoice,
                    onPickAttachments: { urls in
                        newSessionAttachments = urls
                        // After the `+` sheet is gone, so the two sheets
                        // don't race.
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                            showNewSession = true
                        }
                    },
                    onAgentTap: connectedAgentsStore == nil ? nil : { showDefaultAgentPicker = true }
                )
                .opacity(showDrawer ? 0 : 1)
                .allowsHitTesting(!showDrawer)
                .animation(AMUXAnimation.drawer, value: showDrawer)
            }
        }
        .toolbar {
            // The navigation drawer — and through it settings.
            ToolbarItem(placement: .navigationBarLeading) {
                Button { showDrawer = true } label: {
                    Image(systemName: "line.3.horizontal").font(.title3).foregroundStyle(.primary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Menu")
                // Kept from when this opened the shortcuts drawer; UI tests
                // reach settings through it.
                .accessibilityIdentifier("sessions.shortcutsButton")
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { path.wrappedValue.append("members") } label: {
                    Image(systemName: "person.2")
                        .font(.title3)
                        .foregroundStyle(.primary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Actors")
                .accessibilityIdentifier("sessions.membersButton")
                .disabled(actorStore == nil)
            }
        }
        .sheet(isPresented: $showSettings) {
            SettingsView(connectedAgentsStore: connectedAgentsStore,
                         agentPresenceStore: agentPresenceStore,
                         activeTeam: activeTeam,
                         onSignOut: onSignOut,
                         notificationPrefsStore: notificationPrefsStore,
                         teamRepository: teamRepository,
                         actorRepository: actorRepository)
        }
        .sheet(isPresented: $showApps) {
            if let teamAppsStore {
                TeamAppsView(store: teamAppsStore) { sessionID in
                    // Close the sheet first, then push: presenting and
                    // pushing in the same transaction leaves the stack
                    // animating behind a sheet that is still up.
                    showApps = false
                    DispatchQueue.main.async {
                        path.wrappedValue.append("session:\(sessionID)")
                    }
                }
            }
        }
        .sheet(isPresented: $showNewSession, onDismiss: { newSessionAttachments = [] }) {
            newSessionSheet(NewSessionIntent(attachments: newSessionAttachments))
                .modifier(ZoomTransitionModifier(sourceID: "newSession", namespace: sheetTransition))
        }
        .sheet(isPresented: $showNewApp) {
            if let teamAppsStore {
                NewTeamAppSheet(store: teamAppsStore)
            }
        }
        .sheet(isPresented: $showDefaultAgentPicker) {
            DefaultAgentPickerSheet(
                agents: connectedAgentsStore?.agents ?? [],
                selectedID: defaultAgentID,
                onSelect: { id in setDefaultAgent(id) }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showInvite) {
            if let actorStore {
                MemberInviteSheet(store: actorStore, canManage: canManageTeam)
            }
        }
        .task {
            viewModel.start(
                mqtt: mqtt,
                hub: hub,
                teamID: activeTeam?.id ?? "",
                connectedAgentsStore: connectedAgentsStore,
                modelContext: modelContext,
                teamcluService: teamcluService,
                agentPresenceStore: agentPresenceStore
            )
        }
        // Re-resolved whenever the list is back on top: the default may
        // have just been changed by a voice take's agent pick or in an
        // actor's settings.
        .task(id: DefaultAgentKey(agentIDs: connectedAgentsStore?.agents.map(\.id) ?? [],
                                  isOnTop: isListVisible && !showNewSession)) {
            guard isListVisible, !showNewSession else { return }
            await resolveDefaultAgent()
        }
        .onChange(of: teamcluService?.sessions.count) {
            viewModel.reloadSessions(modelContext: modelContext)
        }
    }

    /// Resolves every path element any screen on the stack pushes.
    @ViewBuilder
    private func destination(for id: String) -> some View {
        if id == "ideas" {
            IdeasScreen(activeTeam: activeTeam,
                        ideaStore: ideaStore,
                        currentActorID: currentActorID,
                        navigationPath: $navigationPath)
        } else if id.hasPrefix("idea:") {
            if let ideaStore {
                IdeaDetailView(
                    ideaID: String(id.dropFirst("idea:".count)),
                    ideaStore: ideaStore,
                    sessionViewModel: viewModel,
                    teamcluService: teamcluService,
                    mqtt: mqtt,
                    hub: hub,
                    peerId: "ios-\(pairing.authToken.prefix(6))",
                    sessionsRepository: sessionsRepository,
                    connectedAgentsStore: connectedAgentsStore,
                    actorStore: actorStore,
                    agentPresenceStore: agentPresenceStore,
                    currentActorID: currentActorID,
                    workspacesRepository: workspacesRepository,
                    navigationPath: $navigationPath
                )
            } else {
                Text("Idea store unavailable")
            }
        } else if id == "members" {
            if let actorStore {
                MembersScreen(pairing: pairing,
                              mqtt: mqtt,
                              sessionViewModel: viewModel,
                              teamcluService: teamcluService,
                              activeTeam: activeTeam,
                              currentActorID: currentActorID,
                              store: actorStore,
                              connectedAgentsStore: connectedAgentsStore,
                              agentPresenceStore: agentPresenceStore,
                              externalInviteTrigger: $showMembersInvite)
            } else {
                ContentUnavailableView("No Team Selected",
                                       systemImage: "person.2",
                                       description: Text("Create or join a team to see actors."))
            }
        } else if id == "skills" {
            TeamResourceCatalogView(kind: .skills,
                                    teamID: activeTeam?.id,
                                    actorID: currentActorID,
                                    repository: teamResourceRepository)
        } else if id == "team-mcp" {
            TeamResourceCatalogView(kind: .mcp,
                                    teamID: activeTeam?.id,
                                    actorID: currentActorID,
                                    repository: teamResourceRepository)
        } else if id == "team-env" {
            TeamResourceCatalogView(kind: .env,
                                    teamID: activeTeam?.id,
                                    actorID: currentActorID,
                                    repository: teamResourceRepository)
        } else if id == "documents" {
            TeamDocumentsScreen(teamID: activeTeam?.id,
                                repository: teamDocumentRepository)
        } else if id == "shortcuts" {
            if let shortcutsStore {
                ShortcutsScreen(store: shortcutsStore)
            } else {
                ContentUnavailableView("No Team Selected",
                                       systemImage: "star",
                                       description: Text("Create or join a team to see shortcuts."))
            }
        } else if id.hasPrefix("actor:") {
            ActorDestinationView(
                actorID: String(id.dropFirst("actor:".count)),
                pairing: pairing,
                mqtt: mqtt,
                sessionViewModel: viewModel,
                store: actorStore,
                teamcluService: teamcluService,
                connectedAgentsStore: connectedAgentsStore,
                workspacesRepository: workspacesRepository,
                agentAccessRepository: agentAccessRepository,
                teamResourceRepository: teamResourceRepository,
                currentActorID: currentActorID,
                agentPresenceStore: agentPresenceStore
            )
        } else {
            // Every session push goes through "session:<sid>"; the bare-id
            // fallback was the legacy entry from when the session list
            // emitted runtime ids.
            let sessionId = id.hasPrefix("session:")
                ? String(id.dropFirst("session:".count))
                : id
            SessionDestinationView(
                sessionId: sessionId,
                mqtt: mqtt,
                hub: hub,
                pairing: pairing,
                teamcluService: teamcluService,
                currentActorID: currentActorID,
                refreshSessionsFromBackend: refreshSessionsFromBackend,
                navigationPath: $navigationPath,
                connectedAgentsStore: connectedAgentsStore,
                messagesRepository: messagesRepository,
                workspacesRepository: workspacesRepository,
                sessionsRepository: sessionsRepository,
                preferencesAPI: preferencesAPI,
                notificationPrefsStore: notificationPrefsStore,
                actorStore: actorStore,
                agentPresenceStore: agentPresenceStore
            )
        }
    }

    /// The new-session sheet, wired to this screen's stores. Creating a
    /// session closes the apps sheet if it was opened from there, then lands
    /// on the new session.
    private func newSessionSheet(_ intent: NewSessionIntent) -> some View {
        NewSessionSheet(mqtt: mqtt,
                        peerId: "ios-\(pairing.authToken.prefix(6))",
                        teamcluService: teamcluService,
                        teamID: activeTeam?.id ?? "",
                        currentActorID: currentActorID,
                        isAgentAvailable: pairing.isPaired,
                        connectedAgentsStore: connectedAgentsStore,
                        actorStore: actorStore,
                        agentPresenceStore: agentPresenceStore,
                        workspacesRepository: workspacesRepository,
                        sessionsRepository: sessionsRepository,
                        teamAppsStore: teamAppsStore,
                        viewModel: viewModel,
                        preselectedCollaborators: intent.collaborators,
                        preselectedAppID: intent.appID,
                        preselectedAttachments: intent.attachments,
                        defaultAgentID: defaultAgentID,
                        ideaStore: ideaStore) { sessionKey in
            if showApps {
                // Close the sheet first, then push: presenting and pushing
                // in the same transaction leaves the stack animating behind
                // a sheet that is still up.
                showApps = false
                DispatchQueue.main.async { navigationPath = [sessionKey] }
            } else {
                navigationPath = [sessionKey]
            }
            // Pull the freshly-created rows (sessions + workspaces) into the
            // local cache so the row's agent type / workspace populate
            // without waiting for the user to pull-to-refresh.
            Task { await refreshSessionsFromBackend() }
        }
    }

    private var defaultAgentName: String? {
        guard let defaultAgentID else { return nil }
        return connectedAgentsStore?.agents.first { $0.id == defaultAgentID }?.displayName
    }

    /// Makes `id` the viewer's personal default; the bar shows it at once and
    /// goes back to the server's answer if the write fails.
    private func setDefaultAgent(_ id: String) {
        guard let actorStore, id != defaultAgentID else { return }
        let previous = defaultAgentID
        defaultAgentID = id
        Task { @MainActor in
            let result = await actorStore.setMemberDefaultAgent(agentID: id)
            if !result.ok {
                sessionsHomeLogger.error("set member default agent failed")
                defaultAgentID = previous
            }
        }
    }

    /// A default pointing at an agent the viewer can no longer reach counts
    /// as none — the same rule the voice path applies.
    @MainActor
    private func resolveDefaultAgent() async {
        guard let actorStore, let agents = connectedAgentsStore?.agents, !agents.isEmpty else {
            defaultAgentID = nil
            return
        }
        let id = await actorStore.getEffectiveDefaultAgent()
        guard !Task.isCancelled else { return }
        defaultAgentID = agents.contains { $0.id == id } ? id : nil
    }

    private struct DefaultAgentKey: Equatable {
        let agentIDs: [String]
        let isOnTop: Bool
    }

    private var canManageTeam: Bool {
        guard let id = currentActorID else { return false }
        guard let actor = actorStore?.actors.first(where: { $0.id == id }) else { return false }
        return actor.isOwner || actor.isAdmin
    }

}

/// `"actor:<id>"` on the root stack. Looks the actor up in the local cache the
/// actors list was drawn from.
private struct ActorDestinationView: View {
    let actorID: String
    let pairing: PairingManager
    let mqtt: MQTTService
    let sessionViewModel: SessionListViewModel
    let store: ActorStore?
    let teamcluService: TeamcluService?
    let connectedAgentsStore: ConnectedAgentsStore?
    let workspacesRepository: (any WorkspaceRepository)?
    let agentAccessRepository: (any AgentAccessRepository)?
    let teamResourceRepository: (any TeamResourceRepository)?
    let currentActorID: String?
    let agentPresenceStore: AgentPresenceStore?

    @Query(sort: \CachedActor.displayName) private var actors: [CachedActor]

    var body: some View {
        if let store, let actor = actors.first(where: { $0.actorId == actorID }) {
            ActorDetailView(
                actor: actor,
                pairing: pairing,
                mqtt: mqtt,
                sessionViewModel: sessionViewModel,
                store: store,
                teamcluService: teamcluService,
                connectedAgentsStore: connectedAgentsStore,
                workspacesRepository: workspacesRepository,
                agentAccessRepository: agentAccessRepository,
                teamResourceRepository: teamResourceRepository,
                currentActorID: currentActorID,
                agentPresenceStore: agentPresenceStore
            )
        } else {
            ContentUnavailableView(
                "Actor Not Found",
                systemImage: "person.crop.circle.badge.questionmark",
                description: Text("This actor may have been removed.")
            )
        }
    }
}

private struct SessionDestinationView: View {
    let sessionId: String
    let mqtt: MQTTService
    let hub: MQTTMessageHub
    let pairing: PairingManager
    let teamcluService: TeamcluService?
    let currentActorID: String?
    let refreshSessionsFromBackend: () async -> Void
    @Binding var navigationPath: [String]
    let connectedAgentsStore: ConnectedAgentsStore?
    let messagesRepository: (any MessagesRepository)?
    let workspacesRepository: (any WorkspaceRepository)?
    let sessionsRepository: (any SessionRepository)?
    let preferencesAPI: (any PushPreferencesAPI)?
    let notificationPrefsStore: NotificationPrefsStore?
    /// Reaches AddMemberSheet's picker, which refreshes presence on open.
    let actorStore: ActorStore?
    let agentPresenceStore: AgentPresenceStore?

    @Environment(\.modelContext) private var modelContext

    @State private var session: Session?
    @State private var attemptedRefresh = false

    var body: some View {
        Group {
            if let session {
                // Single detail surface — SessionDetailView handles the
                // session-only case (no runtime yet, no pairing, etc.) by
                // seeding past messages from Supabase and skipping the
                // MQTT subscribe / composer-send paths until a runtime
                // resolves. The previous SessionView/CollabSessionView
                // branch was a parallel storage backed by SessionMessage;
                // dropped here as part of the unified detail-view sweep.
                SessionDetailView(
                    session: session,
                    mqtt: mqtt,
                    hub: hub,
                    peerId: "ios-\(pairing.authToken.prefix(6))",
                    teamcluService: teamcluService,
                    connectedAgentsStore: connectedAgentsStore,
                    messagesRepository: messagesRepository,
                    workspacesRepository: workspacesRepository,
                    sessionsRepository: sessionsRepository,
                    pushPrefs: preferencesAPI,
                    notificationPrefsStore: notificationPrefsStore,
                    actorStore: actorStore,
                    agentPresenceStore: agentPresenceStore
                )
                .id("session:\(session.sessionId)")
            } else {
                // Don't flash "Session not found" while SwiftData /
                // Supabase round-trip is still in flight (e.g. right
                // after navigating from NewSessionSheet). Only declare
                // missing once we've actually attempted a refresh.
                Group {
                    if attemptedRefresh {
                        Text("Session not found")
                    } else {
                        ProgressView()
                    }
                }
                .task(id: sessionId) {
                    await reloadSessionIfNeeded()
                }
            }
        }
        .task(id: sessionId) {
            await loadSession()
        }
    }

    @MainActor
    private func fetchSession() -> Session? {
        let descriptor = FetchDescriptor<Session>(
            predicate: #Predicate { $0.sessionId == sessionId }
        )
        return (try? modelContext.fetch(descriptor))?.first
    }

    private func loadSession() async {
        await MainActor.run {
            session = fetchSession()
        }
    }

    @MainActor
    private func logKnownSessions() {
        let knownSessions: [Session] = (try? modelContext.fetch(FetchDescriptor<Session>())) ?? []
        let knownIDs = knownSessions.map(\.sessionId).joined(separator: ",")
        sessionsHomeLogger.error(
            "session lookup failed requested=\(sessionId, privacy: .public) knownCount=\(knownSessions.count) knownIDs=\(knownIDs, privacy: .public)"
        )
    }

    private func reloadSessionIfNeeded() async {
        await loadSession()
        guard session == nil, !attemptedRefresh else {
            if session == nil {
                await MainActor.run {
                    logKnownSessions()
                }
            }
            return
        }

        // Run the refresh + reload BEFORE flipping `attemptedRefresh`. The
        // flag gates the "Session not found" copy, so flipping it before
        // the network round-trip completes flashes that copy on screen
        // for the duration of `refreshSessionsFromBackend()` — exactly the
        // bug we're trying to suppress.
        await refreshSessionsFromBackend()
        await loadSession()
        await MainActor.run {
            attemptedRefresh = true
        }
        if session == nil {
            await MainActor.run {
                logKnownSessions()
            }
        }
    }
}
