import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI

/// Where a drawer row leads. Everything but `sessions` and `apps` is a string
/// route on SessionsHome's stack (`route`); `sessions` pops to the root and
/// `apps` opens the apps sheet.
public enum NavDrawerDestination: String, CaseIterable, Sendable {
    case sessions
    case contacts
    case skills
    case documents
    case apps
    case ideas
    case shortcuts
    case mcp
    case env

    /// The `navigationPath` element this destination pushes, if any.
    public var route: String? {
        switch self {
        case .sessions, .apps: nil
        case .contacts: "members"
        case .skills: "skills"
        case .documents: "documents"
        case .ideas: "ideas"
        case .shortcuts: "shortcuts"
        case .mcp: "team-mcp"
        case .env: "team-env"
        }
    }

    var title: String {
        switch self {
        case .sessions: "会话"
        case .contacts: "联系人"
        case .skills: "技能"
        case .documents: "文档"
        case .apps: "应用"
        case .ideas: "想法"
        case .shortcuts: "快捷方式"
        case .mcp: "MCP"
        case .env: "密钥保险箱"
        }
    }

    /// The SF Symbol closest to the lucide icon the desktop's `NavRail`
    /// draws for the same row (named after each), so the two sidebars read
    /// alike.
    var symbol: String {
        switch self {
        case .sessions: "tray"              // Inbox
        case .contacts: "person.2"          // Users
        case .skills: "sparkles"            // Sparkles
        case .documents: "bookmark"         // Bookmark
        case .apps: "macwindow"             // AppWindow
        case .ideas: "lightbulb"            // Lightbulb
        case .shortcuts: "keyboard"         // Keyboard
        case .mcp: "powerplug"              // Plug
        case .env: "cube"                   // Box
        }
    }
}

/// The app's left drawer: the profile header, then the same destinations the
/// desktop's sidebar (`NavRail.tsx`) lists — everyday ones on top, the rest
/// folded under 更多.
public struct NavDrawer: View {
    @Binding var isPresented: Bool
    let currentActorID: String?
    let activeTeam: TeamSummary?
    /// The row drawn as current.
    let activeDestination: NavDrawerDestination
    /// Rows to leave out — destinations this deployment or team cannot
    /// serve (no apps feature, no Cloud API repository).
    let hiddenDestinations: Set<NavDrawerDestination>
    /// Supplies the apps row's count; nil with the apps feature off.
    let appsStore: TeamAppsStore?
    let onOpenSettings: () -> Void
    /// Called on the tick after the drawer starts closing.
    let onNavigate: (NavDrawerDestination) -> Void
    /// Whether a drag in from the leading edge opens the drawer. The host
    /// turns it off once a page is pushed, where that edge is the system's
    /// back swipe.
    let allowsEdgeOpen: Bool

    /// Horizontal finger travel of the drag in progress, nil when none is.
    /// Set only once the drag reads as horizontal, so a vertical scroll of
    /// the list never nudges the drawer.
    @State private var dragTranslation: CGFloat?
    @State private var dragIsHorizontal: Bool?

    public init(isPresented: Binding<Bool>,
                currentActorID: String? = nil,
                activeTeam: TeamSummary? = nil,
                activeDestination: NavDrawerDestination = .sessions,
                hiddenDestinations: Set<NavDrawerDestination> = [],
                appsStore: TeamAppsStore? = nil,
                onOpenSettings: @escaping () -> Void,
                onNavigate: @escaping (NavDrawerDestination) -> Void,
                allowsEdgeOpen: Bool = false) {
        self._isPresented = isPresented
        self.currentActorID = currentActorID
        self.activeTeam = activeTeam
        self.activeDestination = activeDestination
        self.hiddenDestinations = hiddenDestinations
        self.appsStore = appsStore
        self.onOpenSettings = onOpenSettings
        self.onNavigate = onNavigate
        self.allowsEdgeOpen = allowsEdgeOpen
    }

    /// The drawer stays mounted and parks off screen while closed, so opening
    /// it animates one offset instead of building the header and every row in
    /// the frame the slide starts. Its data loads while it is parked and
    /// refreshes only once a slide has finished — a reload landing mid-slide
    /// re-lays the list out under the animation.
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
                    // menu button; thin so row taps keep their edge.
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
                    // Simultaneous: as a plain `.gesture` the list's scroll
                    // view claims the touch, and the drawer only jumped at
                    // release instead of following the finger. The axis lock
                    // in `drawerDrag` keeps scrolling apart.
                    .simultaneousGesture(drawerDrag(width: drawerWidth))
            }
            .animation(AMUXAnimation.drawer, value: isPresented)
            .accessibilityHidden(!isPresented)
        }
        .task {
            await appsStore?.reload()
        }
        .task(id: isPresented) {
            guard isPresented else { return }
            // Past the open slide (`AMUXAnimation.drawer`, ~0.42s response).
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            await appsStore?.reload()
        }
    }

    // MARK: - Drawer layout

    /// The top inset is handed in rather than read inside: the drawer runs up
    /// under the status bar so it covers the navigation bar of the page below
    /// without that bar having to hide (and the page re-lay out) while the
    /// drawer slides. The bottom inset likewise, since the ground runs to the
    /// screen edge.
    private func drawer(width: CGFloat, topInset: CGFloat, bottomInset: CGFloat) -> some View {
        NavSidebarList(currentActorID: currentActorID,
                       activeTeam: activeTeam,
                       activeDestination: activeDestination,
                       hiddenDestinations: hiddenDestinations,
                       appsStore: appsStore,
                       topInset: topInset,
                       bottomInset: bottomInset,
                       onSelect: handleTap,
                       onOpenSettings: handleSettingsTap)
            .frame(width: width)
            .frame(maxHeight: .infinity, alignment: .top)
            .background(Color.amux.mist)
            .ignoresSafeArea()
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

    /// Close first, then hand the destination to the host on the next
    /// runloop tick: pushing or presenting in the same transaction as the
    /// close leaves the stack animating behind a drawer still on screen, and
    /// a sheet presented from inside the drawer would be torn down with it.
    private func handleTap(_ destination: NavDrawerDestination) {
        close()
        DispatchQueue.main.async {
            onNavigate(destination)
        }
    }

    private func handleSettingsTap() {
        close()
        DispatchQueue.main.async {
            onOpenSettings()
        }
    }
}

