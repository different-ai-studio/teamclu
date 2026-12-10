import SwiftUI

/// A sheet's toolbar verb as an icon — ✕ to leave, ✓ to commit — instead of
/// a word. iOS 26 wraps each toolbar button in its own glass circle, and a
/// word ("Cancel", "取消") crowds it. The word stays as the accessibility
/// label, so VoiceOver and UI tests still find "Cancel" / "Save".
///
/// Follows DESIGN.md's toolbar rule: plain style, `.title3`, no extra glass.
public struct ToolbarIconButton: View {
    public enum Kind {
        /// Cancel / Done / Close — leaves without committing anything.
        case close
        /// Save / Add / Create / Invite — the sheet's one commit.
        case confirm
    }

    private let kind: Kind
    private let label: LocalizedStringKey
    private let action: () -> Void

    @Environment(\.isEnabled) private var isEnabled

    public init(_ kind: Kind, _ label: LocalizedStringKey, action: @escaping () -> Void) {
        self.kind = kind
        self.label = label
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: kind == .close ? "xmark" : "checkmark")
                .font(kind == .close ? .title3 : .title3.weight(.semibold))
                .foregroundStyle(color)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
    }

    private var color: Color {
        guard isEnabled else { return Color.amux.slate.opacity(0.5) }
        return kind == .close ? Color.amux.onyx : Color.amux.cinnabar
    }
}
