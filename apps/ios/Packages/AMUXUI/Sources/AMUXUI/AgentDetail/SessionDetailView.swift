import SwiftUI
import SwiftData
import UIKit
import AMUXCore
import AMUXSharedUI

// MARK: - SessionDetailView (iMessage-style chat detail)

public struct SessionDetailView: View {
    @Environment(\.modelContext) private var modelContext
    @Environment(\.scenePhase) private var scenePhase
    @Environment(NavigationRouter.self) private var navigationRouter: NavigationRouter?
    @State private var viewModel: SessionDetailViewModel
    /// Single actor-directory query shared by all EventBubbleView instances
    /// in this session, replacing per-row @Query registrations.
    @Query(sort: \CachedActor.displayName) private var cachedActors: [CachedActor]
    /// Built once per transcript pass and handed to every row — it used to be
    /// a computed property read per row, rebuilding the whole directory for
    /// each bubble on screen.
    private var cachedActorMap: CachedActorMap {
        CachedActorMap(nameByActorID: Dictionary(
            cachedActors.map { ($0.actorId, $0.displayName) },
            uniquingKeysWith: { first, _ in first }
        ))
    }
    /// This session's attachment rows. A `@Query` rather than a fetch per
    /// row: rows used to run a SwiftData fetch each time they rendered, and
    /// the lifecycle watcher fetched the whole table on every body pass.
    /// The query also tracks writes from `SessionListViewModel`, which the
    /// view model's own fields never saw.
    @Query private var sessionAttachments: [AgentAttachment]
    @State private var promptText = ""
    /// Composer focus lives here, not in `SessionComposer`, so the transcript
    /// can give the keyboard's space back to the messages on scroll or tap.
    @FocusState private var composerFocused: Bool
    @State private var attachments: [URL] = []
    @State private var voiceRecorder = VoiceRecorder(contextualStrings: [
        "Claude", "Claude Code", "Sonnet", "Opus", "Haiku",
        "MQTT", "protobuf", "SwiftUI", "SwiftData",
        "agent", "daemon", "worktree", "workspace",
        "commit", "push", "merge", "pull request",
        "API", "JSON", "YAML", "REST", "gRPC",
    ])
    @State private var isMemberSheetPresented: Bool = false
    @State private var isAddAgentSheetPresented: Bool = false
    @State private var isAddMemberSheetPresented: Bool = false
    @State private var muted = false
    @State private var isPlansPanelPresented: Bool = false
    @State private var plansPageIndex: Int = 0
    @State private var hasAutoOpenedPlans: Bool = false
    @State private var isInitialFeedVisible: Bool = false
    @State private var hitchMonitor = FrameHitchMonitor()
    @State private var isAtBottom: Bool = true
    /// Feed rows added while the reader was scrolled up — the jump button's count.
    @State private var unseenCount = 0
    /// Feed rows at least partly on screen, for saving where the reader left.
    @State private var visibleRows = VisibleRows()
    /// Opened with unread rows the cache didn't hold yet: the screen showed
    /// what it had instead of waiting, and moves to the first unread row once
    /// the history page lands — unless the reader has scrolled by then.
    @State private var pendingUnreadRowCount: Int = 0
    @State private var hasScrolledSinceOpen = false
    /// "N unread ↑": the first row that arrived since the reader last left.
    /// Find-in-conversation: open, its query, the matching rows (feed order)
    /// and which one is current.
    @State private var isSearching = false
    @State private var searchQuery = ""
    @State private var searchMatches: [String] = []
    @State private var searchIndex = 0
    /// Multi-select: on, which feed rows are picked, and the sheets and
    /// prompts its actions open.
    @State private var isSelecting = false
    @State private var selectedFeedIDs: Set<String> = []
    @State private var isForwardPickerPresented = false
    @State private var isBatchDeleteConfirming = false
    @State private var forwardError: String?
    /// The message the composer is replying to, shown as a bar above it.
    @State private var replyTarget: AgentEvent?
    /// Row briefly tinted after a push brought the reader to it.
    @State private var highlightedFeedID: String?
    /// A finger is on the transcript. Content growth never re-pins the
    /// bottom while this is set, so a drag isn't fought mid-gesture.
    @State private var isUserScrolling: Bool = false
    @State private var scrollProxy: ScrollViewProxy? = nil
    /// User-prompt bubble currently being edited (drives the edit sheet).
    @State private var editingEvent: AgentEvent?
    /// User-prompt bubble pending delete confirmation (drives the dialog).
    @State private var pendingDeleteEvent: AgentEvent?
    private let nearBottomThreshold: CGFloat = 80
    /// Height the keyboard currently takes off the bottom of the screen — the
    /// full software keyboard, or just the shortcut bar when a hardware one is
    /// attached. Either shape means the system has handed the home-indicator
    /// reserve to the keyboard, which is what the composer's resting gap turns
    /// on. Composer focus is the wrong predicate: with a hardware keyboard the
    /// field takes focus and nothing appears.
    @State private var keyboardInset: CGFloat = 0
    /// How far the resting composer is pulled back into the home-indicator
    /// reserve. That reserve (34pt on current iPhones) plus the composer's own
    /// 8pt stacks to 42pt off the screen edge — a band of empty paper next to
    /// the 22pt the session list's bottom bar sits at. Taking 12pt
    /// back lands on the same 22pt. Where the reserve is shorter the card just
    /// ends up nearer the edge, never past it.
    private static let composerRestingBottomPullback: CGFloat = -12
    /// Cached TeamcluService used to lazily build the OutboxSender once
    /// the modelContext (and therefore its container) is available.
    private let pendingTeamcluService: TeamcluService?
    private let pushPrefs: (any PushPreferencesAPI)?
    /// Preferred mute backend — the team-runtime store keeps the session
    /// list's muted set in sync with toggles made here. `pushPrefs` stays
    /// as the fallback for hosts that don't carry a team runtime.
    private let notificationPrefsStore: NotificationPrefsStore?
    private let workspacesRepository: (any WorkspaceRepository)?

    let connectedAgentsStore: ConnectedAgentsStore?
    /// Forwarded to AddMemberSheet's picker so it refreshes presence.
    let actorStore: ActorStore?
    let agentPresenceStore: AgentPresenceStore?

