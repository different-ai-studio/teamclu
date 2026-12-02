import SwiftUI
import AMUXCore
import AMUXSharedUI

/// The two kinds of actor, as the UI names them: a member (员工) or an agent
/// (智能体). One place, so the filter, the list sections, the row pills and
/// the detail page cannot drift apart again ("Human" / "Humans" /
/// "Agent actors" each had their own translation before).
enum ActorKindLabel {
    static var member: String {
        String(localized: "actor.kind.member", defaultValue: "Member")
    }

    static var agent: String {
        String(localized: "actor.kind.agent", defaultValue: "Agent")
    }

    static func text(for actor: CachedActor) -> String {
        if actor.isMember { return member }
        if actor.isAgent { return agent }
        return actor.actorType.capitalized
    }
}

/// An actor's account status (`members.status` / `agents.status`) as an
/// icon. The raw value ("active", "invited", …) used to be printed as is,
/// untranslated; the label still reaches VoiceOver.
struct ActorStatusIcon: View {
    let status: String?

    var body: some View {
        if let style {
            Image(systemName: style.symbol)
                .font(.body)
                .foregroundStyle(style.color)
                .accessibilityLabel(Text(style.label))
        } else {
            Text("—").foregroundStyle(.secondary)
        }
    }

    private struct Style {
        let symbol: String
        let color: Color
        let label: String
    }

    private var style: Style? {
        switch status?.lowercased() {
        case "active":
            return Style(symbol: "checkmark.circle.fill", color: Color.amux.sage,
                         label: String(localized: "actor.status.active", defaultValue: "Active"))
        case "invited":
            return Style(symbol: "envelope.badge", color: Color.amux.basalt,
                         label: String(localized: "actor.status.invited", defaultValue: "Invited"))
        case "disabled":
            return Style(symbol: "nosign", color: Color.amux.slate,
                         label: String(localized: "actor.status.disabled", defaultValue: "Disabled"))
        case "archived":
            return Style(symbol: "archivebox", color: Color.amux.slate,
                         label: String(localized: "actor.status.archived", defaultValue: "Archived"))
        case .some(let raw) where !raw.isEmpty:
            return Style(symbol: "questionmark.circle", color: Color.amux.slate, label: raw)
        default:
            return nil
        }
    }
}
