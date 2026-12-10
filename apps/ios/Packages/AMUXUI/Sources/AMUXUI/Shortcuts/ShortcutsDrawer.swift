import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI

public struct ShortcutsDrawer: View {
    @Binding var isPresented: Bool
    @Bindable var store: ShortcutsStore
    let currentActorID: String?
    let activeTeam: TeamSummary?
    let onOpenSettings: () -> Void
    /// The team apps store, when the deployment has that feature and a
    /// repository could be built. nil hides the entry entirely — see
    /// `BootstrapFeatureFlags.apps`.
    let appsStore: TeamAppsStore?
    let onOpenApps: () -> Void
    /// Whether a drag in from the leading edge opens the drawer. The host
    /// turns it off once a page is pushed, where that edge is the system's
    /// back swipe.
    let allowsEdgeOpen: Bool

    @Query private var cachedActors: [CachedActor]
    @State private var expandedIDs: Set<String> = []
    @State private var presentedLink: ShortcutLinkPresentation?
    /// Horizontal finger travel of the drag in progress, nil when none is.
    /// Set only once the drag reads as horizontal, so a vertical scroll of
    /// the shortcut list never nudges the drawer.
    @State private var dragTranslation: CGFloat?
    @State private var dragIsHorizontal: Bool?

    public init(isPresented: Binding<Bool>,
                store: ShortcutsStore,
                currentActorID: String? = nil,
                activeTeam: TeamSummary? = nil,
                onOpenSettings: @escaping () -> Void,
                appsStore: TeamAppsStore? = nil,
                onOpenApps: @escaping () -> Void = {},
                allowsEdgeOpen: Bool = false) {
        self._isPresented = isPresented
        self.store = store
        self.currentActorID = currentActorID
        self.activeTeam = activeTeam
        self.onOpenSettings = onOpenSettings
        self.appsStore = appsStore
        self.onOpenApps = onOpenApps
        self.allowsEdgeOpen = allowsEdgeOpen
    }

    /// The drawer stays mounted and parks off screen while closed, so opening
    /// it animates one offset instead of building the header, the scroll view
    /// and every shortcut row in the frame the slide starts. Its data loads
    /// while it is parked and refreshes only once a slide has finished — a
    /// reload landing mid-slide re-lays the list out under the animation.
    public var body: some View {
        GeometryReader { geometry in
            let drawerWidth = min(360, geometry.size.width * 0.86)
            let offset = drawerOffset(width: drawerWidth)
            // 0 parked … 1 fully open; the scrim follows the finger with it.
            let progress = max(0, min(1, 1 + offset / drawerWidth))
            ZStack(alignment: .leading) {
                Color.amux.onyx
                    .opacity(0.22 * progress)
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                    .allowsHitTesting(isPresented)

                if allowsEdgeOpen && !isPresented {
                    // Starts below the navigation bar so it never sits on the
                    // shortcuts button; thin so row taps keep their edge.
                    Color.clear
                        .frame(width: 16)
                        .frame(maxHeight: .infinity)
                        .contentShape(Rectangle())
                        .padding(.top, geometry.safeAreaInsets.top + 60)
                        .ignoresSafeArea(edges: .bottom)
                        .gesture(drawerDrag(width: drawerWidth))
                }

                drawer(width: drawerWidth,
                       topInset: geometry.safeAreaInsets.top,
                       bottomInset: geometry.safeAreaInsets.bottom)
                    .offset(x: offset)
                    // Simultaneous: as a plain `.gesture` the shortcut list's
                    // scroll view claims the touch, and the drawer only
                    // jumped at release instead of following the finger.
                    // The axis lock in `drawerDrag` keeps scrolling apart.
                    .simultaneousGesture(drawerDrag(width: drawerWidth))
            }
            .animation(AMUXAnimation.drawer, value: isPresented)
            .accessibilityHidden(!isPresented)
        }
        .task {
            await store.reload()
            await appsStore?.reload()
        }
        .task(id: isPresented) {
            guard isPresented else { return }
            // Past the open slide (`AMUXAnimation.drawer`, ~0.42s response).
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            await store.reload()
            await appsStore?.reload()
        }
        .fullScreenCover(item: $presentedLink) { link in
            ShortcutWebScreen(title: link.title, url: link.url) {
                presentedLink = nil
            }
        }
    }

    // MARK: - Drawer layout

