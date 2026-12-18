import SwiftUI
import AMUXCore
import AMUXSharedUI

/// Row bodies shared by an actor's installed-resource list
/// (`ActorResourceListView`) and the team-wide catalogs the drawer opens
/// (`TeamResourceCatalogView`).

/// Small mono tag — `INSTALLED`, `UPDATE`, `LOCAL`. Raw text, no pill: the
/// design reserves pills for where text alone would not read.
struct TeamResourceTag: View {
    let text: String
    var isAccent = false

    var body: some View {
        Text(text)
            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
            .tracking(0.6)
            .foregroundStyle(isAccent ? Color.amux.cinnabar : Color.amux.slate)
    }
}

struct TeamSkillRow: View {
    let skill: TeamSkillRecord
    /// Catalog rows mark what the viewer has; an actor's own list is all
    /// installed already, so it leaves the tag off.
    var showsInstalled = false
    var showsWhenToUse = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(skill.slug)
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.amux.onyx)
                if skill.hasUpdate {
                    TeamResourceTag(text: "UPDATE", isAccent: true)
                }
                Spacer(minLength: 4)
                if showsInstalled && skill.installed {
                    TeamResourceTag(text: "已安装")
                }
                if let v = skill.installedVersion {
                    Text("v\(v)")
                        .font(.caption).monospacedDigit()
                        .foregroundStyle(Color.amux.slate)
                }
            }
            if !skill.summary.isEmpty {
                Text(skill.summary)
                    .font(.caption)
                    .foregroundStyle(Color.amux.basalt)
                    .lineLimit(2)
            }
            if showsWhenToUse && !skill.whenToUse.isEmpty {
                Text(skill.whenToUse)
                    .font(.caption2)
                    .foregroundStyle(Color.amux.slate)
                    .lineLimit(3)
            }
        }
        .padding(.vertical, 2)
    }
}

struct TeamMcpServerRow: View {
    let server: TeamMcpServerRecord
    var showsInstalled = false
    var showsDescription = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(server.name)
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.amux.onyx)
                Spacer(minLength: 4)
                if showsInstalled && server.installed {
                    TeamResourceTag(text: "已安装")
                }
                TeamResourceTag(text: server.transport.uppercased())
            }
            if showsDescription, let description = server.description, !description.isEmpty {
                Text(description)
                    .font(.caption)
                    .foregroundStyle(Color.amux.basalt)
                    .lineLimit(2)
            }
            // `local` runs a command, `remote` hits a URL — exactly one is
            // populated, so show whichever it is.
            if let detail = server.command ?? server.url, !detail.isEmpty {
                Text(detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(Color.amux.slate)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        .padding(.vertical, 2)
    }
}

struct TeamEnvKeyRow: View {
    let key: TeamEnvSecretRecord

    var body: some View {
        HStack {
            Text(key.keyId)
                .font(.callout.monospaced())
                .foregroundStyle(Color.amux.onyx)
            Spacer(minLength: 8)
            if let updated = key.updatedAt {
                Text(updated, style: .date)
                    .font(.caption)
                    .foregroundStyle(Color.amux.slate)
            }
        }
    }
}