    public init(session: Session, mqtt: MQTTService, hub: MQTTMessageHub, peerId: String,
                teamcluService: TeamcluService?,
                connectedAgentsStore: ConnectedAgentsStore? = nil,
                messagesRepository: (any MessagesRepository)? = nil,
                workspacesRepository: (any WorkspaceRepository)? = nil,
                sessionsRepository: (any SessionRepository)? = nil,
                pushPrefs: (any PushPreferencesAPI)? = nil,
                notificationPrefsStore: NotificationPrefsStore? = nil,
                actorStore: ActorStore? = nil,
                agentPresenceStore: AgentPresenceStore? = nil) {
        let sessionID = session.sessionId
        _sessionAttachments = Query(filter: #Predicate<AgentAttachment> { $0.sessionID == sessionID })
        _viewModel = State(initialValue: SessionDetailViewModel(
            runtime: nil, mqtt: mqtt, hub: hub, teamID: session.teamId,
            peerId: peerId, session: session,
            teamcluService: teamcluService,
            connectedAgentsStore: connectedAgentsStore,
            sessionsRepository: sessionsRepository,
            messagesRepository: messagesRepository,
            workspacesRepository: workspacesRepository))
        self.connectedAgentsStore = connectedAgentsStore
        self.actorStore = actorStore
        self.agentPresenceStore = agentPresenceStore
        self.pendingTeamcluService = teamcluService
        self.pushPrefs = pushPrefs
        self.notificationPrefsStore = notificationPrefsStore
        self.workspacesRepository = workspacesRepository
    }


    // `body` is a long modifier chain over three pieces. They live here
    // rather than inline because inline they were one expression for the
    // type-checker to solve, and it took 7.9s on a fast machine — past
    // the compiler's budget on CI, where the archive failed outright with
    // "unable to type-check this expression in reasonable time".

    @ViewBuilder
    private var daemonOfflineBanner: some View {
        if !viewModel.isDaemonOnline {
            HStack(spacing: 6) {
                Image(systemName: "wifi.slash").font(.caption)
                Text("Daemon offline").font(.caption).fontWeight(.medium)
            }
            .foregroundStyle(Color.amux.basalt)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            // Hai banners stay quiet — Pebble fill instead of system
            // orange. Vermillion is rationed for active session sends.
            .background(Capsule().fill(Color.amux.pebble.opacity(0.7)))
            .overlay(Capsule().stroke(Color.amux.hairline, lineWidth: 0.5))
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private var sendErrorBanner: some View {
        if let sendError = viewModel.sendErrorMessage {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill").font(.caption)
                Text(sendError).font(.caption).fontWeight(.medium)
            }
            .foregroundStyle(Color.amux.cinnabarDeep)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            // Send-error uses CinnabarDeep tint on a soft fill; matches
            // the destructive accent everywhere else (cf. Remove buttons).
            .background(Capsule().fill(Color.amux.cinnabarDeep.opacity(0.10)))
            .overlay(Capsule().stroke(Color.amux.cinnabarDeep.opacity(0.20), lineWidth: 0.5))
            .padding(.vertical, 4)
        }
    }

    private var transcript: some View {
        let actorMap = cachedActorMap
        let actorsByID = Dictionary(
            cachedActors.map { ($0.actorId, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        let me = viewModel.currentHumanActorIDRef
        let attachmentsByActor = Dictionary(
            sessionAttachments.map { ($0.actorID, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if viewModel.hasOlderHistory {
                        olderHistoryRow
                    }
                    if viewModel.events.isEmpty && viewModel.streamingAgentSet.isEmpty
                        && !viewModel.hasFinishedInitialSeed {
                        // No local cache and the history fetch hasn't come
                        // back — loading, not empty. Claiming "No messages
                        // yet" here flashed on every first open.
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 60)
                    } else if viewModel.events.isEmpty && viewModel.streamingAgentSet.isEmpty {
                        VStack(spacing: 12) {
                            Image(systemName: "bubble.left.and.bubble.right")
                                .font(.system(size: 40))
                                .foregroundStyle(.quaternary)
                            Text("No messages yet")
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 60)
                    }

                    ForEach(viewModel.feedItems) { item in
                        // Exactly one view per item: an optional sibling (the
                        // time marker) made the element count vary, and the
                        // lazy stack then built all 220 rows on open.
                        VStack(spacing: 0) {
                            if let marker = viewModel.feedTimeMarkers[item.id] {
                                FeedTimeMarkerLabel(marker: marker)
                            }
                            selectableRow(item) {
                                feedItemRow(item, actorMap: actorMap, attachmentsByActor: attachmentsByActor)
                                    .feedSenderGutter(
                                        feedSender(for: item, actorsByID: actorsByID, me: me),
                                        isRunStart: viewModel.feedSenderRunStarts.contains(item.id)
                                    )
                            }
                            .background(highlightedFeedID == item.id ? Color.amux.cinnabar.opacity(0.10) : .clear)
                        }
                        .id(item.id)
                        // Where each rendered row sits in the viewport, for
                        // saving and restoring the exact reading position.
                        // Into the unobserved `visibleRows`: no re-render.
                        .onGeometryChange(for: CGRect.self) { $0.frame(in: .scrollView) } action: { frame in
                            visibleRows.frames[item.id] = frame
                        }
                        // A new message fades in, and a finished reply
                        // cross-fades from its "Replying…" card into the
                        // full bubble instead of snapping (their ids differ).
                        .transition(.opacity)
                    }

                    Color.clear
                        .frame(height: 1)
                        .id(Self.bottomID)
                }
                .scrollTargetLayout()
                // Keyed on the last row only: streamed deltas don't change
                // it, so they never run through an animation — just an
                // append, or the stream card giving way to its bubble.
                .animation(isInitialFeedVisible ? Self.feedChangeAnimation : nil,
                           value: viewModel.feedItems.last?.id)
                .padding(.top, 8)
            }
            .id(viewModel.hasLoadedInitialFeed)
            .opacity(isInitialFeedVisible ? 1 : 0)
            // Fade in once placed, rather than popping from blank in one
            // frame. Scoped to the opacity: the first layout itself must
            // not animate.
            .animation(.easeOut(duration: 0.15), value: isInitialFeedVisible)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .onChange(of: viewModel.feedItems.last?.id) { oldLastID, _ in
                // At the bottom: follow the new row down with the same
                // curve it fades in on, so the swap reads as one motion.
                if isAtBottom, isInitialFeedVisible, !isUserScrolling {
                    withAnimation(Self.feedChangeAnimation) {
                        proxy.scrollTo(Self.bottomID, anchor: .bottom)
                    }
                }
                // Here, inside the ScrollViewReader, not on the screen's body:
                // a body-level read of `feedItems` re-rendered the whole
                // screen on every streamed delta (each one rebuilds the feed).
                // Only rows appended after the old last one, and only while the
                // reader is away from the bottom (there they scroll into view).
                // Counting by total would also count older history paged in
                // above the reader.
                guard !isAtBottom, isInitialFeedVisible else { return }
                let items = viewModel.feedItems
                if let oldLastID, let index = items.firstIndex(where: { $0.id == oldLastID }) {
                    unseenCount += items.count - index - 1
                } else {
                    unseenCount += 1
                }
            }
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.3) { ids in
                visibleRows.ids = Set(ids)
                // Placing the feed on open scrolls past rows nobody read.
                guard isInitialFeedVisible else { return }
                noteSeenRows()
            }
            .task(id: viewModel.hasLoadedInitialFeed) {
                guard viewModel.hasLoadedInitialFeed, !isInitialFeedVisible else { return }
                await Task.yield()
                let target = await openTarget()
                switch target {
                case .firstUnread(let anchorID):
                    await scrollToRow(anchorID, offset: nil, proxy: proxy)
                case .restore(let anchorID):
                    let offset = SessionReadPositionStore.shared
                        .position(for: viewModel.session?.sessionId ?? "")?.anchorOffset
                    await scrollToRow(anchorID, offset: offset.map { CGFloat($0) }, proxy: proxy)
                case .bottom:
                    proxy.scrollTo(Self.bottomID, anchor: .bottom)
                }
                await Task.yield()
                isInitialFeedVisible = true
                noteSeenRows()
                // M1's headline number: the cached feed is now on screen.
                let metricKey = viewModel.session?.sessionId ?? ""
                ChatMetrics.shared.mark(.openSession, key: metricKey, "first_frame")
                ChatMetrics.shared.endWhenMarked(.openSession, key: metricKey, SessionDetailViewModel.openSessionEndPhases)
                await ensureRowsOnScreen(proxy: proxy)
                await focusMessageFromPush()
            }
            // The history page landed after the screen was already showing.
            .onChange(of: viewModel.hasFinishedInitialSeed) { _, finished in
                guard finished, isInitialFeedVisible else { return }
                Task { @MainActor in
                    await Task.yield()
                    await moveToLateFirstUnread(proxy: proxy)
                    await ensureRowsOnScreen(proxy: proxy)
                }
            }
            // Store the proxy so the composer's onSend callback (inside
            // safeAreaInset, outside this ScrollViewReader scope) can
            // programmatically scroll to bottom after the user sends.
            .onAppear { scrollProxy = proxy }
            // Track whether the user is near the bottom so incoming
            // messages don't hijack the scroll position while they are
            // browsing history.
            .onScrollGeometryChange(for: ScrollBottomMetrics.self) { geo in
                // `contentSize` excludes the bottom inset that the
                // composer's `safeAreaInset` adds, but `visibleRect`
                // includes it, so subtracting the two directly reported
                // ~116pt short of the bottom while sitting exactly at it —
                // which kept `isAtBottom` permanently false.
                ScrollBottomMetrics(
                    distanceFromBottom: (geo.contentSize.height + geo.contentInsets.bottom)
                        - geo.visibleRect.maxY,
                    viewportHeight: geo.containerSize.height,
                    bottomInset: geo.contentInsets.bottom,
                    contentHeight: geo.contentSize.height
                )
            } action: { old, new in
                visibleRows.distanceFromBottom = new.distanceFromBottom
                visibleRows.viewportHeight = new.viewportHeight
                visibleRows.overflows = new.contentHeight + new.bottomInset > new.viewportHeight + 1
                // A viewport resize — the keyboard opening, the composer
                // growing a line — moves the bottom without the user
                // having scrolled, and arrives *before* the keyboard
                // notification does. Don't let it rewrite the flag; take
                // it as the cue to re-pin instead, so someone reading the
                // newest message keeps it in view rather than losing it
                // behind the composer. Someone parked mid-history stays
                // parked.
                guard new.viewportHeight == old.viewportHeight,
                      new.bottomInset == old.bottomInset
                else {
                    // Until the feed is placed, the open-time placement owns
                    // the scroll position.
                    if isAtBottom, isInitialFeedVisible { pinToBottom(animated: true) }
                    return
                }
                // The content grew or shrank under a reader who was at the
                // bottom: a new message, the active-stream card changing
                // height, or — right after opening — lazy rows swapping
                // their estimated height for the real one as they render.
                // `.defaultScrollAnchor(.bottom, for: .initialOffset)` only
                // places the first frame, so without this the view came to
                // rest short of the newest message. Re-pin in place (no
                // animation, so it doesn't read as a jump), and leave
                // `isAtBottom` alone — the distance only grew because the
                // content moved, not because the reader did. Never while a
                // finger is on the list.
                if new.contentHeight != old.contentHeight, isAtBottom, !isUserScrolling {
                    proxy.scrollTo(Self.bottomID, anchor: .bottom)
                    return
                }
                // Mid-jump to the bottom the distance is still large; that
                // is the scroll on its way, not the reader leaving. Dropping
                // the flag here is what let the content's late height changes
                // go unpinned and strand the view past the end.
                if visibleRows.isPinningToBottom { return }
                // Content shrank under the offset (lazy rows trading an
                // estimated height for a smaller real one, a reply collapsing)
                // and left the viewport past the end: nothing but paper until
                // a finger moved the list. Snap back onto the last row.
                if new.contentHeight < old.contentHeight,
                   new.distanceFromBottom < -1, !isUserScrolling {
                    proxy.scrollTo(Self.bottomID, anchor: .bottom)
                    return
                }
                isAtBottom = new.distanceFromBottom < nearBottomThreshold
            }
            // Any scroll on the chat surface dismisses the keyboard.
            // .interactively (iMessage-style finger-tracks-keyboard)
            // got swallowed by the composer's nested TextField scroll
            // and the SafeAreaInset hosting it; .immediately is more
            // robust and matches the user's expectation that pulling
            // the chat reveals more chat.
            .scrollDismissesKeyboard(.immediately)
            // …but that modifier only resigns the responder; the
            // composer's `@FocusState` is hoisted here and lives in the
            // bottom safeAreaInset, outside this ScrollView, so it can
            // re-raise the keyboard on the next layout pass. Clear it
            // explicitly. `.tracking`/`.interacting` are the finger-driven
            // phases — `.animating` is excluded so the auto-scroll that
            // follows an incoming message never steals focus mid-typing.
            .onScrollPhaseChange { _, phase in
                isUserScrolling = phase == .tracking || phase == .interacting || phase == .decelerating
                if isInitialFeedVisible, phase == .tracking || phase == .interacting {
                    hasScrolledSinceOpen = true
                }
                visibleRows.isAnimating = phase == .animating
                if phase == .tracking || phase == .interacting { visibleRows.isPinningToBottom = false }
                // Came to rest with the viewport past the content's end — a
                // programmatic scroll aimed at estimated row heights that
                // turned out shorter. Left alone that is a blank screen until
                // the reader drags; put the bottom back where it belongs.
                if phase == .idle, visibleRows.overflows, visibleRows.distanceFromBottom < -1 {
                    proxy.scrollTo(Self.bottomID, anchor: .bottom)
                    isAtBottom = true
                }
                guard composerFocused, phase == .tracking || phase == .interacting else { return }
                composerFocused = false
            }
            // Tapping anywhere in the transcript does the same. Simultaneous
            // so bubble buttons, disclosure rows and context menus still fire.
            .simultaneousGesture(
                TapGesture().onEnded {
                    if composerFocused { composerFocused = false }
                }
            )
        }
    }


    @ToolbarContentBuilder
    private var sessionToolbar: some ToolbarContent {
            ToolbarItem(placement: .topBarTrailing) {
                if !viewModel.activePlanSnapshots.isEmpty {
                    Button {
                        withAnimation(AMUXAnimation.fast) {
                            isPlansPanelPresented.toggle()
                        }
                        persistPlansPanelState(isPlansPanelPresented)
                    } label: {
                        Image(systemName: "list.bullet.clipboard")
                            .symbolRenderingMode(.hierarchical)
                            .foregroundStyle(Color.amux.cinnabar)
                    }
                    .accessibilityLabel("Plans")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button {
                        isSearching = true
                    } label: {
                        Label("Search in Conversation", systemImage: "magnifyingglass")
                    }
                    .accessibilityIdentifier("session.searchMenuItem")
                    Button {
                        isMemberSheetPresented = true
                    } label: {
                        Label("Members", systemImage: "person.2")
                    }
                    if notificationPrefsStore != nil || pushPrefs != nil {
                        Button {
                            Haptics.impact()
                            Task {
                                let sessionID = viewModel.session?.sessionId ?? ""
                                if let store = notificationPrefsStore {
                                    await store.toggleMute(sessionID: sessionID)
                                    muted = store.isMuted(sessionID)
                                } else {
                                    let next = !muted
                                    muted = next
                                    try? await pushPrefs?.setSessionMuted(sessionID: sessionID, muted: next)
                                }
                            }
                        } label: {
                            Label(
                                muted ? "Unmute notifications" : "Mute notifications",
                                systemImage: muted ? "bell" : "bell.slash"
                            )
                        }
                    }
                    if viewModel.session != nil {
                        // Session-level permission mode, same switch as the
                        // agents sheet: sent to every agent's daemon.
                        let isFull = viewModel.displayedPermissionMode == .fullAccess
                        Button {
                            Haptics.impact()
                            viewModel.setPermissionMode(isFull ? .ask : .fullAccess)
                        } label: {
                            Label(
                                isFull ? "Ask before running tools" : "Auto-approve permissions",
                                systemImage: isFull ? "hand.raised" : "checkmark.shield"
                            )
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("Session options")
                .task {
                    let sessionID = viewModel.session?.sessionId ?? ""
                    guard !sessionID.isEmpty else { return }
                    if let store = notificationPrefsStore {
                        muted = store.isMuted(sessionID)
                    } else if let api = pushPrefs {
                        muted = (try? await api.isSessionMuted(sessionID: sessionID)) ?? false
                    }
                }
            }
    }

    private static let feedChangeAnimation: Animation = .easeOut(duration: 0.2)
    private static let bottomBarTransition = AnyTransition.move(edge: .bottom).combined(with: .opacity)

    /// Which of the bottom bar's three faces is up, for its swap animation.
    private var bottomBarMode: String {
        if isSelecting { return "select" }
        if let question = viewModel.pendingQuestions.first { return "question:\(question.id)" }
        return "composer"
    }

    /// The bottom bar — the pending-question card, or the composer.
    @ViewBuilder
    private var bottomBar: some View {
            VStack(spacing: 0) {
                if isSelecting {
                    SelectionActionBar(
                        count: selectedFeedIDs.count,
                        canDelete: canDeleteSelection,
                        onCopy: copySelection,
                        onForward: { isForwardPickerPresented = true },
                        onDelete: { isBatchDeleteConfirming = true },
                        onCancel: endSelection
                    )
                    .transition(Self.bottomBarTransition)
                } else if let question = viewModel.pendingQuestions.first {
                    AcpQuestionCard(
                        pending: question,
                        onSubmit: { answers in
                            try await viewModel.answerQuestion(question, answers: answers)
                        },
                        onSkip: {
                            try await viewModel.answerQuestion(question, answers: [], reject: true)
                        }
                    )
                    .id(question.id)
                    .transition(Self.bottomBarTransition)
                } else {
                    VStack(spacing: 6) {
                    replyBar
                        .transition(Self.bottomBarTransition)
                    SessionComposer(
                    promptText: $promptText,
                    attachments: $attachments,
                    voiceRecorder: voiceRecorder,
                    availableCommands: viewModel.availableCommands,
                    availableMentions: mentionTargets(),
                    sessionID: viewModel.session?.sessionId ?? "",
                    teamID: viewModel.teamIDRef,
                    agentChips: viewModel.memberSheetAgents.map { a in
                        AgentChipBar.AgentChip(
                            id: a.id,
                            displayName: a.displayName,
                            lifecycleState: AgentChipBar.LifecycleChipState.fromCore(a.lifecycleState)
                        )
                    },
                    agentChipSelection: Binding(
                        get: { viewModel.agentChipSelection },
                        set: { viewModel.setAgentChipSelection($0) }
                    ),
                    streamingAgentIDs: viewModel.streamingAgentIDs,
                    onAgentInterrupt: { agentID in
                        viewModel.interruptAgent(agentID)
                    },
                    memberSheetAgents: viewModel.memberSheetAgents,
                    attachmentForAgent: viewModel.attachment(for:),
                    onApplyModelForAgent: { agent, modelID in
                        viewModel.setModel(forAgent: agent.id, model: modelID)
                    },
                    permissionMode: viewModel.displayedPermissionMode,
                    onSetPermissionMode: { viewModel.setPermissionMode($0) },
                    onSend: { attachmentURLs in
                        let text = promptText
                        let modelId = resolvedModelId
                        let replyTo = replyTarget?.supabaseMessageId
                        replyTarget = nil
                        promptText = ""
                        attachments = []
                        // Snap to bottom when the user sends so the outbox
                        // message and the incoming reply are always visible,
                        // regardless of where they were scrolled to.
                        pinToBottom(animated: true)
                        Task {
                            try? await viewModel.sendPrompt(text, modelId: modelId, attachmentURLs: attachmentURLs,
                                                            replyTo: replyTo, modelContext: modelContext)
                        }
                    },
                    onAgentMention: { target in
                        viewModel.lightAgentChip(target.id)
                    },
                    inputFocused: $composerFocused
                    )
                    }
                    .animation(AMUXAnimation.fast, value: replyTarget?.id)
                    .transition(Self.bottomBarTransition)
                }
            }
            .animation(AMUXAnimation.standard, value: bottomBarMode)
            // The gap under the composer card lives here rather than inside
            // the composer, because it is measured from two different things:
            // at rest from the screen edge, with the keyboard up from the
            // keyboard. `ignoresSafeArea` on inset content doesn't give the
            // reserve back — it stacks — so the resting case pulls into it.
            .padding(.bottom, keyboardInset > 0 ? 8 : Self.composerRestingBottomPullback)
    }

    // The chain below is split across three properties on purpose. As one
    // expression it took the type-checker 7.9s on a fast machine and blew
    // past the compiler's budget on CI, where the release archive failed
    // with "unable to type-check this expression in reasonable time". Each
    // `some View` boundary is a separate, much smaller problem to solve.

    /// The transcript and its navigation chrome.
    private var sessionSurface: some View {
        VStack(spacing: 0) {
            daemonOfflineBanner
            sendErrorBanner
            transcript
                .overlay(alignment: .bottomTrailing) {
                    // Animated here, not on the screen: `isAtBottom` flips
                    // while a session opens, and a screen-wide animation
                    // dragged the whole feed's first layout into it.
                    jumpToBottomOverlay
                        .animation(AMUXAnimation.fast, value: isAtBottom)
                }
                .overlay(alignment: .top) {
                    if isSearching { searchOverlay }
                }
        }
        // Mist canvas — matches `agent-session.jsx`. Without an explicit
        // background, plain ScrollView falls back to systemBackground (stark
        // white), which breaks the seamless paper feel against the composer
        // and message bubbles.
        .background(Color.amux.mist)
        .navigationTitle(viewModel.sessionTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist.opacity(0.85), for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar { sessionToolbar }
    }

    private var searchOverlay: some View {
        SessionSearchBar(
            query: $searchQuery,
            position: searchMatches.isEmpty ? 0 : searchIndex + 1,
            total: searchMatches.count,
            onPrevious: { stepSearch(by: -1) },
            onNext: { stepSearch(by: 1) },
            onDone: {
                isSearching = false
                searchQuery = ""
                searchMatches = []
                highlightedFeedID = nil
            }
        )
        .onChange(of: searchQuery) { _, query in
            searchMatches = viewModel.feedItems.feedItemIDs(matching: query)
            // Newest first, as in IM apps: the latest mention is usually
            // the one being looked for.
            searchIndex = max(searchMatches.count - 1, 0)
            showCurrentMatch()
        }
    }

    private func stepSearch(by delta: Int) {
        guard !searchMatches.isEmpty else { return }
        searchIndex = (searchIndex + delta + searchMatches.count) % searchMatches.count
        Haptics.selection()
        showCurrentMatch()
    }

    private func showCurrentMatch() {
        guard searchMatches.indices.contains(searchIndex) else {
            highlightedFeedID = nil
            return
        }
        let id = searchMatches[searchIndex]
        highlightedFeedID = id
        isAtBottom = false
        Task { await scrollUntilVisible(id, anchor: .center) }
    }

    /// Where to open — see `sessionOpenTarget`: the first unread row when
    /// the list showed some, else back where the reader left, else the
    /// bottom.
    ///
    /// When the row showed unread messages, waits (briefly) for the network
    /// page: the cache usually stops before the rows that are new.
    private func openTarget() async -> SessionOpenTarget {
        guard let session = viewModel.session else { return .bottom }
        let rowCount = SessionOpenUnreadCounts.shared.take(for: session.sessionId)
        if rowCount > 0 {
            // A short grace for a fast network only. The screen stays hidden
            // while this waits, so it must never be long: waiting up to 2s
            // here was the blank screen on open. A slower page is handled
            // when it lands (`moveToLateFirstUnread`).
            for _ in 0..<6 where !viewModel.hasFinishedInitialSeed {
                try? await Task.sleep(for: .milliseconds(50))
            }
            if !viewModel.hasFinishedInitialSeed {
                pendingUnreadRowCount = rowCount
            }
        }
        return openTarget(rowCount: rowCount)
    }

    /// The open decision for the feed as loaded now. Until the history page
    /// is in, the cache usually stops before the rows that are new, so an
    /// unread count can't be placed yet: open like a plain open (back where
    /// the reader left, or the bottom) and let `moveToLateFirstUnread` move
    /// once the page lands.
    private func openTarget(rowCount: Int) -> SessionOpenTarget {
        guard let session = viewModel.session else { return .bottom }
        return sessionOpenTarget(
            in: viewModel.feedItems,
            saved: SessionReadPositionStore.shared.position(for: session.sessionId),
            serverLastReadAt: session.lastReadAt,
            unreadRowCount: viewModel.hasFinishedInitialSeed ? rowCount : 0,
            excludingSender: viewModel.currentHumanActorIDRef
        )
    }

    /// Puts `anchorID`'s top at the top of the screen, or — restoring where
    /// the reader left — at `offset` from it.
    private func scrollToRow(_ anchorID: String, offset: CGFloat?, proxy: ScrollViewProxy) async {
        // Not at the bottom, before scrolling: the at-bottom re-pin would
        // otherwise drag the view back down as the lazy rows settle. A pin
        // already settling (a viewport resize as the screen appeared) stops too.
        isAtBottom = false
        visibleRows.isPinningToBottom = false
        // A jump into rows the lazy stack has never laid out lands on
        // estimated heights, short of the anchor. Each retry measures the
        // rows it passes, so repeat until the anchor is the top visible row.
        for _ in 0..<10 {
            proxy.scrollTo(anchorID, anchor: .top)
            try? await Task.sleep(for: .milliseconds(40))
            if topVisibleFeedID() == anchorID { break }
        }
        if let offset {
            await restoreOffset(of: anchorID, to: offset, proxy: proxy)
        }
        // A short session fits on screen: landing on its first unread row
        // is landing at the bottom, so no "jump to latest" button.
        isAtBottom = visibleRows.distanceFromBottom < nearBottomThreshold
    }

    /// The open didn't wait for the history page; now that it's here, go to
    /// the first unread row — if the reader hasn't started scrolling.
    private func moveToLateFirstUnread(proxy: ScrollViewProxy) async {
        let rowCount = pendingUnreadRowCount
        guard rowCount > 0 else { return }
        pendingUnreadRowCount = 0
        guard !hasScrolledSinceOpen,
              case .firstUnread(let anchorID) = openTarget(rowCount: rowCount) else { return }
        await scrollToRow(anchorID, offset: nil, proxy: proxy)
    }

    /// Belt for the blank screen: there are rows, yet none is on screen and
    /// the reader didn't put it there. Re-pin to the newest row.
    ///
    /// Covers every open placement, not only the bottom one. A restore or
    /// first-unread landing that came to rest on empty paper (the anchor's
    /// neighbours still on estimated heights) stayed blank — with the
    /// "jump to latest" button showing — until a finger moved the list.
    /// The newest row beats a blank screen.
    private func ensureRowsOnScreen(proxy: ScrollViewProxy) async {
        for _ in 0..<3 {
            try? await Task.sleep(for: .milliseconds(120))
            guard !viewModel.feedItems.isEmpty,
                  !isUserScrolling, !hasScrolledSinceOpen else { return }
            if hasFeedRowOnScreen() { return }
            if isAtBottom {
                proxy.scrollTo(Self.bottomID, anchor: .bottom)
            } else {
                pinToBottom(animated: false)
            }
        }
    }

    /// A feed row shows on screen. The visibility callback misses a row far
    /// taller than the screen (under 30% of it can show), so a rendered row
    /// that spans the viewport counts too.
    private func hasFeedRowOnScreen() -> Bool {
        let ids = visibleRows.ids
        if viewModel.feedItems.contains(where: { ids.contains($0.id) }) { return true }
        let viewport = visibleRows.viewportHeight
        guard viewport > 0 else { return false }
        return viewModel.feedItems.contains { item in
            guard let frame = visibleRows.frames[item.id], frame.height > viewport else { return false }
            return frame.minY < viewport && frame.maxY > 0
        }
    }

    /// Sits above the oldest loaded row while the server has more; reaching
    /// it loads the page before. `.task` also runs when the first frame
    /// shows, so a session too short to scroll still fills in.
    private var olderHistoryRow: some View {
        ProgressView()
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .accessibilityIdentifier("session.olderHistoryLoader")
            .task(id: isInitialFeedVisible) {
                guard isInitialFeedVisible else { return }
                await loadOlderHistoryKeepingPosition()
            }
    }

    /// Older rows go in above the reader; without re-anchoring, the content
    /// they were reading would slide down out of view.
    ///
    /// Keeps the top visible row exactly where it sits, not merely its top at
    /// the screen's top: that alignment moved the reader by up to a row's
    /// height on every page.
    private func loadOlderHistoryKeepingPosition() async {
        let countBefore = viewModel.feedItems.count
        await viewModel.loadOlderHistory(modelContext: modelContext)
        // Read where the reader is now, not before the fetch: they may have
        // kept scrolling while it was out. The new rows aren't laid out yet,
        // so the recorded frames are still the old layout's.
        guard viewModel.feedItems.count != countBefore, let proxy = scrollProxy,
              let anchor = topVisibleFeedID(), let frame = visibleRows.frames[anchor] else { return }
        let span = visibleRows.viewportHeight - frame.height
        // In the same update as the insert, so no frame shows the shift.
        if abs(span) > 1 {
            proxy.scrollTo(anchor, anchor: UnitPoint(x: 0.5, y: frame.minY / span))
        } else {
            proxy.scrollTo(anchor, anchor: .top)
        }
        // The rows around it settle their real heights afterwards.
        try? await Task.sleep(for: .milliseconds(40))
        await restoreOffset(of: anchor, to: frame.minY, proxy: proxy)
    }

    /// A push names a message; bring it into view. It may not be on screen
    /// yet: wait for the history seed, then page back (a few pages at most)
    /// until the row holding it is loaded.
    private func focusMessageFromPush() async {
        guard let sessionID = viewModel.session?.sessionId,
              let messageID = navigationRouter?.takeFocusMessage(for: sessionID) else { return }
        for _ in 0..<20 {
            if let rowID = viewModel.feedItems.feedItemID(containingServerMessageID: messageID) {
                isAtBottom = false
                await scrollUntilVisible(rowID, anchor: .center)
                highlightedFeedID = rowID
                try? await Task.sleep(for: .seconds(2))
                withAnimation(AMUXAnimation.fast) { highlightedFeedID = nil }
                return
            }
            // The top-of-feed loader may already be fetching the page before;
            // a second call would return at once, so wait for it instead.
            if !viewModel.hasFinishedInitialSeed || viewModel.isLoadingOlderHistory {
                try? await Task.sleep(for: .milliseconds(300))
            } else if viewModel.hasOlderHistory {
                await viewModel.loadOlderHistory(modelContext: modelContext)
            } else {
                return
            }
        }
    }

    /// Lazy rows far from the viewport have estimated heights, so one jump
    /// can land short; repeat until the row is on screen.
    private func scrollUntilVisible(_ id: String, anchor: UnitPoint) async {
        for _ in 0..<6 {
            scrollProxy?.scrollTo(id, anchor: anchor)
            try? await Task.sleep(for: .milliseconds(40))
            if visibleRows.ids.contains(id) { return }
        }
    }

    @ViewBuilder
    private var replyBar: some View {
        if let replyTarget {
            ReplyComposerBar(
                senderName: replySenderName(replyTarget),
                text: replyTarget.text ?? "",
                onCancel: { self.replyTarget = nil }
            )
        }
    }

    private func replySenderName(_ event: AgentEvent) -> String {
        guard let sender = event.senderActorID, !sender.isEmpty else {
            return String(localized: "Agent")
        }
        if sender == viewModel.currentHumanActorIDRef { return String(localized: "yourself") }
        return cachedActorMap.displayName(for: sender) ?? agentDisplayName(for: sender)
    }

    // MARK: - Multi-select

    @ViewBuilder
    private func selectableRow<Row: View>(_ item: FeedItem, @ViewBuilder row: () -> Row) -> some View {
        if isSelecting, item.selectableEvent != nil {
            HStack(spacing: 0) {
                SelectionCheck(isSelected: selectedFeedIDs.contains(item.id))
                row().allowsHitTesting(false)
            }
            .contentShape(Rectangle())
            .onTapGesture { toggleSelection(item.id) }
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("selection.row")
        } else {
            row()
        }
    }

    private func beginSelection(with id: String) {
        Haptics.selection()
        composerFocused = false
        replyTarget = nil
        selectedFeedIDs = [id]
        isSelecting = true
    }

    private func toggleSelection(_ id: String) {
        Haptics.selection()
        if selectedFeedIDs.contains(id) { selectedFeedIDs.remove(id) } else { selectedFeedIDs.insert(id) }
    }

    private func endSelection() {
        isSelecting = false
        selectedFeedIDs = []
    }

    /// Selected messages in transcript order, each with who sent it.
    private var selectedMessages: [(sender: String, text: String, event: AgentEvent)] {
        viewModel.feedItems.compactMap { item in
            guard selectedFeedIDs.contains(item.id), let event = item.selectableEvent else { return nil }
            let sender: String
            if case .completedTurn(_, let agentID, _, _) = item {
                sender = agentDisplayName(for: agentID)
            } else if let id = event.senderActorID, !id.isEmpty, id != viewModel.currentHumanActorIDRef {
                sender = cachedActorMap.displayName(for: id) ?? String(id.prefix(8))
            } else {
                // Named, not "Me": a forwarded transcript is read by others.
                sender = viewModel.currentHumanActorIDRef.flatMap { cachedActorMap.displayName(for: $0) }
                    ?? String(localized: "Me")
            }
            return (sender, event.text ?? "", event)
        }
    }

    private var canDeleteSelection: Bool {
        let messages = selectedMessages
        return !messages.isEmpty && messages.allSatisfy { canModifyMessage($0.event) }
    }

    private func copySelection() {
        UIPasteboard.general.string = MessageTranscript.compose(selectedMessages.map { ($0.sender, $0.text) })
        Haptics.success()
        endSelection()
    }

    private func forwardSelection(to target: Session) {
        let title = viewModel.session?.title ?? ""
        let text = MessageTranscript.compose(
            selectedMessages.map { ($0.sender, $0.text) },
            header: title.isEmpty ? String(localized: "Forwarded messages") : String(localized: "Forwarded from \(title)")
        )
        endSelection()
        Task {
            do {
                try await viewModel.forward(text, toSessionID: target.sessionId)
                Haptics.success()
            } catch {
                forwardError = error.localizedDescription
            }
        }
    }

    private func deleteSelection() {
        let ids = selectedMessages.compactMap { $0.event.supabaseMessageId }
        endSelection()
        Task {
            for id in ids { await viewModel.deleteUserMessage(supabaseMessageID: id) }
        }
    }

    /// Quoting needs the message's persisted id; a bubble still in the
    /// outbox has none yet, so it offers no Reply.
    private func replyAction(for event: AgentEvent) -> (() -> Void)? {
        guard let id = event.supabaseMessageId, !id.isEmpty else { return nil }
        return {
            Haptics.selection()
            replyTarget = event
            composerFocused = true
        }
    }

    private func topVisibleFeedID() -> String? {
        viewModel.feedItems.first { visibleRows.ids.contains($0.id) }?.id
    }

    /// Puts `id`'s top `offset` points below the viewport's top (it is
    /// already on screen). `scrollTo` only aligns unit points: the row's
    /// point at `u` of its height lands on the viewport's point at `u` of its
    /// height, so its top lands at `u * (viewport - row)`; solve for `u`.
    /// Measured again after each step, since the rows around it settle.
    ///
    /// A row taller than the screen (negative span) only aligns for `u` in
    /// 0...1 — its top between flush and its bottom at the screen's bottom.
    /// Outside that `scrollTo` overshot, so the restored position crept up
    /// by hundreds of points on every reopen; clamp to the nearest end.
    private func restoreOffset(of id: String, to offset: CGFloat, proxy: ScrollViewProxy) async {
        for _ in 0..<3 {
            guard let frame = visibleRows.frames[id] else { return }
            let span = visibleRows.viewportHeight - frame.height
            guard abs(span) > 1 else { return }
            let unit = span < 0 ? min(max(offset / span, 0), 1) : offset / span
            guard abs(frame.minY - unit * span) > 2 else { return }
            proxy.scrollTo(id, anchor: UnitPoint(x: 0.5, y: unit))
            try? await Task.sleep(for: .milliseconds(40))
        }
    }

    /// Raises the visit's high-water mark to the newest row on screen — or
    /// to the newest row at all while the reader is at the bottom.
    private func noteSeenRows() {
        let items = viewModel.feedItems
        let seen = isAtBottom
            ? items.last(where: { $0.markerDate != nil })?.markerDate
            : items.lazy.filter { visibleRows.ids.contains($0.id) }.compactMap(\.markerDate).max()
        guard let seen else { return }
        visibleRows.maxSeenAt = max(seen, visibleRows.maxSeenAt ?? seen)
    }

    /// Records how far the reader got and where they were. Called whenever
    /// the screen goes away.
    private func saveReadPosition() {
        guard isInitialFeedVisible, let sessionID = viewModel.session?.sessionId else { return }
        noteSeenRows()
        let store = SessionReadPositionStore.shared
        let previous = store.position(for: sessionID)?.lastSeenAt
        // Scrolling back up to reread must not un-read what came after.
        guard let lastSeenAt = [visibleRows.maxSeenAt, previous].compactMap({ $0 }).max() else { return }
        let anchor = isAtBottom ? nil : topVisibleFeedID()
        store.save(
            SessionReadPosition(
                lastSeenAt: lastSeenAt,
                anchorItemID: anchor,
                anchorOffset: anchor.flatMap { visibleRows.frames[$0] }.map { Double($0.minY) }
            ),
            for: sessionID
        )
    }

    @ViewBuilder
    private var jumpToBottomOverlay: some View {
        if !isAtBottom, isInitialFeedVisible {
            JumpToBottomButton(unseenCount: unseenCount) {
                pinToBottom(animated: true)
            }
            .padding(.trailing, 16)
            .padding(.bottom, 12)
            .transition(.opacity.combined(with: .scale(scale: 0.9)))
        }
    }

    /// …plus everything that reacts to the view or the session changing.
    private var liveSessionSurface: some View {
        sessionSurface
        .onChange(of: isAtBottom) { _, atBottom in
            if atBottom {
                unseenCount = 0
                if isInitialFeedVisible { noteSeenRows() }
            }
        }
        .onAppear {
            if let sid = viewModel.session?.sessionId {
                CurrentSessionFocus.sessionID = sid
            }
        }
        .onAppear {
            considerAutoOpeningPlans(count: viewModel.activePlanSnapshots.count)
        }
        .onChange(of: viewModel.activePlanSnapshots.count) { _, newCount in
            considerAutoOpeningPlans(count: newCount)
        }
        .onDisappear {
            // Drop the keyboard with the screen so it doesn't outlive the
            // pop and leave the list laid out around it.
            composerFocused = false
            if let sid = viewModel.session?.sessionId,
               CurrentSessionFocus.sessionID == sid {
                CurrentSessionFocus.sessionID = nil
            }
            // Everything that landed while the screen was up has been seen.
            // Without this the list shows those messages as unread on the
            // way back (the open-time marker is older than them).
            viewModel.markSessionViewed()
        }
        // Keep Plans as an overlay, not a top safe-area inset. Changing the
        // inset resizes ScrollView's viewport and makes the message list jump
        // when the toolbar button toggles the panel.
        .overlay(alignment: .top) {
            if isPlansPanelPresented {
                let snapshots = viewModel.activePlanSnapshots
                if !snapshots.isEmpty {
                    SessionPlansPanelView(
                        snapshots: snapshots,
                        pageIndex: $plansPageIndex
                    )
                }
            }
        }
        .safeAreaInset(edge: .bottom) { bottomBar }
        // `willChangeFrame` rather than `willShow`: with a hardware keyboard
        // attached the shortcut bar is already shown, so toggling the software
        // keyboard on only changes the frame and `willShow` never arrives. A
        // dismissal posts a change-frame too, carrying the off-screen frame,
        // but `willHide` follows it and settles the value at zero.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
            setKeyboardInset(frame?.height ?? 0, note: note)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { note in
            setKeyboardInset(0, note: note)
        }
    }

    /// Moves the composer's bottom gap in step with the keyboard, over the
    /// keyboard's own duration, so the bar rides it instead of the padding
    /// snapping a beat ahead.
    private func setKeyboardInset(_ value: CGFloat, note: Notification) {
        guard value != keyboardInset else { return }
        let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0
        if duration > 0 {
            withAnimation(.smooth(duration: duration)) { keyboardInset = value }
        } else {
            keyboardInset = value
        }
    }

    /// M2: how often the whole screen's body runs. Each run during a turn is
    /// counted against it; between turns only the signpost fires.
    private func recordBodyEvaluation() {
        ChatMetrics.event("session_detail_body")
        ChatMetrics.shared.add(.turnRender, key: viewModel.session?.sessionId ?? "", "body_evals", 1)
    }

    /// A reply finished; a send failed; something new landed below while
    /// reading further up.
    private var liveSessionSurfaceWithFeedback: some View {
        liveSessionSurface
            .sensoryFeedback(.success, trigger: viewModel.completedTurnCount)
            .sensoryFeedback(trigger: viewModel.sendErrorMessage) { _, new in new == nil ? nil : .error }
            .sensoryFeedback(trigger: unseenCount) { old, new in new > old ? .selection : nil }
    }

    public var body: some View {
        let _ = recordBodyEvaluation()
        liveSessionSurfaceWithFeedback
        .sheet(isPresented: $isMemberSheetPresented) {
            SessionMemberSheet(
                humans: viewModel.memberSheetHumans.map { h in
                    SessionMemberSheet.HumanRow(
                        id: h.id,
                        displayName: h.displayName,
                        isOnline: h.isOnline,
                        canRemove: h.canRemove
                    )
                },
                agents: viewModel.memberSheetAgents.map { row in
                    SessionMemberSheet.AgentRow(
                        id: row.id,
                        displayName: row.displayName,
                        workspacePath: row.workspacePath,
                        agentType: row.agentType,
                        lifecycleState: AgentChipBar.LifecycleChipState.fromCore(row.lifecycleState),
                        availableModels: row.availableModels,
                        currentModel: row.currentModel
                    )
                },
                onRemoveHuman: { viewModel.removeHuman($0) },
                onRestartAgent: { viewModel.restartAgent(forAgent: $0) },
                onChangeModel: { viewModel.setModel(forAgent: $0, model: $1) },
                onRemoveAgent: { viewModel.removeAgent($0) },
                onAddAgent: { isAddAgentSheetPresented = true },
                onAddMember: { isAddMemberSheetPresented = true }
            )
            .task { await viewModel.refreshMemberSheet() }
            .alert("Couldn't remove", isPresented: Binding(
                get: { viewModel.memberSheetErrorMessage != nil },
                set: { if !$0 { viewModel.memberSheetErrorMessage = nil } }
            )) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(viewModel.memberSheetErrorMessage ?? "")
            }
            .sheet(isPresented: $isAddAgentSheetPresented) {
                AddAgentSheet(
                    candidates: viewModel.candidatesForAddAgent(),
                    teamID: viewModel.teamIDRef,
                    workspacesRepository: workspacesRepository,
                    agentPresenceStore: agentPresenceStore,
                    permissionMode: viewModel.displayedPermissionMode
                ) { selection in
                    Task {
                        await viewModel.addAgent(
                            actorID: selection.actorID,
                            workspaceID: selection.workspaceID,
                            worktreePath: selection.workspacePath,
                            agentType: selection.agentType.asAmuxAgentType,
                            modelID: selection.modelID,
                            permissionMode: selection.permissionMode
                        )
                    }
                }
            }
            .sheet(isPresented: $isAddMemberSheetPresented) {
                AddMemberSheet(
                    excludedActorIDs: viewModel.existingParticipantActorIDs,
                    accessibleAgentIDs: Set(connectedAgentsStore?.agents.map(\.id) ?? []),
                    currentActorID: viewModel.currentHumanActorIDRef,
                    actorStore: actorStore,
                    agentPresenceStore: agentPresenceStore
                ) { humanActorIDs in
                    Task { await viewModel.addMembers(humanActorIDs) }
                }
            }
        }
        .sheet(item: $editingEvent) { event in
            EditMessageSheet(initialText: event.text ?? "") { newContent in
                guard let messageID = event.supabaseMessageId else { return }
                Task {
                    await viewModel.editUserMessage(
                        supabaseMessageID: messageID,
                        newContent: newContent
                    )
                }
            }
        }
        .confirmationDialog(
            "Delete \(selectedFeedIDs.count) messages?",
            isPresented: $isBatchDeleteConfirming,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) { deleteSelection() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The messages are removed for everyone in this session.")
        }
        .sheet(isPresented: $isForwardPickerPresented) {
            ForwardSessionPicker(
                teamID: viewModel.teamIDRef,
                excludingSessionID: viewModel.session?.sessionId ?? "",
                onPick: forwardSelection(to:)
            )
        }
        .alert(
            "Couldn't forward",
            isPresented: Binding(get: { forwardError != nil }, set: { if !$0 { forwardError = nil } }),
            presenting: forwardError
        ) { _ in
            Button("OK", role: .cancel) {}
        } message: { Text($0) }
        .confirmationDialog(
            "Delete this message?",
            isPresented: Binding(
                get: { pendingDeleteEvent != nil },
                set: { if !$0 { pendingDeleteEvent = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingDeleteEvent
        ) { event in
            Button("Delete", role: .destructive) {
                guard let messageID = event.supabaseMessageId else { return }
                Task {
                    await viewModel.deleteUserMessage(supabaseMessageID: messageID)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("The message is removed for everyone in this session.")
        }
        .task {
            // Hand the VM the app-wide outbox sender once the modelContext
            // (and its container) is available. ContentView starts it after
            // sign-in; `start` is idempotent, so this only covers a screen
            // that got here first.
            if viewModel.outboxSender == nil, let svc = pendingTeamcluService {
                viewModel.outboxSender = OutboxSender.appWide(
                    teamclu: svc,
                    modelContainer: modelContext.container
                )
            }
            await viewModel.outboxSender?.start()
            viewModel.start(modelContext: modelContext)
            // The pending-approval hook below may have fired before the
            // session was set; apply what the attachments already carry.
            viewModel.restorePendingPermissions(from: sessionAttachments, modelContext: modelContext)
            // Pick up where the user left off; never clobber what they have
            // already typed since the view appeared.
            if promptText.isEmpty, let sessionID = viewModel.session?.sessionId {
                promptText = SessionDraftStore.shared.draft(for: sessionID)
            }
            if let sessionID = viewModel.session?.sessionId {
                hitchMonitor.start(key: sessionID)
            }
            if let sessionID = viewModel.session?.sessionId {
                // start() just marked the session read; its pushes are stale.
                Task { await AppIconBadge.clearDeliveredNotifications(forSession: sessionID) }
            }
            #if DEBUG
            // Perf UI tests: stream a scripted turn into a fixture session
            // once its feed is up, to measure M2 without a daemon. Not behind
            // the member / feedback fetches below: for a local-only fixture
            // those fail, and how long that takes must not gate the replay.
            if UserDefaults.standard.bool(forKey: "AMUXPerfReplay"),
               let sessionID = viewModel.session?.sessionId,
               PerfFixtures.isFixture(sessionID) {
                Task {
                    try? await Task.sleep(for: .seconds(1))
                    await viewModel._replayPerfTurn()
                }
            }
#endif
            await viewModel.refreshMemberSheet()
            await viewModel.loadFeedback()
        }
        .onChange(of: attachmentStateKey) { _, _ in
            // An attachment for this session changed lifecycle (attached →
            // running → idle → detached). Re-shape the member sheet so the
            // row dot colour and the model list track it.
            Task { await viewModel.refreshMemberSheet() }
        }
        .onChange(of: pendingPermissionsKey, initial: true) { _, _ in
            // An agent is waiting on an approval this device never saw live.
            viewModel.restorePendingPermissions(from: sessionAttachments, modelContext: modelContext)
        }
        .onChange(of: viewModel.isStreaming) { _, newValue in
            // First ACP event arrived — the agent is definitely up even if
            // the attachment's status field hasn't propagated through
            // @Observable yet (a known limitation: SwiftData mutations don't
            // re-evaluate computed nested optionals). Refresh so the chip
            // flips spawning → active
            // and the member sheet row's "loading" turns into the
            // current model picker.
            if newValue {
                Task { await viewModel.refreshMemberSheetForTurnStart() }
            }
        }
        .onChange(of: viewModel.isActive) { _, newValue in
            // isActive covers thinking + tool_use windows ahead of any
            // raw text output. Refresh on the rising edge too so the
            // chip's stop icon appears as soon as the agent starts
            // working, not only when text begins streaming.
            if newValue {
                Task { await viewModel.refreshMemberSheetForTurnStart() }
            }
        }
        // Not on `isAgentWorking`: it rises at the send tap, before the
        // agent is up, so its refresh showed nothing the next one wouldn't.
        .onChange(of: promptText) { _, text in
            // Every keystroke, so a kill or crash keeps it too. Sending
            // empties the composer, which clears the draft.
            if let sessionID = viewModel.session?.sessionId {
                SessionDraftStore.shared.setDraft(text, for: sessionID)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // The streaming buffer lives in `streamingTextByAgent`,
            // which is in-memory only. If iOS reclaims the suspended
            // process, that partial text vanishes — and on cold relaunch
            // the resume path has nothing to hydrate from. Snapshot it
            // to SwiftData on background so the cold-launch hydrate
            // picks it up; on the common case where the process
            // survives, the foreground hook deletes the snapshot so it
            // doesn't double-render alongside the still-live buffer.
            // MQTT reconnect is owned by `ContentView`'s own scenePhase
            // observer.
            switch phase {
            case .background:
                viewModel.flushStreamingForBackground()
            case .active:
                viewModel.discardBackgroundSnapshot()
                // Back from the background onto this screen: what arrived
                // meanwhile is on screen now.
                if let sid = viewModel.session?.sessionId,
                   CurrentSessionFocus.sessionID == sid {
                    viewModel.markSessionViewed()
                }
            case .inactive:
                break
            @unknown default:
                break
            }
        }
        .onDisappear {
            // Covered or gone: its frames are no longer this screen's.
            // `.task` restarts it when the view shows again.
            hitchMonitor.stop()
            saveReadPosition()
            // Do NOT call viewModel.stop() here. SwiftUI fires this hook
            // both when this view is being popped out of the nav stack
            // (true exit) AND when a destination is pushed on top of it
            // (we're still in the back-stack). The two are indistinguishable
            // at this hook, but the cost of treating "push" as "exit" is
            // brutal: cancelling the MQTT task drops every ACP envelope
            // that arrives while StreamingDetailView (or any destination)
            // is on top, so the live-stream view freezes on whatever
            // events it had at push time and the bubbles only appear after
            // popping back triggers incremental sync replay.
            //
            // Lifetime is now owned by the VM itself: its `deinit`
            // cancels the task, which fires when the owning view (the
            // ancestor that holds the VM via @State / @Bindable) drops
            // its last reference. The task captures `self` weakly so
            // the retain cycle that would otherwise prevent deinit is
            // broken.
        }
    }

    private var resolvedModelId: String? {
        // Per-agent model selection is owned by AgentsSheet via
        // viewModel.setModel(forAgent:model:), so there's no session-level
        // override on the view. Report the model of the agent this send will
        // actually reach; nil when no agent is attached (the session is cold
        // and the daemon will pick on spawn).
        guard let current = viewModel.currentModelForSendTarget, !current.isEmpty else { return nil }
        return current
    }

    /// Change-detection key over this session's attachments, read from the
    /// `@Query` — a handful of rows, no fetch.
    private var pendingPermissionsKey: String {
        sessionAttachments
            .sorted(by: { $0.id < $1.id })
            .map { "\($0.id):\($0.pendingPermissionsJSON)" }
            .joined(separator: "|")
    }

    private var attachmentStateKey: String {
        sessionAttachments
            .sorted(by: { $0.id < $1.id })
            .map { "\($0.id):\($0.lifecycle):\($0.status):\($0.currentModel ?? "")" }
            .joined(separator: "|")
    }

    private func considerAutoOpeningPlans(count: Int) {
        if count > 0 && !hasAutoOpenedPlans {
            hasAutoOpenedPlans = true
            if let saved = savedPlansPanelState() {
                withAnimation(AMUXAnimation.fast) {
                    isPlansPanelPresented = saved
                }
            } else {
                withAnimation(AMUXAnimation.fast) {
                    isPlansPanelPresented = true
                }
            }
        }
        if count == 0 && isPlansPanelPresented {
            withAnimation(AMUXAnimation.fast) {
                isPlansPanelPresented = false
            }
        }
    }

    private func plansPanelDefaultsKey() -> String? {
        guard let sid = viewModel.session?.sessionId, !sid.isEmpty else { return nil }
        return "session.plansPanelOpen.\(sid)"
    }

    private func savedPlansPanelState() -> Bool? {
        guard let key = plansPanelDefaultsKey(),
              UserDefaults.standard.object(forKey: key) != nil else { return nil }
        return UserDefaults.standard.bool(forKey: key)
    }

    private func persistPlansPanelState(_ open: Bool) {
        guard let key = plansPanelDefaultsKey() else { return }
        UserDefaults.standard.set(open, forKey: key)
    }

    /// Resolve an agent actor id to a member-sheet display name. Falls
    /// back to a truncated id so an unmapped sender still has a label.
    /// Who a row is from, for the avatar column. Agent turns are always the
    /// agent's; a message is the signed-in user's when its sender is.
    private func feedSender(
        for item: FeedItem,
        actorsByID: [String: CachedActor],
        me: String?
    ) -> FeedSender? {
        guard let id = item.senderActorID else { return nil }
        let actor = actorsByID[id]
        let isTurn: Bool
        switch item {
        case .completedTurn, .activeStream: isTurn = true
        default: isTurn = false
        }
        return FeedSender(
            actorID: id,
            displayName: isTurn ? agentDisplayName(for: id) : (actor?.displayName ?? ""),
            isAgent: isTurn || actor?.isAgent == true,
            avatarURL: actor?.avatarURL,
            isCurrentUser: !isTurn && (id.isEmpty || id == me)
        )
    }

    private func agentDisplayName(for agentID: String) -> String {
        viewModel.memberSheetAgents.first(where: { $0.id == agentID })?.displayName
            ?? String(agentID.prefix(8))
    }

    /// Tracks what the keyboard covers, and follows the bottom of the
    /// transcript whenever it grows.
    ///
    /// The keyboard takes roughly half the screen and the composer rides up
    /// with it, over whatever was at the bottom of the feed. Push the feed up
    /// to match — but only for someone who was already reading the newest
    /// message. Someone parked in the middle of the history is browsing, and
    /// yanking them to the bottom because they tapped the field would lose
    /// their place.
    static let bottomID = "session-detail-bottom"

    /// Takes the reader to the newest message and keeps them there until the
    /// lazy rows on the way have settled their heights.
    ///
    /// The jump aims at estimated heights. Rows it passes render shorter or
    /// taller, so where it lands drifts; and an animated scroll over a long
    /// distance used to clear `isAtBottom` on its way down, so the content's
    /// late height changes went unpinned and the view came to rest past the
    /// end — blank until the reader dragged. Here the at-bottom intent holds
    /// for the whole jump, long jumps don't animate, and the bottom is
    /// re-pinned until the distance holds at zero.
    @MainActor
    private func pinToBottom(animated: Bool) {
        isAtBottom = true
        unseenCount = 0
        visibleRows.isPinningToBottom = true
        visibleRows.pinGeneration += 1
        let generation = visibleRows.pinGeneration
        Task { @MainActor in
            // One turn of the loop so a resize that triggered this has
            // finished laying out; scrolling into the old geometry lands short.
            await Task.yield()
            let rows = visibleRows
            let far = rows.distanceFromBottom > rows.viewportHeight * 2
            if animated, !far {
                withAnimation(AMUXAnimation.fast) {
                    scrollProxy?.scrollTo(Self.bottomID, anchor: .bottom)
                }
            } else {
                scrollProxy?.scrollTo(Self.bottomID, anchor: .bottom)
            }
            var settled = 0
            for _ in 0..<30 where settled < 3 {
                try? await Task.sleep(for: .milliseconds(50))
                guard rows.pinGeneration == generation, rows.isPinningToBottom, isAtBottom else { return }
                if rows.isAnimating { continue }
                if !rows.overflows || abs(rows.distanceFromBottom) <= 1 {
                    settled += 1
                    continue
                }
                settled = 0
                scrollProxy?.scrollTo(Self.bottomID, anchor: .bottom)
            }
            if rows.pinGeneration == generation { rows.isPinningToBottom = false }
        }
    }

    @ViewBuilder
    private func feedItemRow(
        _ item: FeedItem,
        actorMap: CachedActorMap,
        attachmentsByActor: [String: AgentAttachment]
    ) -> some View {
        switch item {
        case .userMessage(let event), .permission(let event), .todo(let event), .error(let event):
            EventBubbleView(
                event: event,
                runtime: attachmentsByActor[event.senderActorID ?? ""],
                onGrant: { id, agentID in Task { try? await viewModel.grantPermission(requestId: id, agentActorID: agentID) } },
                onDeny: { id, agentID in Task { try? await viewModel.denyPermission(requestId: id, agentActorID: agentID) } },
                onGrantOption: { id, optionID, agentID in
                    Task { try? await viewModel.grantPermission(requestId: id, agentActorID: agentID, optionID: optionID) }
                },
                permissionOptions: { viewModel.permissionOptions(for: $0) },
                onRetryOutbox: { msgID in
                    if let sender = viewModel.outboxSender {
                        Task { await sender.retry(messageID: msgID) }
                    }
                },
                actorMap: actorMap,
                onEdit: canModifyMessage(event) ? { editingEvent = event } : nil,
                onDelete: canModifyMessage(event) ? { pendingDeleteEvent = event } : nil,
                replyQuote: viewModel.replyQuote(for: event),
                onTapQuote: {
                    guard let quote = viewModel.replyQuote(for: event),
                          let targetID = viewModel.feedItemID(forSupabaseMessageID: quote.messageID)
                    else { return }
                    withAnimation { scrollProxy?.scrollTo(targetID, anchor: .center) }
                },
                onReply: replyAction(for: event),
                onSelect: { beginSelection(with: item.id) }
            )
        case .activeStream(_, let agentID, let runtimeEvents):
            // NavigationLink(destination:) instead of value-based push
            // because the parent NavigationStack uses a `[String]`-typed
            // path (SessionsHome) — value-based pushes of
            // `TurnRoute` would be silently dropped by SwiftUI when the
            // type doesn't match the path's element type.
            //
            // Between send-tap and the first ACP delta/event the row is
            // surfaced by `markAgentWorking()` priming `streamingAgentSet`,
            // with no runtime events and no live text yet: the phase is
            // `.pending` (typing dots). See `ActiveStreamPhase`.
            NavigationLink(
                destination: StreamingDetailView(
                    route: TurnRoute(agentID: agentID, frozenTurnID: nil),
                    viewModel: viewModel
                )
            ) {
                ActiveStreamRow(
                    viewModel: viewModel,
                    agentID: agentID,
                    agentName: agentDisplayName(for: agentID),
                    runtime: attachmentsByActor[agentID],
                    runtimeEvents: runtimeEvents
                )
            }
            .buttonStyle(.plain)
        case .completedTurn(let id, let agentID, let final, let runtimeEvents):
            CompletedTurnBubbleView(
                finalEvent: final,
                runtime: attachmentsByActor[agentID],
                agentName: agentDisplayName(for: agentID),
                feedbackKind: final.supabaseMessageId.flatMap { viewModel.feedbackByMessageID[$0] },
                onFeedback: final.supabaseMessageId.map { messageID in
                    { kind in Task { await viewModel.setFeedback(messageID: messageID, kind: kind) } }
                },
                onReply: replyAction(for: final),
                onRegenerate: viewModel.promptForRegeneration(turnItemID: id) == nil ? nil : {
                    Haptics.tap()
                    pinToBottom(animated: true)
                    Task { try? await viewModel.regenerate(turnItemID: id, agentID: agentID, modelContext: modelContext) }
                },
                onSelect: { beginSelection(with: id) },
                attachments: turnAttachments(final: final, runtimeEvents: runtimeEvents),
                detailIcon: {
                    // Always offer the detail entry point — even text-only
                    // turns benefit from giving the user access to the
                    // turn's daemon-recorded trace (model, timing, future
                    // tool calls if requestTurnHistory finds them).
                    //
                    // Pebble-filled capsule with cinnabar label so the
                    // affordance reads as a button rather than decoration.
                    // Previous 13pt secondary glyph was easy to miss; the
                    // bubble shows only the final reply text now, so the
                    // turn's thinking + tool calls only surface here.
                    NavigationLink(
                        destination: StreamingDetailView(
                            route: TurnRoute(agentID: agentID, frozenTurnID: id),
                            viewModel: viewModel
                        )
                    ) {
                        HStack(spacing: 3) {
                            Image(systemName: "list.bullet.indent")
                                .font(.system(size: 10, weight: .semibold))
                            Text("Process")
                                .font(.system(size: 11, weight: .medium))
                        }
                        .foregroundStyle(Color.amux.cinnabar)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            Capsule()
                                .fill(Color.amux.pebble.opacity(0.85))
                                .overlay(
                                    Capsule().stroke(Color.amux.hairline, lineWidth: 0.5)
                                )
                        )
                        .padding(6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("View process")
                }
            )
        }
    }

    /// Every file the turn produced, in event order, each listed once — the
    /// same identity rule the process page uses, since a multi-segment turn
    /// can repeat one attachment across its reply rows.
    private func turnAttachments(final: AgentEvent, runtimeEvents: [AgentEvent]) -> [MessageAttachment] {
        var seen = Set<String>()
        return (runtimeEvents + [final])
            .flatMap(\.attachments)
            .filter { seen.insert($0.identity).inserted }
    }

    /// Edit/delete are offered only for the signed-in user's own prompts
    /// that have already landed in the backend — `supabaseMessageId` is the
    /// PATCH/DELETE routing key, so a still-in-outbox bubble (nil id) has
    /// nothing to mutate remotely yet. Agent replies and system rows never
    /// qualify (eventType gate).
    private func canModifyMessage(_ event: AgentEvent) -> Bool {
        guard event.eventType == "user_prompt",
              event.supabaseMessageId != nil,
              let sender = event.senderActorID, !sender.isEmpty,
              let me = viewModel.currentHumanActorIDRef, !me.isEmpty
        else { return false }
        return sender == me
    }

    private func mentionTargets() -> [MentionTarget] {
        let members = viewModel.memberSheetHumans.map { h in
            MentionTarget(id: h.id, displayName: h.displayName, subtitle: "Member", kind: .member)
        }
        let agents = viewModel.memberSheetAgents.map { a in
            // Subtitle shows the agent type only. The chip bar above the
            // composer carries the live lifecycle state, which arrives on the
            // actor retain; repeating it here would show a value captured at
            // sheet-open time and go stale within seconds.
            MentionTarget(id: a.id, displayName: a.displayName, subtitle: a.agentType, kind: .agent)
        }
        return agents + members
    }
}

// MARK: - Active-stream row

/// The feed's in-progress card for one agent. Its own view so the ~10 Hz
/// `streamingTextByAgent` mirror invalidates only this card: read from the
/// transcript's row builder, that dependency landed on `SessionDetailView`
/// itself and rebuilt every visible row, toolbar and composer per flush.
private struct ActiveStreamRow: View {
    let viewModel: SessionDetailViewModel
    let agentID: String
    let agentName: String
    let runtime: AgentAttachment?
    let runtimeEvents: [AgentEvent]

    @State private var confirmingStop = false

    var body: some View {
        let interrupting = viewModel.interruptPendingAgents.contains(agentID)
        ActiveStreamCardView(
            agentName: agentName,
            modelName: AgentAttachment.modelDisplayName(
                for: viewModel.streamingModelByAgent[agentID], via: runtime
            ),
            phase: ActiveStreamPhase.resolve(
                liveText: viewModel.streamingTextByAgent[agentID] ?? "",
                events: runtimeEvents
            ),
            startedAt: runtimeEvents.first?.timestamp,
            onStop: interrupting ? nil : { confirmingStop = true }
        )
        // Same confirmation as the composer's agent chip: an interrupt
        // throws away the reply in progress.
        .alert("Interrupt \(agentName)?", isPresented: $confirmingStop) {
            Button("Cancel", role: .cancel) {}
            Button("Interrupt", role: .destructive) {
                viewModel.interruptAgent(agentID)
            }
        } message: {
            Text("Stop \(agentName)'s current response. The message it was working on won't be saved.")
        }
    }
}

// MARK: - OpenCode question dock

private struct AcpQuestionCard: View {
    let pending: PendingAcpQuestion
    let onSubmit: ([[String]]) async throws -> Void
    let onSkip: () async throws -> Void

    @State private var page = 0
    @State private var selected: [String: Set<String>] = [:]
    @State private var customAnswers: [String: String] = [:]
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    private var prompt: AcpQuestionPrompt { pending.questions[page] }

    private var currentAnswers: [String] {
        let custom = customAnswers[prompt.id, default: ""]
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !custom.isEmpty { return [custom] }
        return Array(selected[prompt.id, default: []]).sorted()
    }

    private var canContinue: Bool {
        !isSubmitting && !currentAnswers.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(prompt.header.isEmpty ? "Question" : prompt.header)
                    .font(.headline)
                    .foregroundStyle(Color.amux.onyx)
                Spacer()
                if pending.questions.count > 1 {
                    Button { page = max(0, page - 1) } label: {
                        Image(systemName: "chevron.left")
                    }
                    .disabled(page == 0 || isSubmitting)
                    Text("\(page + 1) of \(pending.questions.count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Color.amux.slate)
                    Button { page = min(pending.questions.count - 1, page + 1) } label: {
                        Image(systemName: "chevron.right")
                    }
                    .disabled(page == pending.questions.count - 1 || isSubmitting)
                }
            }

            Text(prompt.question)
                .font(.subheadline)
                .foregroundStyle(Color.amux.basalt)

            VStack(spacing: 4) {
                ForEach(Array(prompt.options.enumerated()), id: \.element.id) { index, option in
                    let isSelected = selected[prompt.id, default: []].contains(option.label)
                    Button {
                        toggle(option.label)
                    } label: {
                        HStack(spacing: 10) {
                            Text("\(index + 1).")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color.amux.slate)
                                .frame(width: 22, alignment: .leading)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.label)
                                    .font(.subheadline.weight(.semibold))
                                if !option.description.isEmpty {
                                    Text(option.description)
                                        .font(.caption)
                                        .foregroundStyle(Color.amux.slate)
                                }
                            }
                            Spacer()
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(Color.amux.cinnabar)
                            }
                        }
                        .foregroundStyle(Color.amux.onyx)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(isSelected ? Color.amux.pebble : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isSubmitting)
                }
            }

            HStack(spacing: 10) {
                TextField(
                    prompt.options.isEmpty ? "Type your answer…" : "Or type a custom answer…",
                    text: Binding(
                        get: { customAnswers[prompt.id, default: ""] },
                        set: { customAnswers[prompt.id] = $0 }
                    )
                )
                .textFieldStyle(.plain)
                .font(.subheadline)
                .disabled(isSubmitting)

                Button("Skip") {
                    submitSkip()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(Color.amux.slate)
                .disabled(isSubmitting)

                Button(page == pending.questions.count - 1 ? "Submit" : "Continue") {
                    continueOrSubmit()
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color.amux.paper)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Color.amux.onyx.opacity(canContinue ? 1 : 0.35), in: Capsule())
                .disabled(!canContinue)
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(Color.amux.cinnabarDeep)
            }
        }
        .padding(14)
        .background(Color.amux.paper, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(Color.amux.hairline, lineWidth: 0.5)
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.amux.mist)
        .accessibilityIdentifier("session.questionCard")
    }

    private func toggle(_ label: String) {
        customAnswers[prompt.id] = ""
        if prompt.allowsMultiple {
            if selected[prompt.id, default: []].contains(label) {
                selected[prompt.id]?.remove(label)
            } else {
                selected[prompt.id, default: []].insert(label)
            }
        } else {
            selected[prompt.id] = [label]
        }
    }

    private func continueOrSubmit() {
        guard canContinue else { return }
        if page < pending.questions.count - 1 {
            page += 1
            return
        }
        let answers = pending.questions.map { question -> [String] in
            let custom = customAnswers[question.id, default: ""]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return custom.isEmpty ? Array(selected[question.id, default: []]).sorted() : [custom]
        }
        guard answers.allSatisfy({ !$0.isEmpty }) else {
            errorMessage = String(localized: "Answer each question before submitting.")
            return
        }
        isSubmitting = true
        Task {
            do {
                try await onSubmit(answers)
            } catch {
                errorMessage = error.localizedDescription
                isSubmitting = false
            }
        }
    }

    private func submitSkip() {
        isSubmitting = true
        Task {
            do {
                try await onSkip()
            } catch {
                errorMessage = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}

// MARK: - EditMessageSheet
//
// Minimal Hai editor for rewriting an own prompt: mist canvas, a single
// paper card holding the TextEditor, Cancel/Save in the nav bar. Save is
// disabled while the draft trims to empty so the PATCH can never blank a
// message out.

private struct EditMessageSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var draft: String
    private let onSave: (String) -> Void

    init(initialText: String, onSave: @escaping (String) -> Void) {
        _draft = State(initialValue: initialText)
        self.onSave = onSave
    }

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                TextEditor(text: $draft)
                    .font(.subheadline)
                    .foregroundStyle(Color.amux.onyx)
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .frame(maxWidth: .infinity, minHeight: 160, maxHeight: .infinity, alignment: .topLeading)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(Color.amux.paper)
                    )
                    .padding(16)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(Color.amux.mist)
            .navigationTitle("Edit Message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    ToolbarIconButton(.close, "Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    ToolbarIconButton(.confirm, "Save") {
                        onSave(trimmedDraft)
                        dismiss()
                    }
                    .disabled(trimmedDraft.isEmpty)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - AgentChipBar.LifecycleChipState translation

extension AgentChipBar.LifecycleChipState {
    static func fromCore(_ s: AgentLifecycleState) -> AgentChipBar.LifecycleChipState {
        switch s {
        case .spawning: .spawning
        case .ready: .ready
        case .idle: .idle
        case .active: .active
        case .stopped: .stopped
        case .error: .error
        }
    }
}

/// What `SessionDetailView` watches the transcript's scroll for: how far the
/// bottom is, and the two numbers whose change means the viewport resized
/// under the content rather than the user having scrolled it.
private struct ScrollBottomMetrics: Equatable {
    let distanceFromBottom: CGFloat
    let viewportHeight: CGFloat
    let bottomInset: CGFloat
    let contentHeight: CGFloat
}

/// Feed rows at least partly on screen, for saving where the reader left
/// and for scroll-until-visible. A plain reference, deliberately not
/// observed: it changes on every scroll — including the auto-scroll that
/// follows each streamed delta — and storing it in view state re-rendered
/// the whole session screen per envelope.
private final class VisibleRows {
    var ids: Set<String> = []
    /// Points between the viewport's bottom and the content's, as of the
    /// last scroll geometry change. Negative: the viewport is past the end.
    var distanceFromBottom: CGFloat = 0
    var viewportHeight: CGFloat = 0
    /// The content is taller than the viewport, so it has a bottom to pin.
    var overflows = false
    /// A programmatic scroll is animating.
    var isAnimating = false
    /// `pinToBottom` is settling; a finger on the list cancels it.
    var isPinningToBottom = false
    var pinGeneration = 0
    /// Newest row the reader has had on screen this visit.
    var maxSeenAt: Date?
    /// Rendered rows' frames in the viewport's coordinates.
    var frames: [String: CGRect] = [:]
}
