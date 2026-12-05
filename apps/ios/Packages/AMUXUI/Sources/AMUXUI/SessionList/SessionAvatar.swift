import SwiftUI
import AMUXCore
import AMUXSharedUI

#if os(iOS)

/// One person or agent a session row draws in its avatar.
struct ParticipantPreview: Hashable, Identifiable {
    let actorID: String
    let displayName: String
    let isAgent: Bool
    let isCurrentUser: Bool
    /// Stored backend name (pi; legacy rows may hold old names) or nil.
    let defaultAgentType: String?
    var avatarURL: String? = nil

    var id: String { actorID }

    var glyph: String {
        if isAgent {
            return Self.initials(from: displayName, fallback: "AG")
        }
        return Self.initials(from: displayName, fallback: "·")
    }

    private static func initials(from name: String, fallback: String) -> String {
        let parts = name
            .split(whereSeparator: { $0.isWhitespace || $0 == "·" || $0 == "-" || $0 == "_" })
            .prefix(2)
        let joined = parts.compactMap { $0.first }.map(String.init).joined().uppercased()
        if !joined.isEmpty { return joined }
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty { return String(trimmed.prefix(2)).uppercased() }
        return fallback
    }
}

/// The leading avatar of a session row, after Telegram's chat list: a circle
/// for a one-to-one session (the other side's face), a rounded square tiled
/// with up to four faces for a group. The unread count sits on its top-right
/// corner and the live-activity dot on its bottom-right, so the text column
/// keeps the whole width for title and preview.
struct SessionAvatar: View {
    /// The faces to draw, the current user already left out unless they are
    /// alone in the session.
    let participants: [ParticipantPreview]
    let isGroup: Bool
    let unread: UnreadMarker
    let activity: SessionLiveActivity
    /// Drawn size; the chat feed uses a smaller face than the session list.
    var diameter: CGFloat = SessionAvatar.size

    static let size: CGFloat = 46
    static let maxTiles = 4
    private static let groupCorner: CGFloat = 10
    private static let tileGap: CGFloat = 1.5

    var body: some View {
        face
            .frame(width: diameter, height: diameter)
            .overlay(alignment: .topTrailing) { unreadBadge.offset(x: 6, y: -4) }
            .overlay(alignment: .bottomTrailing) { activityDot.offset(x: 1, y: 1) }
    }

    // MARK: Face

    @ViewBuilder
    private var face: some View {
        let shown = Array(participants.prefix(Self.maxTiles))
        if isGroup {
            mosaic(shown)
                .clipShape(RoundedRectangle(cornerRadius: Self.groupCorner, style: .continuous))
        } else if let one = shown.first {
            tile(one, fontSize: diameter < 40 ? 13 : 16)
                .clipShape(Circle())
        } else {
            Circle().fill(Color.amux.pebble)
        }
    }

    /// 1 face fills the square; 2 split it; 3 put one on the left and two
    /// stacked on the right; 4 make a grid.
    @ViewBuilder
    private func mosaic(_ shown: [ParticipantPreview]) -> some View {
        let gap = Self.tileGap
        switch shown.count {
        case 0:
            Color.amux.pebble
        case 1:
            tile(shown[0], fontSize: 16)
        case 2:
            HStack(spacing: gap) {
                tile(shown[0], fontSize: 12)
                tile(shown[1], fontSize: 12)
            }
            .background(Color.amux.mist)
        case 3:
            HStack(spacing: gap) {
                tile(shown[0], fontSize: 12)
                VStack(spacing: gap) {
                    tile(shown[1], fontSize: 9)
                    tile(shown[2], fontSize: 9)
                }
            }
            .background(Color.amux.mist)
        default:
            VStack(spacing: gap) {
                HStack(spacing: gap) {
                    tile(shown[0], fontSize: 9)
                    tile(shown[1], fontSize: 9)
                }
                HStack(spacing: gap) {
                    tile(shown[2], fontSize: 9)
                    tile(shown[3], fontSize: 9)
                }
            }
            .background(Color.amux.mist)
        }
    }

    private func tile(_ p: ParticipantPreview, fontSize: CGFloat) -> some View {
        let style = Self.style(for: p)
        return ZStack {
            Rectangle().fill(style.background)
            if let urlString = p.avatarURL, let url = URL(string: urlString) {
                AsyncImage(url: url) { phase in
                    if case .success(let image) = phase {
                        image.resizable().scaledToFill()
                    } else {
                        glyph(p, style: style, fontSize: fontSize)
                    }
                }
            } else {
                glyph(p, style: style, fontSize: fontSize)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
    }

    private func glyph(_ p: ParticipantPreview, style: Style, fontSize: CGFloat) -> some View {
        Text(p.glyph)
            .font(.system(size: fontSize, weight: .semibold))
            .tracking(-0.3)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .foregroundStyle(style.foreground)
            .padding(.horizontal, 2)
    }

    private struct Style {
        let background: Color
        let foreground: Color
    }

    private static func style(for p: ParticipantPreview) -> Style {
        if p.isCurrentUser {
            return Style(background: Color.amux.cinnabar, foreground: .white)
        }
        if p.isAgent {
            return Style(background: Color.amux.pebble, foreground: Color.amux.basalt)
        }
        // Same hash as the Members list, so a person keeps their colour
        // across screens.
        let palette: [Color] = [Color.amux.basalt, Color.amux.slate, Color.amux.onyx]
        let hash = abs(p.actorID.unicodeScalars.reduce(0) { $0 &+ Int($1.value) })
        return Style(background: palette[hash % palette.count], foreground: .white)
    }

    // MARK: Corner marks

    @ViewBuilder
    private var unreadBadge: some View {
        switch unread {
        case .none:
            EmptyView()
        case .dot:
            Circle()
                .fill(Color.amux.cinnabar)
                .frame(width: 11, height: 11)
                .overlay(Circle().stroke(Color.amux.mist, lineWidth: 2))
                .accessibilityLabel("Unread")
        case .count(let n):
            Text("\(n)")
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(.white)
                .padding(.horizontal, 5)
                .frame(minWidth: 19, minHeight: 19)
                .background(Capsule().fill(Color.amux.cinnabar))
                .overlay(Capsule().stroke(Color.amux.mist, lineWidth: 2))
                .accessibilityLabel("\(n) unread")
        }
    }

    /// Only drawn when there is something worth interrupting for: an agent
    /// working here, or an agent waiting on this person.
    @ViewBuilder
    private var activityDot: some View {
        if activity != .quiet {
            Circle()
                .fill(activity == .needsAttention ? Color.amux.cinnabar : Color.amux.sage)
                .frame(width: 10, height: 10)
                .breathingOpacity(active: true)
                .padding(2)
                .background(Circle().fill(Color.amux.mist))
                .accessibilityLabel(
                    activity == .needsAttention
                        ? Text("Waiting for you")
                        : Text("Agent working")
                )
        }
    }
}

#endif
