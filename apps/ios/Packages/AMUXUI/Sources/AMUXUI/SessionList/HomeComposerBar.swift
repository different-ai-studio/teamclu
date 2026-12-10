import SwiftUI
import AMUXCore
import AMUXSharedUI

/// Pinned under the session list: the way into a new session.
///
/// One tall pill — `+` · the placeholder · mic — and the default agent's face
/// beside it, after 灵光's bar. The placeholder is a stand-in, not a text
/// field: tapping it opens `NewSessionSheet` with the keyboard already up,
/// which is where the agent, workspace, idea and app are chosen. The mic
/// skips all of that and hands a spoken take straight to the default agent.
/// `+` opens the photo/file sheet; whatever is picked opens a new session
/// with it attached. The face opens the default-agent picker.
struct HomeComposerBar: View {
    /// The default agent's name for the placeholder, nil when there is none
    /// yet (no agents, or a default that is no longer reachable).
    let agentName: String?
    /// Drawn on the disc at the far right; nil draws the placeholder glyph.
    var agent: ComposerAgentButton.Agent? = nil
    /// Nil where there is no zoom source to match (an app's page).
    var transitionNamespace: Namespace.ID? = nil
    /// Replaces the "Message <agent>…" placeholder.
    var placeholderOverride: String? = nil
    let onCompose: () -> Void
    /// Nil hides the mic.
    var onVoice: (() -> Void)? = nil
    /// Nil hides `+`.
    var onPickAttachments: (([URL]) -> Void)? = nil
    /// Nil hides the agent disc.
    var onAgentTap: (() -> Void)? = nil

    @State private var showPlusSheet = false

    var body: some View {
        LiquidGlassContainer(spacing: 10) {
                HStack(spacing: 0) {
                    if onPickAttachments != nil {
                        Button {
                            Haptics.tap()
                            showPlusSheet = true
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 20, weight: .regular))
                                .foregroundStyle(Color.amux.onyx)
                                .frame(width: ComposerMetrics.innerButton,
                                       height: ComposerMetrics.innerButton)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.pressable)
                        .accessibilityLabel("Attach")
                        .accessibilityIdentifier("sessions.plusButton")
                    }

                    Button(action: onCompose) {
                        HStack {
                            Text(placeholder)
                                .font(.body)
                                .foregroundStyle(Color.amux.slate)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.leading, onPickAttachments == nil ? 14 : 4)
                        .frame(maxHeight: .infinity)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(PressableButtonStyle(scale: 0.98, pressedOpacity: 0.7))
                    .accessibilityLabel("New Session")
                    .accessibilityIdentifier("sessions.composerField")

                    if let onVoice {
                        Button {
                            Haptics.tap()
                            onVoice()
                        } label: {
                            Image(systemName: "mic")
                                .font(.system(size: 20, weight: .regular))
                                .foregroundStyle(Color.amux.onyx)
                                .frame(width: ComposerMetrics.innerButton,
                                       height: ComposerMetrics.innerButton)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.pressable)
                        .accessibilityLabel("Voice")
                        .accessibilityIdentifier("sessions.voiceButton")
                    }

                    if let onAgentTap {
                        ComposerAgentButton(
                            agent: agent,
                            accessibilityLabel: Text("Default Agent"),
                            action: onAgentTap
                        )
                        .padding(.leading, 2)
                    }
                }
                .padding(.leading, 6)
                .padding(.trailing, onAgentTap == nil ? 6 : ComposerMetrics.discInset)
                .frame(height: ComposerMetrics.barHeight)
                .liquidGlass(in: Capsule())
                .modifier(OptionalTransitionSource(namespace: transitionNamespace))
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        // Into the home-indicator reserve, to the same 22pt off the screen
        // edge that SessionDetailView's resting composer sits at — so the bar
        // doesn't jump when a session pushes in over it.
        .padding(.bottom, -12)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sessions.composerBar")
        .sheet(isPresented: $showPlusSheet) {
            ComposerPlusSheet { urls in onPickAttachments?(urls) }
                .presentationDetents([.height(ComposerPlusSheet.preferredHeight)])
                .presentationDragIndicator(.visible)
        }
    }

    private var placeholder: String {
        if let placeholderOverride { return placeholderOverride }
        guard let agentName, !agentName.isEmpty else { return String(localized: "Message") }
        return String(localized: "Message \(agentName)…")
    }
}

private struct OptionalTransitionSource: ViewModifier {
    let namespace: Namespace.ID?

    func body(content: Content) -> some View {
        if let namespace {
            content.matchedTransitionSource(id: "newSession", in: namespace)
        } else {
            content
        }
    }
}
