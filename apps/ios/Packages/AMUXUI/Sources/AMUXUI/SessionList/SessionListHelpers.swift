import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI

#if os(iOS)

// MARK: - SessionListContent

struct SessionListContent: View {
    @Bindable var viewModel: SessionListViewModel
    let refreshSessionsFromBackend: () async -> Void
    @Binding var navigationPath: [String]
    @Binding var isEditing: Bool
    @Binding var selectedIDs: Set<String>
    let teamcluService: TeamcluService?
    let actorId: String
    /// Signed-in user's actor id (Supabase `actors.id`). Drives the "you = Cinnabar"
    /// chip in the participant cluster. Distinct from `actorId` above, which
    /// is the daemon peer id derived from the pairing token.
    let currentActorID: String?
    /// True when the current user has zero accessible agents in this team.
    /// The empty-state copy switches to an invite-first-agent CTA in that case.
    let noAccessibleAgent: Bool
    /// Tap handler for the empty-state CTA. Caller presents an invite sheet.
    /// Pass nil to hide the action (e.g. when no ActorStore is available yet).
    let onInviteFirstAgent: (() -> Void)?
    /// Per-session mute state + toggle. Nil hides the mute affordances
    /// (e.g. before the team runtime is built).
    let notificationPrefsStore: NotificationPrefsStore?
    /// Backs the "Mark as unread" swipe action. Nil hides the action —
    /// without the server rewind the next unread reconcile would clear the
    /// local flag again, so a purely-local flip would just flicker.
    let sessionsListRepository: (any SessionsRepository)?
    /// Drives each row's leading dot. Nil (previews, tests) draws every row
    /// quiet rather than guessing from the actor retain, which cannot see a
    /// turn boundary at all.
    let liveActivityStore: SessionLiveActivityStore?
    /// Backs each app session's "Open" button. Nil hides the button.
    var teamAppsStore: TeamAppsStore? = nil
    /// The session open beside the list in the split layout, drawn
    /// selected. Nil when the list is the whole screen.
    var selectedSessionID: String? = nil

    @Environment(\.modelContext) private var modelContext
    /// The app being opened in the in-app browser from a row's button.
    @State private var openedApp: OpenedApp?
    /// An app with nothing to open yet: its detail page says why.
    @State private var appDetailTarget: TeamAppRecord?

    /// Session being renamed via the context-menu alert; nil = alert hidden.
    @State private var renameTarget: Session?
    @State private var renameText = ""

    /// Search field focus, hoisted so the list can drop the keyboard on
    /// scroll and on any tap outside the field.
    @FocusState private var searchFocused: Bool
    /// The field's global frame; taps inside it (typing, the clear button)
    /// must not resign focus.
    @State private var searchFieldFrame: CGRect = .zero

    /// Locally-cached team directory keyed by actor id. Drives initials,
    /// display name, and agent-vs-human shaping for the participant cluster.
    @Query private var allActors: [CachedActor]

    /// Most-recent cached messages across all sessions. Capped — we only
    /// need to discover distinct senders per session for the participant
    /// cluster, not replay threads, and the messages table grows without
    /// bound as history accumulates.
    @Query(SessionListContent.recentMessagesDescriptor)
    private var recentMessages: [SessionMessage]

    private static var recentMessagesDescriptor: FetchDescriptor<SessionMessage> {
        var descriptor = FetchDescriptor<SessionMessage>(
            sortBy: [SortDescriptor(\.createdAt, order: .reverse)]
        )
        descriptor.fetchLimit = 500
        return descriptor
    }

    private var flatSessions: [Session] {
        viewModel.groupedSessions.flatMap(\.items)
    }

    /// What every row's participant cluster reads, built once per body.
    /// These used to be computed properties read from inside the per-row
    /// call, so each visible row rebuilt both maps — every actor, the last
    /// 500 messages — and re-read all their model properties.
    private struct ParticipantLookup {
        let directory: [String: CachedActor]
        let sendersBySession: [String: [String]]
        /// Each session's most recently active attachment — one pass over
        /// the attachments instead of a filter per row.
        let liveAttachmentBySession: [String: AgentAttachment]
    }