/// The profile header and the destination rows: the drawer's contents on a
/// phone, and the first column of the split layout on a wide screen.
struct NavSidebarList: View {
    let currentActorID: String?
    let activeTeam: TeamSummary?
    let activeDestination: NavDrawerDestination
    let hiddenDestinations: Set<NavDrawerDestination>
    let appsStore: TeamAppsStore?
    /// The drawer runs under the status bar and pads by hand; the sidebar
    /// column keeps its safe area and passes 0.
    var topInset: CGFloat = 0
    var bottomInset: CGFloat = 0
    /// The sidebar column is narrower than the drawer: the settings button
    /// shrinks to its gear so the name keeps its room.
    var compactHeader = false
    let onSelect: (NavDrawerDestination) -> Void
    let onOpenSettings: () -> Void

    @Query private var cachedActors: [CachedActor]
    @AppStorage("navDrawer.moreExpanded") private var moreExpanded = false

    // The desktop's order: 文档 sits first under 更多 there.
    private static let primary: [NavDrawerDestination] = [.sessions, .contacts, .skills, .apps]
    private static let more: [NavDrawerDestination] = [.documents, .ideas, .shortcuts, .mcp, .env]

    var body: some View {
        VStack(spacing: 0) {
            profileHeader
                .padding(.top, topInset)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(visible(Self.primary), id: \.self) { row($0) }
                    moreDivider
                        .padding(.top, 10)
                        .padding(.bottom, 4)
                    if moreExpanded {
                        ForEach(visible(Self.more), id: \.self) { row($0) }
                            .transition(.opacity)
                    }
                }
                .padding(.top, 10)
                .padding(.bottom, bottomInset + 16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }

    private func visible(_ rows: [NavDrawerDestination]) -> [NavDrawerDestination] {
        rows.filter { !hiddenDestinations.contains($0) && ($0 != .apps || appsStore != nil) }
    }

    // MARK: - Rows

    private func row(_ destination: NavDrawerDestination) -> some View {
        let isActive = destination == activeDestination
        return Button { onSelect(destination) } label: {
            HStack(spacing: 12) {
                Image(systemName: destination.symbol)
                    .font(.system(size: 15, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(isActive ? Color.amux.onyx : Color.amux.basalt)
                    .frame(width: 22)
                Text(destination.title)
                    .font(.system(size: 15, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(Color.amux.onyx)
                Spacer(minLength: 8)
                if let count = count(for: destination), count > 0 {
                    Text("\(count)")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(Color.amux.slate)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isActive ? Color.amux.pebble.opacity(0.7) : Color.clear)
            )
            .padding(.horizontal, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(DrawerRowButtonStyle())
        .accessibilityIdentifier("navDrawer.\(destination.rawValue)")
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    private func count(for destination: NavDrawerDestination) -> Int? {
        switch destination {
        case .apps: appsStore?.apps.count
        default: nil
        }
    }

    /// A hairline with 更多 floated in its middle, as on the desktop sidebar.
    /// Tapping folds the less-used destinations in or out; the choice sticks.
    private var moreDivider: some View {
        Button {
            withAnimation(.easeOut(duration: 0.2)) { moreExpanded.toggle() }
        } label: {
            HStack(spacing: 8) {
                hairline
                HStack(spacing: 4) {
                    Text("更多")
                        .font(.system(size: 11.5))
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(moreExpanded ? 180 : 0))
                }
                .foregroundStyle(Color.amux.slate)
                hairline
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("navDrawer.more")
        .accessibilityLabel("更多")
        .accessibilityValue(moreExpanded ? "已展开" : "已收起")
    }

    private var hairline: some View {
        Rectangle()
            .fill(Color.amux.hairline)
            .frame(height: 0.5)
            .frame(maxWidth: .infinity)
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
        Button(action: onOpenSettings) {
            HStack(spacing: 6) {
                Image(systemName: "gearshape")
                    .font(.system(size: 14, weight: .regular))

                if !compactHeader {
                    Text(appVersion)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))

                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                }
            }
            .fixedSize()
            .foregroundStyle(Color.amux.slate)
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .background(
                Capsule()
                    .fill(Color.amux.pebble.opacity(0.55))
            )
            .contentShape(Capsule())
        }
        .buttonStyle(DrawerRowButtonStyle())
        .accessibilityIdentifier("shortcuts.settingsButton")
        .accessibilityLabel("Settings")
    }

}

private struct DrawerRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Color.amux.onyx.opacity(0.04) : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
