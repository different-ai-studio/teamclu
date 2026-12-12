// apps/ios/AMUXLiveActivity/AgentTurnLiveActivity.swift
import ActivityKit
import SwiftUI
import WidgetKit
import AMUXSharedUI

/// An agent's turn on the lock screen and in the Dynamic Island: who is
/// working on what, whether it is waiting on you, and its latest line.
/// Colours follow the session list's dot — sage running, cinnabar waiting.
struct AgentTurnLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentTurnAttributes.self) { context in
            // System background and primary/secondary text: the lock screen
            // renders this over the wallpaper in light and dark alike, and a
            // fixed paper tint washed the text out. Colour marks state only.
            LockScreenView(attributes: context.attributes, state: context.state, isStale: context.isStale)
                .widgetURL(context.attributes.sessionURL)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    PhaseDot(phase: context.state.phase, isStale: context.isStale)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.updatedAt, style: .relative)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: 64, alignment: .trailing)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.agentName)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(PhaseText.label(context.state.phase, isStale: context.isStale))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PhaseDot.color(context.state.phase, isStale: context.isStale))
                        if !context.state.line.isEmpty {
                            Text(context.state.line)
                                .font(.caption)
                                .lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                PhaseDot(phase: context.state.phase, isStale: context.isStale)
            } compactTrailing: {
                Text(PhaseText.short(context.state.phase, isStale: context.isStale))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PhaseDot.color(context.state.phase, isStale: context.isStale))
            } minimal: {
                PhaseDot(phase: context.state.phase, isStale: context.isStale)
            }
            .widgetURL(context.attributes.sessionURL)
            .keylineTint(PhaseDot.color(context.state.phase, isStale: context.isStale))
        }
    }
}

private struct LockScreenView: View {
    let attributes: AgentTurnAttributes
    let state: AgentTurnAttributes.ContentState
    let isStale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                PhaseDot(phase: state.phase, isStale: isStale)
                Text(attributes.agentName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                Text(PhaseText.label(state.phase, isStale: isStale))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PhaseDot.color(state.phase, isStale: isStale))
                Spacer(minLength: 4)
                Text(state.updatedAt, style: .relative)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            Text(attributes.sessionTitle)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            if !state.line.isEmpty {
                Text(state.line)
                    .font(.footnote)
                    .foregroundStyle(.primary)
                    .lineLimit(2)
            }
        }
        .padding(16)
    }
}

private struct PhaseDot: View {
    let phase: AgentTurnAttributes.ContentState.Phase
    let isStale: Bool

    /// Stale (no update past `staleDate`): whatever the last phase said is no
    /// longer known to hold — the turn may have ended or the approval been
    /// answered while nothing could tell us — so it loses its colour.
    static func color(_ phase: AgentTurnAttributes.ContentState.Phase, isStale: Bool) -> Color {
        if isStale && phase != .done { return .secondary }
        switch phase {
        case .running: return Color.amux.sage
        case .waitingApproval: return Color.amux.cinnabar
        case .done: return Color.amux.sage
        }
    }

    var body: some View {
        Group {
            if phase == .done {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption)
            } else {
                Circle().frame(width: 8, height: 8)
            }
        }
        .foregroundStyle(Self.color(phase, isStale: isStale))
    }
}

private enum PhaseText {
    /// A stale approval says "No recent updates" like a stale run: an hour
    /// on, "Needs your approval" was almost always false (the daemon times
    /// approvals out after 30 minutes) and sent people to a session with
    /// nothing to approve.
    static func label(_ phase: AgentTurnAttributes.ContentState.Phase, isStale: Bool) -> String {
        if isStale && phase != .done { return String(localized: "No recent updates") }
        switch phase {
        case .running: return String(localized: "Working")
        case .waitingApproval: return String(localized: "Needs your approval")
        case .done: return String(localized: "Done")
        }
    }

    static func short(_ phase: AgentTurnAttributes.ContentState.Phase, isStale: Bool) -> String {
        if isStale && phase != .done { return String(localized: "No updates") }
        switch phase {
        case .running: return String(localized: "Working")
        case .waitingApproval: return String(localized: "Approve")
        case .done: return String(localized: "Done")
        }
    }
}
