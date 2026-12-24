import SwiftUI
import AMUXCore
import AMUXSharedUI

#if os(iOS)

/// The `@` picker that floats above the composer: the people and agents in
/// this session, each with the face the feed draws for them. Tapping a row
/// hands the `MentionTarget` back to the composer, which inserts an `@name`
/// token for a person or selects the agent.
///
/// It sits on the same glass as the composer pill and matches its width and
/// rounding, so the two read as one control. Faces carry the distinction —
/// a circle for a person, a rounded square for an agent — and the role is a
/// quiet trailing word, not a second line.
struct MentionsPopup: View {
    let candidates: [MentionTarget]
    let onTap: (MentionTarget) -> Void

    static let rowHeight: CGFloat = 48
    static let avatarSize: CGFloat = 30
    /// Five and a half rows, so a longer list shows there is more to scroll.
    static let maxVisibleRows: CGFloat = 5.5
    static let verticalInset: CGFloat = 6
    static let corner: CGFloat = 24

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(candidates) { target in
                    Button {
                        Haptics.tap()
                        onTap(target)
                    } label: {
                        MentionRow(target: target)
                    }
                    .buttonStyle(MentionRowPressStyle())
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityIdentifier("composer.mention.\(target.id)")
                }
            }
            .padding(.vertical, Self.verticalInset)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
        .frame(height: height)
        .liquidGlass(
            in: RoundedRectangle(cornerRadius: Self.corner, style: .continuous),
            interactive: false
        )
        .accessibilityIdentifier("composer.mentionsPopup")
    }

    /// A ScrollView takes all the height it is offered, so the card asks for
    /// exactly what its rows need, up to the cap.
    private var height: CGFloat {
        let rows = min(CGFloat(candidates.count), Self.maxVisibleRows)
        return rows * Self.rowHeight + Self.verticalInset * 2
    }
}

private struct MentionRow: View {
    let target: MentionTarget

    var body: some View {
        HStack(spacing: 12) {
            SessionAvatar(
                participants: [ParticipantPreview(
                    actorID: target.id,
                    displayName: target.displayName,
                    isAgent: target.kind == .agent,
                    isCurrentUser: false,
                    defaultAgentType: nil,
                    avatarURL: target.avatarURL
                )],
                isGroup: false,
                unread: .none,
                activity: .quiet,
                diameter: MentionsPopup.avatarSize,
                squareAgents: true
            )
            .accessibilityHidden(true)

            Text(target.displayName)
                .font(.system(size: 15, weight: .medium))
                .tracking(-0.1)
                .foregroundStyle(Color.amux.onyx)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 8)

            Text(roleLabel)
                .font(.system(size: 12))
                .foregroundStyle(Color.amux.slate)
                .lineLimit(1)
        }
        .padding(.horizontal, 14)
        .frame(height: MentionsPopup.rowHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var roleLabel: LocalizedStringKey {
        target.kind == .agent ? "Agent" : "Member"
    }
}

/// A soft wash inset from the card's edge while a row is held, rounded to
/// sit concentric inside the glass.
private struct MentionRowPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: MentionsPopup.corner - 8, style: .continuous)
                    .fill(Color.amux.onyx.opacity(configuration.isPressed ? 0.06 : 0))
                    .padding(.horizontal, 6)
            )
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

#Preview {
    VStack {
        Spacer()
        MentionsPopup(
            candidates: [
                MentionTarget(id: "a1", displayName: "mini", kind: .agent),
                MentionTarget(id: "m1", displayName: "fsle00", kind: .member),
                MentionTarget(id: "m2", displayName: "Weigan", kind: .member),
                MentionTarget(id: "m3", displayName: "亮亮", kind: .member),
                MentionTarget(id: "m4", displayName: "Haigang", kind: .member),
                MentionTarget(id: "m5", displayName: "丽姿", kind: .member),
            ],
            onTap: { _ in }
        )
        .padding(.horizontal, 12)
    }
    .background(Color.amux.mist)
}

#endif
