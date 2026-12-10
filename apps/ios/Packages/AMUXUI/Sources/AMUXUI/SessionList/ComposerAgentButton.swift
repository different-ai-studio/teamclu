import SwiftUI
import AMUXCore
import AMUXSharedUI

/// Metrics both composers share, so the home bar and a session's bar line
/// up when one pushes in over the other.
enum ComposerMetrics {
    /// Height of the pill at rest.
    static let barHeight: CGFloat = 56
    /// Hit target for the `+` and mic inside the pill.
    static let innerButton: CGFloat = 44
    /// Gap between the agent disc and the pill's edge: the disc sits inside
    /// the pill, flush right, as on 灵光's bar.
    static let discInset: CGFloat = 4
    static let discDiameter: CGFloat = barHeight - 2 * discInset
}

/// The disc at the right end of a composer's pill, inside it: whose agent
/// the bar is talking to, as that agent's face. Home shows the default agent and opens the
/// default picker; a session shows the first addressed agent (with a count
/// when there are more) and opens the agents sheet.
struct ComposerAgentButton: View {
    struct Agent: Equatable {
        let id: String
        let displayName: String
    }

    /// Nil draws a placeholder glyph (no agent yet / none addressed).
    let agent: Agent?
    var extraCount: Int = 0
    let accessibilityLabel: Text
    let action: () -> Void

    var body: some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            face
                .frame(width: ComposerMetrics.discDiameter, height: ComposerMetrics.discDiameter)
                // A raised paper disc on the glass pill, not a second glass
                // control beside it.
                .background(Circle().fill(Color.amux.paper))
                .overlay(Circle().stroke(Color.amux.hairline, lineWidth: 0.5))
                .shadow(color: Color.black.opacity(0.06), radius: 3, y: 1)
                .overlay(alignment: .topTrailing) {
                    if extraCount > 0 {
                        Text("+\(extraCount)")
                            .font(.system(size: 10, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 4)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(Capsule().fill(Color.amux.cinnabar))
                            .offset(x: 2, y: -2)
                    }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.pressable)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier("composer.agentDisc")
    }

    @ViewBuilder
    private var face: some View {
        if let agent {
            SessionAvatar(
                participants: [ParticipantPreview(
                    actorID: agent.id,
                    displayName: agent.displayName,
                    isAgent: true,
                    isCurrentUser: false,
                    defaultAgentType: nil
                )],
                isGroup: false,
                unread: .none,
                activity: .quiet,
                diameter: ComposerMetrics.discDiameter - 8
            )
        } else {
            Image(systemName: "sparkles")
                .font(.system(size: 20, weight: .regular))
                .foregroundStyle(Color.amux.basalt)
        }
    }
}

/// Picks the viewer's personal default agent — the one the home bar, voice,
/// and a new session start with. Writes the member default (the team
/// default stays an admin setting in Settings).
struct DefaultAgentPickerSheet: View {
    let agents: [ConnectedAgent]
    let selectedID: String?
    let onSelect: (String) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if agents.isEmpty {
                    Text("No agents yet")
                        .foregroundStyle(Color.amux.slate)
                } else {
                    ForEach(agents) { agent in
                        Button {
                            Haptics.tap()
                            onSelect(agent.id)
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                SessionAvatar(
                                    participants: [ParticipantPreview(
                                        actorID: agent.id,
                                        displayName: agent.displayName,
                                        isAgent: true,
                                        isCurrentUser: false,
                                        defaultAgentType: agent.defaultAgentType
                                    )],
                                    isGroup: false,
                                    unread: .none,
                                    activity: .quiet,
                                    diameter: 36
                                )
                                Text(agent.displayName)
                                    .font(.body)
                                    .foregroundStyle(Color.amux.onyx)
                                    .lineLimit(1)
                                Spacer()
                                if agent.id == selectedID {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(Color.amux.cinnabar)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.rowPress)
                        .accessibilityIdentifier("defaultAgentPicker.row")
                    }
                }
            }
            .navigationTitle("Default Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.title3)
                            .foregroundStyle(Color.amux.slate)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}