    private func makeParticipantLookup() -> ParticipantLookup {
        var live: [String: AgentAttachment] = [:]
        for attachment in viewModel.attachments {
            let sid = attachment.sessionID
            if let current = live[sid],
               (current.lastEventTime ?? .distantPast) >= (attachment.lastEventTime ?? .distantPast) {
                continue
            }
            live[sid] = attachment
        }
        return ParticipantLookup(
            directory: Dictionary(allActors.map { ($0.actorId, $0) }, uniquingKeysWith: { a, _ in a }),
            sendersBySession: sendersBySession,
            liveAttachmentBySession: live
        )
    }

    /// Distinct senderActorIds per session, ordered by most-recent message
    /// first.
    private var sendersBySession: [String: [String]] {
        var ordered: [String: [String]] = [:]
        var seen: [String: Set<String>] = [:]
        for msg in recentMessages {
            let sid = msg.sessionId
            let aid = msg.senderActorId
            if sid.isEmpty || aid.isEmpty { continue }
            if seen[sid, default: []].contains(aid) { continue }
            seen[sid, default: []].insert(aid)
            ordered[sid, default: []].append(aid)
        }
        return ordered
    }

    private func participantPreviews(for session: Session, lookup: ParticipantLookup) -> [ParticipantPreview] {
        let directory = lookup.directory
        let senders = lookup.sendersBySession[session.sessionId] ?? []

        var ids: [String] = []
        var seen = Set<String>()
        func add(_ id: String?) {
            guard let id, !id.isEmpty, !seen.contains(id) else { return }
            ids.append(id); seen.insert(id)
        }

        // The avatar shows the other side, Telegram-style: the primary agent
        // first, then the creator, then the participants the list carries,
        // then anyone else seen speaking in the cached messages. The current
        // user is left out — their own face says nothing about which session
        // this is — unless nobody else is known yet.
        add(session.primaryAgentId)
        if !session.createdBy.isEmpty { add(session.createdBy) }
        for id in session.participantPreviewIds { add(id) }
        for sender in senders { add(sender) }
        if let me = currentActorID, ids.contains(me) {
            ids.removeAll { $0 == me }
        }
        if ids.isEmpty, let me = currentActorID { ids.append(me) }

        return ids.prefix(SessionAvatar.maxTiles).map { id in
            let actor = directory[id]
            return ParticipantPreview(
                actorID: id,
                displayName: actor?.displayName ?? "",
                isAgent: actor?.isAgent ?? false,
                isCurrentUser: id == currentActorID,
                defaultAgentType: actor?.defaultAgentType,
                avatarURL: actor?.avatarURL
            )
        }
    }
    /// Row order plus pin state — what a list animation should follow.
    private static func rowOrderKey(_ rows: [Session]) -> [String] {
        rows.map { $0.isPinned ? "p:" + $0.sessionId : $0.sessionId }
    }
    private var hasActiveSearch: Bool {
        !viewModel.searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        // Single List for everything so the search field
        // scroll out of view alongside the session rows, freeing vertical
        // real estate on long lists. The header lives as a normal, non-
        // sticky row at the top; loading / empty states sit in their own
        // borderless row beneath it.
        // Filtered, sorted and grouped once per render: this used to be a
        // computed property read four times (empty checks, rows, the
        // animation key), each a full filter + sort + group.
        let rows = flatSessions
        List {
            headerRow

            if rows.isEmpty && viewModel.isLoading {
                loadingRow
            } else if rows.isEmpty {
                emptyRow
            } else {
                // Plain flat list — day grouping retired per
                // sessions-list.jsx, which uses only hairline separators
                // inset under the title (handled by AgentRowView's
                // alignmentGuide(.listRowSeparatorLeading)).
                let lookup = makeParticipantLookup()
                ForEach(rows, id: \.sessionId) { session in
                    sessionRow(session, lookup: lookup)
                }
            }
        }
        .listStyle(.plain)
        // Pin, archive, a new message moving a row to the top: rows slide
        // to their new place instead of jumping.
        .animation(AMUXAnimation.standard, value: Self.rowOrderKey(rows))
        .scrollContentBackground(.hidden)
        .background(Color.amux.mist)
        // Same keyboard rules as the chat transcript (SessionDetailView):
        // scrolling the list or tapping anywhere but the search field drops
        // the keyboard. Simultaneous so row taps, swipe actions and context
        // menus still fire.
        .scrollDismissesKeyboard(.immediately)
        .onScrollPhaseChange { _, phase in
            guard searchFocused, phase == .tracking || phase == .interacting else { return }
            searchFocused = false
        }
        .simultaneousGesture(
            SpatialTapGesture(coordinateSpace: .global).onEnded { tap in
                guard searchFocused, !searchFieldFrame.contains(tap.location) else { return }
                searchFocused = false
            }
        )
        .onDisappear { searchFocused = false }
        .refreshable {
            await refreshSessionsFromBackend()
        }
        .alert(
            "Rename Session",
            isPresented: Binding(
                get: { renameTarget != nil },
                set: { if !$0 { renameTarget = nil } }
            ),
            presenting: renameTarget
        ) { session in
            TextField("Title", text: $renameText)
            Button("Rename") {
                let sid = session.sessionId
                let title = renameText
                renameTarget = nil
                Task {
                    await viewModel.renameSession(
                        sessionId: sid,
                        newTitle: title,
                        sessionsRepo: sessionsListRepository,
                        modelContext: modelContext
                    )
                }
            }
            Button("Cancel", role: .cancel) { renameTarget = nil }
        }
        .fullScreenCover(item: $openedApp) { target in
            ShortcutWebScreen(title: target.title, url: target.url) {
                openedApp = nil
            }
        }
        .sheet(item: $appDetailTarget) { app in
            if let teamAppsStore {
                NavigationStack {
                    TeamAppDetailView(app: app, store: teamAppsStore) { sessionID in
                        // Close the sheet first, then push: pushing under a
                        // sheet that is still up leaves the stack animating.
                        appDetailTarget = nil
                        DispatchQueue.main.async {
                            navigationPath.append("session:\(sessionID)")
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var headerRow: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                SessionListSearchField(text: $viewModel.searchText, isFocused: $searchFocused)
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                        searchFieldFrame = $0
                    }
                    // Search message text too, once typing pauses: the scan
                    // walks every cached message.
                    .task(id: viewModel.searchText) {
                        try? await Task.sleep(for: .milliseconds(250))
                        guard !Task.isCancelled else { return }
                        viewModel.updateContentSearch(modelContext: modelContext)
                    }
                // Clock view: show ONLY scheduled (cron) sessions — they are
                // hidden from the default list, mirroring the desktop.
                Button {
                    withAnimation(AMUXAnimation.fast) {
                        viewModel.showCronSessions.toggle()
                    }
                } label: {
                    Image(systemName: viewModel.showCronSessions ? "clock.fill" : "clock")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(viewModel.showCronSessions ? Color.amux.cinnabar : Color.amux.basalt)
                        .frame(width: 36, height: 36)
                        .background(
                            Circle().fill(
                                viewModel.showCronSessions
                                    ? Color.amux.cinnabar.opacity(0.12)
                                    : Color.amux.pebble
                            )
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(viewModel.showCronSessions ? "Show regular sessions" : "Show scheduled sessions")
                .accessibilityIdentifier("sessions.cronToggle")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 12)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
    }

    @ViewBuilder
    private var loadingRow: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text("Loading sessions…")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, minHeight: 220)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    @ViewBuilder
    private var emptyRow: some View {
        Group {
            if hasActiveSearch {
                ContentUnavailableView.search(text: viewModel.searchText)
            } else if viewModel.showCronSessions {
                ContentUnavailableView(
                    "No Scheduled Sessions",
                    systemImage: "clock",
                    description: Text("Sessions created by scheduled tasks appear here.")
                )
            } else if noAccessibleAgent {
                ContentUnavailableView {
                    Label("Invite your first agent", systemImage: "cpu")
                } description: {
                    Text("You don't have access to any agent in this team yet. Invite one to start a session.")
                } actions: {
                    Button {
                        onInviteFirstAgent?()
                    } label: {
                        Text("Invite agent")
                            .fontWeight(.semibold)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                    }
                    .glassProminentButtonStyle()
                    .accessibilityIdentifier("sessions.inviteFirstAgentButton")
                }
            } else {
                ContentUnavailableView("No Sessions", systemImage: "cpu",
                    description: Text("Start a new session to begin"))
            }
        }
        .frame(maxWidth: .infinity, minHeight: 280)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    @ViewBuilder
    private func sessionRow(_ session: Session, lookup: ParticipantLookup) -> some View {
        let runtime = lookup.liveAttachmentBySession[session.sessionId]
        // A Button, not a tap gesture, so the row washes while pressed
        // before the push — the press is the feedback that it took.
        Button {
            if isEditing {
                Haptics.selection()
                toggleSelection(session.sessionId)
            } else {
                viewModel.markAsRead(sessionId: session.sessionId)
                navigationPath.append("session:\(session.sessionId)")
            }
        } label: {
            HStack(spacing: 10) {
                if isEditing {
                    Image(systemName: selectedIDs.contains(session.sessionId) ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(selectedIDs.contains(session.sessionId) ? .blue : .secondary)
                        .font(.title3)
                }
                AgentRowView(
                    session: session,
                    runtime: runtime,
                    participants: participantPreviews(for: session, lookup: lookup),
                    isMuted: notificationPrefsStore?.isMuted(session.sessionId) ?? false,
                    activity: liveActivityStore?.activity(for: session.sessionId) ?? .quiet,
                    onOpenApp: teamAppsStore == nil ? nil : { openApp(of: session) }
                )
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.rowPress)
        // Keep the row's texts and its Open button reachable as before
        // (UI tests find a row by its title text).
        .accessibilityElement(children: .contain)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
        // Plain-list rows default to systemBackground (stark white) which
        // breaks the seamless-on-Mist treatment from sessions-list.jsx. Clear
        // the per-row fill and pin the hairline separator to the Hai token so
        // the only visible structure is the subtle inset rule under the title.
        .listRowBackground(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.amux.onyx.opacity(session.sessionId == selectedSessionID ? 0.06 : 0))
                .padding(.horizontal, 6)
        )
        .listRowSeparatorTint(Color.amux.hairline)
        .contextMenu {
            Button {
                renameText = session.title
                renameTarget = session
            } label: {
                Label("Rename", systemImage: "pencil")
            }

            if let store = notificationPrefsStore {
                let isMuted = store.isMuted(session.sessionId)
                Button {
                    Haptics.impact()
                    Task { await store.toggleMute(sessionID: session.sessionId) }
                } label: {
                    Label(isMuted ? "Unmute notifications" : "Mute notifications",
                          systemImage: isMuted ? "bell" : "bell.slash")
                }
            }

            Divider()

            Button(role: .destructive) {
                archive(session)
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                archive(session)
            } label: {
                Label("Archive", systemImage: "archivebox.fill")
            }
            .tint(Color.amux.cinnabarDeep)

            Button {
                Haptics.impact()
                let pinned = !session.isPinned
                Task {
                    await viewModel.setSessionPinned(
                        sessionId: session.sessionId,
                        pinned: pinned,
                        sessionsRepo: sessionsListRepository,
                        modelContext: modelContext
                    )
                }
            } label: {
                Label(session.isPinned ? "Unpin" : "Pin",
                      systemImage: session.isPinned ? "pin.slash.fill" : "pin.fill")
            }
            .tint(Color.amux.basalt)
        }
        // Leading swipe = read-state, mirroring Mail/iMessage muscle memory.
        // Only offered while the session reads as "read" — flipping an
        // already-unread row would be a no-op that just hides the dot's
        // provenance. Opening the session still clears it via the existing
        // mark-viewed path in SessionDetailViewModel.start().
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if sessionsListRepository != nil && !session.hasUnread {
                Button {
                    Haptics.impact()
                    Task {
                        await viewModel.markSessionUnread(
                            sessionId: session.sessionId,
                            sessionsRepo: sessionsListRepository,
                            modelContext: modelContext
                        )
                    }
                } label: {
                    Label("Mark as unread", systemImage: "envelope.badge")
                }
                .tint(Color.amux.cinnabar)
            }
        }
    }

    /// Opens the session's app in the in-app browser, reading the app afresh
    /// because its deploy state is the very thing that may have moved on. An
    /// app with no address yet opens its detail page instead.
    private func openApp(of session: Session) {
        guard let store = teamAppsStore else { return }
        let appID = session.appId
        Task {
            let app = await store.refresh(appID: appID)
                ?? store.apps.first(where: { $0.id == appID })
            guard let app else { return }
            if let url = app.openableURL {
                openedApp = OpenedApp(title: app.name, url: url)
            } else {
                appDetailTarget = app
            }
        }
    }

    private func toggleSelection(_ id: String) {
        if selectedIDs.contains(id) { selectedIDs.remove(id) }
        else { selectedIDs.insert(id) }
    }

    /// Server-backed archive: flips `archived_at` via the Cloud API so the
    /// session leaves every device's list, with the local flag as the
    /// immediate mirror. Falls back to local-only when no repository is
    /// wired (previews).
    private func archive(_ session: Session) {
        Haptics.impact()
        guard let repo = sessionsListRepository else {
            session.isArchived = true
            try? modelContext.save()
            return
        }
        let sid = session.sessionId
        Task {
            await viewModel.archiveSession(
                sessionId: sid,
                sessionsRepo: repo,
                modelContext: modelContext
            )
        }
    }
}

private struct OpenedApp: Identifiable {
    let title: String
    let url: URL
    var id: String { url.absoluteString }
}

// MARK: - AgentRowView

struct AgentRowView: View {
    let session: Session
    let runtime: AgentAttachment?
    let participants: [ParticipantPreview]
    let isMuted: Bool
    /// What the leading dot says, reduced from `session/{id}/live` by
    /// `SessionLiveActivityStore`. Not taken from `runtime`: the actor retain
    /// is only republished on attach/detach, so its status cannot see a turn
    /// start or a pending permission.
    let activity: SessionLiveActivity
    /// Opens the session's app. Nil hides the button (no apps store wired).
    let onOpenApp: (() -> Void)?

    init(
        session: Session,
        runtime: AgentAttachment? = nil,
        participants: [ParticipantPreview] = [],
        isMuted: Bool = false,
        activity: SessionLiveActivity = .quiet,
        onOpenApp: (() -> Void)? = nil
    ) {
        self.session = session
        self.runtime = runtime
        self.participants = participants
        self.isMuted = isMuted
        self.activity = activity
        self.onOpenApp = onOpenApp
    }

    private var displayTitle: String {
        session.title.isEmpty ? "Untitled Session" : session.title
    }

    /// Mention/skill tokens rewritten (`[Mentioned: X|instruction: …]` → `@X`),
    /// same as the bubble — the raw scaffolding would fill the one line.
    private var lastMessage: String { MentionDisplayText.plainText(session.lastMessagePreview) }

    /// This device's unsent composer text for the session, on one line.
    private var draft: String? {
        let text = SessionDraftStore.shared.draft(for: session.sessionId)
        guard !text.isEmpty else { return nil }
        return text.split(whereSeparator: \.isNewline).joined(separator: " ")
    }

    // Server-computed: `list_current_actor_sessions` derives it from
    // session_read_markers + sessions.last_message_at. The old client-side
    // signal rode on `lastOutputSummary`/`toolUseCount` deltas, which the
    // actor retain does not carry (ADR-0004), so this is the only source now.
    private var isUnread: Bool { session.hasUnread }

    /// The only thing still read off the actor retain: a torn-down attachment
    /// dims the title. Active/Idle are deliberately NOT read here — the retain
    /// is republished on attach/detach only, so it cannot see a turn.
    private var isStopped: Bool { runtime?.status == 5 }

    /// The idea the session belongs to. Workspace and
    /// status used to sit here; the leading dot already says the status, and
    /// the workspace is a path detail nobody reads on a list.
    /// The app's name is not shown: the "Open" button already says the
    /// session belongs to an app, and the title usually names it anyway.
    private var context: (icon: String, name: String)? {
        if !session.ideaTitle.isEmpty {
            return (IdeaUIPresentation.systemImage, session.ideaTitle)
        }
        return nil
    }

    private var rowTimestamp: Date {
        session.lastMessageAt ?? session.createdAt
    }

    private func formatTime(_ date: Date) -> String {
        let seconds = Int(-date.timeIntervalSinceNow)
        if seconds < 60     { return "now" }
        if seconds < 3600   { return "\(seconds / 60)m" }
        if seconds < 86400  { return "\(seconds / 3600)h" }
        if seconds < 604800 { return "\(seconds / 86400)d" }
        return Self.monthDayFormatter.string(from: date)
    }

    /// One formatter for every row: building a DateFormatter is costly, and
    /// this ran for each row older than a week on every render.
    private static let monthDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MM/dd"
        return f
    }()

    /// A group gets the square, tiled avatar: more than the user and one
    /// other side, by the server's count or by who we have seen speak.
    private var isGroup: Bool {
        session.participantCount > 2
            || participants.filter { !$0.isCurrentUser }.count > 1
    }

    var body: some View {
        HStack(alignment: .center, spacing: Self.avatarGap) {
            SessionAvatar(
                participants: participants,
                isGroup: isGroup,
                unread: UnreadMarker(hasUnread: isUnread, count: session.unreadCount),
                activity: activity
            )

            VStack(alignment: .leading, spacing: 4) {
                titleLine
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        if let context { contextLine(context) }
                        previewText
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if hasApp, let onOpenApp {
                        openAppButton(onOpenApp)
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: SessionAvatar.size, alignment: .topLeading)
        }
        .padding(.vertical, 6)
        // Separator starts under the text, as in Telegram, not under the avatar.
        .alignmentGuide(.listRowSeparatorLeading) { _ in Self.textIndent }
    }

    private static let avatarGap: CGFloat = 12
    static let textIndent: CGFloat = SessionAvatar.size + avatarGap

    private var hasApp: Bool { !session.appId.isEmpty }

    private var titleLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(displayTitle)
                .font(.body)
                .fontWeight(.semibold)
                .lineLimit(1)
                .foregroundStyle(isStopped ? Color.amux.basalt : Color.amux.onyx)
            // Quiet markers — bare Slate glyphs, no capsule, per the Hai
            // restraint rules (status whispers, never shouts).
            if session.isPinned {
                Image(systemName: "pin.fill")
                    .font(.system(size: 10))
                    .foregroundStyle(Color.amux.slate)
                    .accessibilityLabel("Pinned")
            }
            if isMuted {
                Image(systemName: "bell.slash")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.amux.slate)
                    .accessibilityLabel("Muted")
            }
            Spacer(minLength: 6)
            Text(formatTime(rowTimestamp))
                .font(.caption)
                .foregroundStyle(Color.amux.slate)
        }
    }

    /// The idea the session belongs to, one quiet line above the
    /// preview — Telegram puts the group sender here.
    private func contextLine(_ context: (icon: String, name: String)) -> some View {
        HStack(spacing: 4) {
            Image(systemName: context.icon)
                .font(.system(size: 10))
            Text(context.name)
                .font(.subheadline)
                .lineLimit(1)
        }
        .foregroundStyle(Color.amux.onyx.opacity(0.75))
    }

    /// Two lines of preview, or one under a context line, so every row
    /// stays the same three-line height at most.
    @ViewBuilder
    private var previewText: some View {
        let lines = context == nil ? 2 : 1
        if let draft {
            // An unsent draft outranks the last message, as in IM apps:
            // it is what the user was in the middle of.
            (Text("Draft: ").foregroundStyle(Color.amux.cinnabar)
                + Text(draft).foregroundStyle(Color.amux.slate))
                .font(.subheadline)
                .lineLimit(lines)
        } else if !lastMessage.isEmpty {
            Text(lastMessage)
                .font(.subheadline)
                .foregroundStyle(Color.amux.slate)
                .lineLimit(lines)
        }
    }

    private func openAppButton(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(String(localized: "sessions.row.openApp", defaultValue: "Open"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                .background(Capsule().fill(Color.amux.cinnabar))
        }
        // Plain, so the row's tap gesture does not swallow it and the List
        // does not turn the whole row into this button.
        .buttonStyle(.borderless)
        .accessibilityIdentifier("sessions.row.openApp")
    }
}

// MARK: - Transition Modifiers

/// What the row's trailing edge says about unread messages (DESIGN.md
/// "Unread"): the count while it is 1–99, a dot past that — the server caps
/// the count at 100, so 100 means "at least 100" — and a dot when the session
/// is unread with no count (an older server, or marked unread by hand).
enum UnreadMarker: Equatable {
    case none
    case dot
    case count(Int)

    static let maxShownCount = 99

    init(hasUnread: Bool, count: Int) {
        if count > Self.maxShownCount {
            self = .dot
        } else if count > 0 {
            self = .count(count)
        } else {
            self = hasUnread ? .dot : .none
        }
    }
}

struct ZoomTransitionModifier: ViewModifier {
    let sourceID: String
    let namespace: Namespace.ID
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.navigationTransition(.zoom(sourceID: sourceID, in: namespace))
        } else { content }
    }
}


#endif
