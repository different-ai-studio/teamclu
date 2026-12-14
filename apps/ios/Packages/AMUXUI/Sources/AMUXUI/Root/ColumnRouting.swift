import SwiftUI
import AMUXSharedUI

/// How a list in the middle column of the three-column layout opens a row.
/// On a phone the list is a page of one stack and a `NavigationLink(value:)`
/// pushes; in the split layout the row must fill the detail column instead,
/// which a link in the middle column does not do on its own. Lists that see
/// an opener use it, and draw the row it reports as selected.
public struct ColumnRouteOpener {
    /// Shows `route` (a `navigationPath` element such as `"actor:<id>"`) at
    /// the root of the detail column.
    public let open: (String) -> Void
    /// The route at the root of the detail column, if any.
    public let selected: String?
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
