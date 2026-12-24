import SwiftUI
import AMUXSharedUI

/// The frame around a full-screen picture: black backdrop, the app's ✕ in
/// the leading toolbar slot (as `AttachmentPreviewSheet`), any actions on the
/// trailing side, and swipe down to close.
///
/// The ✕ used to be a hand-placed `xmark.circle.fill` 56 pt from the top —
/// off the toolbar line and in a style no other screen uses — and the only
/// way out (TestFlight build 90).
struct ImageViewerScaffold<Content: View, Actions: View>: View {
    @Environment(\.dismiss) private var dismiss
    @ViewBuilder let content: () -> Content
    @ViewBuilder let actions: () -> Actions

    /// Downward drag while the picture is at 1×.
    @State private var dragOffset: CGFloat = 0
    /// Any page currently zoomed in; then a drag pans instead of closing.
    @State private var isZoomed = false

    init(@ViewBuilder content: @escaping () -> Content,
         @ViewBuilder actions: @escaping () -> Actions) {
        self.content = content
        self.actions = actions
    }

    private static var dismissDistance: CGFloat { 120 }

    /// 1 at rest, fading as the picture is pulled down.
    private var backdropOpacity: Double {
        1 - min(Double(dragOffset) / 400, 0.6)
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black
                    .opacity(backdropOpacity)
                    .ignoresSafeArea()
                content()
                    .offset(y: dragOffset)
                    .scaleEffect(1 - min(dragOffset / 2000, 0.15))
            }
            .simultaneousGesture(swipeDown, including: isZoomed ? .none : .all)
            .onPreferenceChange(ImageViewerZoomedKey.self) { isZoomed = $0 }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    ToolbarIconButton(.close, "Done") { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    actions()
                }
            }
            .toolbarBackground(.hidden, for: .navigationBar)
        }
        .preferredColorScheme(.dark)
        .presentationBackground(.clear)
    }

    private var swipeDown: some Gesture {
        DragGesture(minimumDistance: 20)
            .onChanged { value in
                let t = value.translation
                // Vertical and downward only: a sideways swipe turns the page.
                guard t.height > 0, abs(t.height) > abs(t.width) else {
                    if dragOffset != 0 { dragOffset = 0 }
                    return
                }
                dragOffset = t.height
            }
            .onEnded { value in
                let flung = value.predictedEndTranslation.height > Self.dismissDistance * 2.5
                if dragOffset > Self.dismissDistance || (dragOffset > 0 && flung) {
                    dismiss()
                } else {
                    withAnimation(.spring(duration: 0.3)) { dragOffset = 0 }
                }
            }
    }
}

extension ImageViewerScaffold where Actions == EmptyView {
    init(@ViewBuilder content: @escaping () -> Content) {
        self.init(content: content, actions: { EmptyView() })
    }
}

/// Whether any `ZoomableContainer` under the viewer is zoomed in.
struct ImageViewerZoomedKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}
