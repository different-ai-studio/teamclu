import SwiftUI
import AMUXCore
import AMUXSharedUI

/// `"shortcuts"` on the root stack: the personal and team shortcut trees.
/// They used to be the drawer's whole body; the drawer is navigation now and
/// opens this from its 更多 group, as the desktop sidebar does.
struct ShortcutsScreen: View {
    @Bindable var store: ShortcutsStore

    @State private var expandedIDs: Set<String> = []
    @State private var presentedLink: ShortcutLinkPresentation?
    /// Set in the middle column of the wide layout: links open in the detail
    /// column instead of a full-screen cover.
    @Environment(\.columnRouteOpener) private var columnRouteOpener

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                section(title: "Personal", scope: .personal)
                section(title: "Team", scope: .team)

                if allRootNodesAreEmpty && !store.isLoading {
                    emptyState
                        .padding(.horizontal, 20)
                        .padding(.vertical, 40)
                }

                if let err = store.errorMessage {
                    Text(err)
                        .font(.system(size: 12))
                        .foregroundStyle(Color.amux.slate)
                        .padding(.horizontal, 20)
                        .padding(.top, 4)
                }
            }
            .padding(.top, 12)
            .padding(.bottom, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Color.amux.mist)
        .refreshable { await store.reload() }
        .overlay {
            if store.isLoading && allRootNodesAreEmpty {
                ProgressView().tint(Color.amux.basalt)
            }
        }
        .navigationTitle("快捷方式")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .task { await store.reload() }
        .fullScreenCover(item: $presentedLink) { link in
            ShortcutWebScreen(title: link.title, url: link.url) {
                presentedLink = nil
            }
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
                                    if let columnRouteOpener {
                                        columnRouteOpener.show(.link(url: url, title: title))
                                    } else {
                                        presentedLink = ShortcutLinkPresentation(url: url, title: title)
                                    }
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