    /// `bottomInset` is handed in rather than read inside: the drawer
    /// deliberately ignores the bottom safe area so its ground runs to the
    /// screen edge, which would otherwise put the pinned footer under the
    /// home indicator.
    ///
    /// The top inset is handed in for the same reason: the drawer runs up
    /// under the status bar so it covers the navigation bar of the page
    /// below without that bar having to hide (and the page re-lay out)
    /// while the drawer slides.
    private func drawer(width: CGFloat, topInset: CGFloat, bottomInset: CGFloat) -> some View {
        VStack(spacing: 0) {
            profileHeader
                .padding(.top, topInset)
            shortcutList
            // Pinned, not the last row of the scroll view: it is the drawer's
            // one destination outside shortcuts, and a team with enough of
            // them would scroll it off the bottom.
            appsSection(bottomInset: bottomInset)
        }
        .frame(width: width)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Color.amux.mist)
        .ignoresSafeArea()
    }

    // MARK: - Profile header

    private var currentActor: CachedActor? {
        guard let id = currentActorID else { return nil }
        return cachedActors.first(where: { $0.actorId == id })
    }

    private var profileDisplayName: String {
        if let name = currentActor?.displayName, !name.isEmpty { return name }
        return activeTeam?.name ?? "Signed out"
    }

    private var profileSubtitle: String? {
        if let role = currentActor?.roleLabel, role != "—" { return role }
        if let team = activeTeam?.name { return "Team · \(team)" }
        return nil
    }

    private var profileHeader: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                ProfileAvatarView(
                    displayName: profileDisplayName,
                    avatarURL: currentActor?.avatarURL,
                    size: 44,
                    fontSize: 16
                )

                VStack(alignment: .leading, spacing: 2) {
                    Text(profileDisplayName)
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Color.amux.onyx)
                        .lineLimit(1)

                    if let subtitle = profileSubtitle {
                        Text(subtitle)
                            .font(.system(size: 13))
                            .foregroundStyle(Color.amux.slate)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                settingsHeaderButton
            }
            .padding(.horizontal, 20)
            .padding(.top, 18)
            .padding(.bottom, 14)

            Rectangle()
                .fill(Color.amux.hairline)
                .frame(height: 0.5)
                .padding(.horizontal, 20)
        }
    }

    private var appVersion: String {
        let short = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "—"
        return "v\(short)"
    }

    private var settingsHeaderButton: some View {
        Button(action: handleSettingsTap) {
            HStack(spacing: 6) {
                Image(systemName: "gearshape")
                    .font(.system(size: 14, weight: .regular))

                Text(appVersion)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))

                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
            }
            .foregroundStyle(Color.amux.slate)
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .background(
                Capsule()
                    .fill(Color.amux.pebble.opacity(0.55))
            )
            .contentShape(Capsule())
        }
        .buttonStyle(SettingsRowButtonStyle())
        .accessibilityIdentifier("shortcuts.settingsButton")
        .accessibilityLabel("Settings")
    }

    // MARK: - List content

    private var shortcutList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                section(title: "Personal", scope: .personal)
                section(title: "Team", scope: .team)

                // Inline rather than as an overlay: the drawer now carries a
                // second kind of content below the shortcuts, and a full-size
                // overlay for "no shortcuts" would sit on top of it.
                if allRootNodesAreEmpty && !store.isLoading {
                    emptyState
                        .padding(.horizontal, 20)
                        .padding(.vertical, 8)
                }

                if let err = store.errorMessage {
                    Text(err)
                        .font(.system(size: 12))
                        .foregroundStyle(Color.amux.slate)
                        .padding(.horizontal, 20)
                        .padding(.top, 4)
                }
            }
            .padding(.top, 16)
            .padding(.bottom, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Color.amux.mist)
        .refreshable {
            await store.reload()
        }
        .overlay {
            if store.isLoading && allRootNodesAreEmpty {
                ProgressView().tint(Color.amux.basalt)
            }
        }
    }

    // MARK: - Team apps

    /// The drawer's pinned foot, below the scrolling shortcut list. With no
    /// apps yet it is a pitch rather than an empty row — the one place in this
    /// client that asks for an app to exist.
    ///
    /// The hairline runs the full width here, unlike the inset separators
    /// inside the list: it is the edge between two regions of the drawer, not
    /// a divider between siblings.
    @ViewBuilder
    private func appsSection(bottomInset: CGFloat) -> some View {
        if let appsStore {
            VStack(alignment: .leading, spacing: 0) {
                Rectangle()
                    .fill(Color.amux.hairline)
                    .frame(height: 0.5)

                Group {
                    if appsStore.hasLoaded && appsStore.isEmpty {
                        appsPromo
                    } else {
                        appsEntryRow(count: appsStore.apps.count)
                    }
                }
                .padding(.top, 10)
                // The drawer ignores the bottom safe area so its ground reaches
                // the screen edge; the content has to put that inset back, or
                // the row sits under the home indicator.
                .padding(.bottom, bottomInset + 10)
            }
            .background(Color.amux.mist)
        }
    }

    private func appsEntryRow(count: Int) -> some View {
        Button(action: handleAppsTap) {
            HStack(spacing: 12) {
                Image(systemName: "square.grid.2x2")
                    .font(.system(size: 15))
                    .foregroundStyle(Color.amux.basalt)
                    .frame(width: 22)
                Text("团队应用")
                    .font(.system(size: 14.5))
                    .foregroundStyle(Color.amux.onyx)
                Spacer(minLength: 8)
                if count > 0 {
                    Text("\(count)")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(Color.amux.slate)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.amux.slate)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(SettingsRowButtonStyle())
        .accessibilityIdentifier("shortcuts.appsButton")
    }

    private var appsPromo: some View {
        Button(action: handleAppsTap) {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 8) {
                    Image(systemName: "square.grid.2x2")
                        .font(.system(size: 14))
                    Text("团队应用")
                        .font(.system(size: 13, weight: .semibold))
                }
                .foregroundStyle(Color.amux.basalt)

                Text("创建你的第一个应用")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Color.amux.onyx)

                Text("给团队做一个小工具或页面，同事能直接打开，agent 也能帮你维护。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(Color.amux.slate)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.amux.pebble.opacity(0.5))
            )
            .padding(.horizontal, 16)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("shortcuts.appsPromo")
    }

    /// Same dance as the settings entry: close first, present on the next tick
    /// so the sheet is not torn down with the drawer it was opened from.
    private func handleAppsTap() {
        close()
        DispatchQueue.main.async {
            onOpenApps()
        }
    }

    private func section(title: String, scope: ShortcutScope) -> some View {
        let roots = store.children(parentID: nil, scope: scope)
        return Group {
            if !roots.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    sectionHeader(title: title, count: roots.count)
                    VStack(spacing: 0) {
                        ForEach(roots) { node in
                            ShortcutMenuRow(
                                node: node,
                                store: store,
                                depth: 0,
                                expandedIDs: $expandedIDs,
                                onSelectLink: { url, title in
                                    presentedLink = ShortcutLinkPresentation(url: url, title: title)
                                }
                            )
                        }
                    }
                }
            }
        }
    }

    private func sectionHeader(title: String, count: Int) -> some View {
        Text("\(title.uppercased()) · \(count)")
            .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
            .tracking(0.4)
            .foregroundStyle(Color.amux.slate)
            .padding(.horizontal, 20)
            .padding(.bottom, 2)
    }

    // MARK: - Empty / loading state

    private var emptyState: some View {
        ContentUnavailableView(
            "No Shortcuts",
            systemImage: "star",
            description: Text("Shortcuts you or your team create will appear here.")
        )
        .foregroundStyle(Color.amux.basalt)
    }

    private var allRootNodesAreEmpty: Bool {
        store.children(parentID: nil, scope: .personal).isEmpty
            && store.children(parentID: nil, scope: .team).isEmpty
    }

    // MARK: - Gestures

    /// Where the drawer sits: open at 0, parked past the leading edge by a
    /// little more than its width (so no sliver shows), or under the finger.
    private func drawerOffset(width: CGFloat) -> CGFloat {
        guard let t = dragTranslation else { return isPresented ? 0 : -(width + 8) }
        return isPresented ? min(0, t) : min(0, -width + max(0, t))
    }

    /// One gesture for both directions: on the open drawer it drags it shut,
    /// on the edge strip it pulls it out. The drawer follows the finger and,
    /// on release, settles open or closed by where it is and how fast it was
    /// thrown — the same spring as a tap, so the two feel alike.
    private func drawerDrag(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10)
            .onChanged { value in
                if dragIsHorizontal == nil {
                    dragIsHorizontal = abs(value.translation.width) > abs(value.translation.height)
                }
                guard dragIsHorizontal == true else { return }
                dragTranslation = value.translation.width
            }
            .onEnded { value in
                defer { dragIsHorizontal = nil }
                guard dragIsHorizontal == true, dragTranslation != nil else {
                    dragTranslation = nil
                    return
                }
                let travel = value.translation.width
                let thrown = value.predictedEndTranslation.width
                let open: Bool
                if isPresented {
                    open = !(travel < -width * 0.35 || thrown < -width * 0.5)
                } else {
                    open = travel > width * 0.35 || thrown > width * 0.5
                }
                withAnimation(AMUXAnimation.drawer) {
                    isPresented = open
                    dragTranslation = nil
                }
            }
    }

    private func close() {
        isPresented = false
    }

    /// Close the drawer first, then ask the host to present SettingsView on the
    /// next runloop tick. Presenting the sheet from inside the drawer would
    /// tear it down on dismiss; routing through the host keeps the sheet alive
    /// even after the drawer animates away.
    private func handleSettingsTap() {
        close()
        DispatchQueue.main.async {
            onOpenSettings()
        }
    }
}

private struct SettingsRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Color.amux.onyx.opacity(0.04) : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct ShortcutLinkPresentation: Identifiable, Equatable {
    let id: String
    let url: URL
    let title: String

    init(url: URL, title: String) {
        self.id = url.absoluteString
        self.url = url
        self.title = title
    }
}
