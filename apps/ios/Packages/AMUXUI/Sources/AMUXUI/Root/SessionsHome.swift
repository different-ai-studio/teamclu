import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI
import os

private let sessionsHomeLogger = Logger(subsystem: "com.teamclu.mobile", category: "SessionsHome")

/// The app's one root screen: the session list, with the navigation drawer
/// (`NavDrawer`: contacts,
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
    /// The sidebar row picked in the three-column layout. On a phone the
    /// section is the first element of `navigationPath` instead.
    @State private var wideSection: NavDrawerDestination = .sessions
    /// The detail column's page for a row with no route (a skill, an app, a
    /// file, a link). Nil while the page is addressed by `navigationPath`.
    @State private var columnDetail: ColumnDetail?
    @State private var columnVisibility: NavigationSplitViewVisibility = .automatic
    /// Width of the three-column layout, to tell when the sidebar is laid
    /// over the other columns rather than beside them.
    @State private var splitWidth: CGFloat = 0
    /// From this width the three columns sit side by side; below it the
    /// sidebar slides over the list.
    private static let threeColumnMinWidth: CGFloat = 1000
    /// Set once the detail column has been given its first page this launch
    /// (restored, deep-linked or picked), so a later empty path — the user
    /// switching section, or closing a page — is left empty.
    @State private var didRestoreDetail = false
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
    /// The Skills/MCP catalogs' chosen agent (see `ResourceSubjectAgent`); the
    /// skill page in the detail column reads installs for the same one.
    @AppStorage(ResourceSubjectAgent.storageKey) private var storedResourceAgentID = ""
    private var resourceSubjectAgentID: String? {
        ResourceSubjectAgent.pick(agents: connectedAgentsStore?.agents ?? [],
                                  stored: storedResourceAgentID.isEmpty ? nil : storedResourceAgentID,
                                  preferred: defaultAgentID)
    }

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
        screenModifiers(ZStack(alignment: .leading) {
            if usesSplitLayout {
                threeColumns
            } else {
                NavigationStack(path: $navigationPath) {
                    sessionList(path: $navigationPath, selectedSessionID: nil)
                        .navigationDestination(for: String.self) { id in
                            destination(for: id)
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
        })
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
            guard show else { return }
            if usesSplitLayout {
                wideSection = .contacts
            } else if navigationPath.last != "members" {
                navigationPath = ["members"]
            }
        }
        // Push notifications, deep links and new sessions all write the path;
        // in the three-column layout a section route moves into the sidebar
        // and the detail follows whichever section owns what was opened.
        .onChange(of: navigationPath) { _, _ in
            if usesSplitLayout { normalizeForColumns() }
        }
        // Folding or unfolding iPhone Duo crosses between the layouts: carry
        // the section across so the same page stays open.
        .onChange(of: usesSplitLayout, initial: true) { _, wide in
            if wide {
                normalizeForColumns()
            } else if let route = wideSection.route, navigationPath.first != route {
                navigationPath = [route] + navigationPath
            }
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

    /// Three columns once the window is wide enough to hold them, as in
    /// Mail: sections, then the section's list, then what was picked in it.
    /// The outer display of iPhone Duo, and every iPhone in portrait, is
    /// compact and keeps the single stack with its drawer.
    private var usesSplitLayout: Bool { horizontalSizeClass == .regular }

    /// The session list is on screen: the stack's root on a phone, the middle
    /// column while 会话 is picked on a wide screen.
    private var isListVisible: Bool {
        usesSplitLayout ? wideSection == .sessions : navigationPath.isEmpty
    }

    /// Every section takes three columns: the sidebar, the section's list,
    /// and what was picked in it. Sessions, contacts and ideas address their
    /// pages by route (`navigationPath`); the catalogs, apps, documents and
    /// shortcuts hand the row itself over (`columnDetail`).
    private var threeColumns: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            columnSidebar
        } content: {
            sectionList
                .environment(\.columnRouteOpener, ColumnRouteOpener(
                    open: { navigationPath = [$0] },
                    show: { detail in
                        navigationPath = []
                        columnDetail = detail
                    },
                    selected: navigationPath.first ?? columnDetail?.key))
                .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 440)
        } detail: {
            // Links in the middle column set what this stack shows over its
            // root (SwiftUI's split-view rule), and the session and idea
            // lists replace the path through `columnPath`, so the first page
            // is what was picked. It has no back button: there is nothing
            // behind it but the placeholder or the picked row's page.
            NavigationStack(path: $navigationPath) {
                detailRoot
                    .navigationDestination(for: String.self) { id in
                        destination(for: id)
                            .navigationBarBackButtonHidden(navigationPath.first == id && columnDetail == nil)
                    }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { trackSplitWidth($0) }
        .onChange(of: wideSection) { _, _ in columnDetail = nil }
        // Whatever opened it — a list row, a NavigationLink, the restore
        // below — a new page at the detail column's root means a row was
        // picked.
        .onChange(of: navigationPath.first) { _, first in
            if first != nil { collapseOverlaidColumns() }
        }
        .onChange(of: columnDetail?.key) { _, key in
            if key != nil { collapseOverlaidColumns() }
        }
        // A cold start used to land on an empty detail column. Open the
        // session the user last had open here, else the top of the list,
        // once the list has rows.
        .onChange(of: viewModel.sessions.count, initial: true) { _, _ in restoreDetailIfNeeded() }
        .onChange(of: selectedSessionID) { _, id in
            guard let id, let teamID = activeTeam?.id else { return }
            UserDefaults.standard.set(id, forKey: Self.lastSessionKey(teamID: teamID))
        }
    }

    private static func lastSessionKey(teamID: String) -> String {
        "amux.splitLayout.lastSessionID.\(teamID)"
    }

    private func restoreDetailIfNeeded() {
        guard usesSplitLayout, !didRestoreDetail else { return }
        // Something is already open (a push notification, a deep link).
        guard navigationPath.isEmpty, columnDetail == nil else {
            didRestoreDetail = true
            return
        }
        guard wideSection == .sessions else { return }
        let listed = viewModel.groupedSessions.flatMap(\.items)
        guard let first = listed.first else { return }
        let stored = activeTeam.flatMap {
            UserDefaults.standard.string(forKey: Self.lastSessionKey(teamID: $0.id))
        }
        let pick = listed.first(where: { $0.sessionId == stored }) ?? first
        didRestoreDetail = true
        navigationPath = ["session:\(pick.sessionId)"]
    }

    /// Below the three-column width the lists sit over the detail column
    /// instead of beside it. Once a row is opened, tuck them away so the
    /// page that was picked is what shows, as Mail does in portrait.
    private func collapseOverlaidColumns() {
        guard splitWidth < Self.threeColumnMinWidth else { return }
        columnVisibility = .detailOnly
    }

    @ViewBuilder
    private var detailRoot: some View {
        if let columnDetail {
            columnDetailPage(columnDetail)
                .id(columnDetail.key)
        } else {
            detailPlaceholder
        }
    }

    @ViewBuilder
    private func columnDetailPage(_ detail: ColumnDetail) -> some View {
        switch detail {
        case .skill(let skill):
            TeamSkillDetailView(skill: skill, teamID: activeTeam?.id,
                                actorID: resourceSubjectAgentID,
                                repository: teamResourceRepository)
        case .mcp(let server):
            TeamMcpServerDetailView(server: server)
        case .env(let key):
            TeamEnvKeyDetailView(key: key)
        case .app(let app):
            if let teamAppsStore {
                TeamAppDetailView(app: app, store: teamAppsStore) { sessionID in
                    openFromList("session:\(sessionID)")
                }
            }
        case .document(let file):
            TeamDocumentDetailView(file: file, teamID: activeTeam?.id, repository: teamDocumentRepository)
        case .link(let url, let title):
            ShortcutWebScreen(title: title, url: url, onClose: nil)
                .toolbar(.hidden, for: .navigationBar)
        }
    }

    private var columnSidebar: some View {
        NavSidebarList(currentActorID: currentActorID,
                       activeTeam: activeTeam,
                       activeDestination: wideSection,
                       hiddenDestinations: hiddenDrawerDestinations,
                       appsStore: teamAppsStore,
                       compactHeader: true,
                       onSelect: selectSection,
                       onOpenSettings: { showSettings = true })
            .frame(maxHeight: .infinity, alignment: .top)
            .background(Color.amux.mist)
            .toolbar(.hidden, for: .navigationBar)
            .navigationSplitViewColumnWidth(min: 200, ideal: 236, max: 280)
            .task { await teamAppsStore?.reload() }
    }

    private func trackSplitWidth(_ width: CGFloat) {
        // Wide enough for every column side by side: show them, as Mail
        // does on a large iPad. The system default there is the detail
        // alone, which hides the list the sidebar just picked. Narrower,
        // the default (sidebar slid over the rest) is right.
        let wasWide = splitWidth >= Self.threeColumnMinWidth
        splitWidth = width
        let isWide = width >= Self.threeColumnMinWidth
        if isWide != wasWide || columnVisibility == .automatic {
            columnVisibility = isWide ? .all : .automatic
        }
    }

    /// The middle column: the list behind the sidebar row that is picked.
    @ViewBuilder
    private var sectionList: some View {
        switch wideSection {
        case .sessions:
            sessionList(path: columnPath, selectedSessionID: selectedSessionID)
        case .apps:
            if let teamAppsStore {
                TeamAppsList(store: teamAppsStore)
            }
        case .ideas:
            IdeasScreen(activeTeam: activeTeam,
                        ideaStore: ideaStore,
                        currentActorID: currentActorID,
                        navigationPath: columnPath)
        default:
            if let route = wideSection.route {
                destination(for: route)
            }
        }
    }

    /// What the middle column's lists write when a row is opened. They
    /// append, as they would on a phone's stack; here that replaces the
    /// detail column instead of stacking a second page on the first.
    private var columnPath: Binding<[String]> {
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

    /// Opens a page from a list: replaces the detail column on a wide
    /// screen, pushes on a phone.
    private func openFromList(_ id: String) {
        if usesSplitLayout {
            selectSection(.sessions)
            navigationPath = [id]
        } else {
            navigationPath.append(id)
        }
    }

    /// A sidebar pick. Switching section clears the detail column, the way
    /// picking another mailbox does in Mail.
    private func selectSection(_ section: NavDrawerDestination) {
        // Below this width the sidebar slides over the list rather than
        // sitting beside it; tuck it away once a section is picked, as
        // Mail does.
        if splitWidth < Self.threeColumnMinWidth {
            columnVisibility = .doubleColumn
        }
        guard section != wideSection else { return }
        wideSection = section
        navigationPath = []
        columnDetail = nil
    }

    /// Brings the path into the three-column shape: no section routes in it
    /// (those are the sidebar's), and the sidebar on the section that owns
    /// the page at its root.
    private func normalizeForColumns() {
        var path = navigationPath
        if let first = path.first,
           let section = NavDrawerDestination.allCases.first(where: { $0.route == first }) {
            wideSection = section
            path.removeFirst()
        }
        if let first = path.first {
            if first.hasPrefix("session:") {
                wideSection = .sessions
            } else if first.hasPrefix("actor:") {
                wideSection = .contacts
            } else if first.hasPrefix("idea:") {
                wideSection = .ideas
            }
        }
        if path != navigationPath { navigationPath = path }
    }

    /// The session open in the detail column, highlighted in the list.
    private var selectedSessionID: String? {
        guard let first = navigationPath.first, first.hasPrefix("session:") else { return nil }
        return String(first.dropFirst("session:".count))
    }

    private var detailPlaceholder: some View {
        Group {
            switch wideSection {
            case .contacts:
                ContentUnavailableView("No Contact Selected", systemImage: "person.2",
                                       description: Text("Pick someone from the list."))
            case .ideas:
                ContentUnavailableView("No Idea Selected", systemImage: "lightbulb",
                                       description: Text("Pick an idea from the list."))
            case .sessions:
                ContentUnavailableView("No Session Selected",
                                       systemImage: "bubble.left.and.bubble.right",
                                       description: Text("Pick a session from the list, or start a new one."))
            default:
                // These screens are written in Chinese throughout.
                ContentUnavailableView {
                    Label {
                        Text(verbatim: "未选择\(wideSection.placeholderNoun)")
                    } icon: {
                        Image(systemName: wideSection.symbol)
                    }
                } description: {
                    Text(verbatim: "从列表中选择一\(wideSection.placeholderMeasure)。")
                }
            }
        }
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
            // The navigation drawer — and through it settings. The
            // three-column layout shows the same rows in its sidebar.
            ToolbarItem(placement: .navigationBarLeading) {
              if !usesSplitLayout {
                Button { showDrawer = true } label: {
                    Image(systemName: "line.3.horizontal").font(.title3).foregroundStyle(.primary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Menu")
                // Kept from when this opened the shortcuts drawer; UI tests
                // reach settings through it.
                .accessibilityIdentifier("sessions.shortcutsButton")
              }
            }
        }
    }

    /// Sheets and tasks that belong to the screen, not to the session list:
    /// in the three-column layout the list is off screen whenever another
    /// sidebar section is picked, and these must still work.
    private func screenModifiers<Content: View>(_ content: Content) -> some View {
        content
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
                        openFromList("session:\(sessionID)")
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
                                    repository: teamResourceRepository,
                                    agents: connectedAgentsStore?.agents ?? [],
                                    preferredAgentID: defaultAgentID,
                                    reloadAgents: { await connectedAgentsStore?.reload() })
        } else if id == "team-mcp" {
            TeamResourceCatalogView(kind: .mcp,
                                    teamID: activeTeam?.id,
                                    repository: teamResourceRepository,
                                    agents: connectedAgentsStore?.agents ?? [],
                                    preferredAgentID: defaultAgentID,
                                    reloadAgents: { await connectedAgentsStore?.reload() })
        } else if id == "team-env" {
            TeamResourceCatalogView(kind: .env,
                                    teamID: activeTeam?.id,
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

private extension NavDrawerDestination {
    /// What the detail placeholder says is not picked yet.
    var placeholderNoun: String {
        switch self {
        case .skills: "技能"
        case .mcp: " MCP 服务"
        case .env: "密钥"
        case .apps: "应用"
        case .documents: "文件"
        case .shortcuts: "快捷方式"
        default: title
        }
    }

    /// The measure word for one of them: 一个技能, 一份文件, 一项…
    var placeholderMeasure: String {
        switch self {
        case .documents: "个文件"
        case .shortcuts: "个快捷方式"
        case .mcp: "个服务"
        case .env: "个密钥"
        case .apps: "个应用"
        case .skills: "个技能"
        default: "项"
        }
    }
}
