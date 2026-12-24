import SwiftUI
import AMUXCore
import AMUXSharedUI

/// How a list in the middle column of the three-column layout opens a row.
/// On a phone the list is a page of one stack and a row pushes or presents;
/// in the split layout the row must fill the detail column instead, which a
/// link in the middle column does not do on its own. Lists that see an opener
/// use it, and draw the row it reports as selected.
public struct ColumnRouteOpener {
    /// Shows `route` (a `navigationPath` element such as `"actor:<id>"`) at
    /// the root of the detail column.
    public let open: (String) -> Void
    /// Shows a row that has no route of its own (a skill, a file, a link):
    /// the list hands over what it already loaded.
    let show: (ColumnDetail) -> Void
    /// The route or `ColumnDetail.key` at the root of the detail column.
    public let selected: String?
}

/// A detail-column page for a row that is not addressed by a route string.
enum ColumnDetail: Equatable {
    case skill(TeamSkillRecord)
    case mcp(TeamMcpServerRecord)
    case env(TeamEnvSecretRecord)
    case app(TeamAppRecord)
    case document(TeamDocumentFile)
    case link(url: URL, title: String)

    /// Stable per row, for the selected wash and for resetting the page.
    var key: String {
        switch self {
        case .skill(let s): "skill:\(s.id)"
        case .mcp(let m): "mcp:\(m.id)"
        case .env(let e): "env:\(e.keyId)"
        case .app(let a): "app:\(a.id)"
        case .document(let f): "document:\(f.path)"
        case .link(let url, _): "link:\(url.absoluteString)"
        }
    }
}

extension EnvironmentValues {
    /// Nil everywhere but the middle column of the three-column layout.
    @Entry public var columnRouteOpener: ColumnRouteOpener? = nil
}

extension View {
    /// The selected-row wash used in the middle column: the press wash of
    /// `.rowPress`, held, inset from the column's edges.
    func columnSelectionBackground(_ isSelected: Bool) -> some View {
        listRowBackground(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.amux.onyx.opacity(isSelected ? 0.06 : 0))
                .padding(.horizontal, 6)
        )
    }
}
