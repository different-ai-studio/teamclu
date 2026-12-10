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
    /// The chat feed draws an agent as a rounded square and a person as a
    /// circle, so who is a machine reads at a glance. Off in the session
    /// list, where the rounded square already means "group".
    var squareAgents: Bool = false

    static let size: CGFloat = 46
    static let maxTiles = 4
    private static let groupCorner: CGFloat = 10
    private static let tileGap: CGFloat = 1.5

    var body: some View {
        face
            .frame(width: diameter, height: diameter)
            .overlay { if activity == .running { runningRing } }
            .overlay(alignment: .topTrailing) {
                unreadBadge
                    .offset(x: 6, y: -4)
                    .animation(AMUXAnimation.fast, value: unread)
            }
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
            if squareAgents && one.isAgent {
                tile(one, fontSize: diameter < 40 ? 13 : 16)
                    .clipShape(RoundedRectangle(cornerRadius: diameter * 0.28, style: .continuous))
            } else {
                tile(one, fontSize: diameter < 40 ? 13 : 16)
                    .clipShape(Circle())
            }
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
        // A soft tint with ink of the same hue, picked by a hash of the
        // actor id so a person keeps their colour between the list and the
        // chat. Dark grey faces read heavy against the paper bubbles.
        let hash = abs(p.actorID.unicodeScalars.reduce(0) { $0 &+ Int($1.value) })
        return personPalette[hash % personPalette.count]
    }

    /// Muted sage, clay, sand, blue-grey and plum: quiet enough for the Hai
    /// palette, distinct enough to tell people apart.
    private static let personPalette: [Style] = [
        Style(background: tint(light: 0xDDE5D6, dark: 0x34402E), foreground: tint(light: 0x4E6A40, dark: 0xB9CDAA)),
        Style(background: tint(light: 0xEEDCD2, dark: 0x4A332A), foreground: tint(light: 0x9A553F, dark: 0xE3B8A6)),
        Style(background: tint(light: 0xECE3CC, dark: 0x453D2A), foreground: tint(light: 0x7A6534, dark: 0xDCCB9C)),
        Style(background: tint(light: 0xDAE1E6, dark: 0x2F3940), foreground: tint(light: 0x4A5E6E, dark: 0xB4C6D3)),
        Style(background: tint(light: 0xE6DAE1, dark: 0x41323B), foreground: tint(light: 0x74526A, dark: 0xD5B7CA)),
    ]

    private static func tint(light: UInt32, dark: UInt32) -> Color {
        func color(_ hex: UInt32) -> UIColor {
            UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1
            )
        }
        return Color(UIColor { $0.userInterfaceStyle == .dark ? color(dark) : color(light) })
    }

    /// 2pt outside the face with a 1.5pt gap, so the ring never covers it.
    @ViewBuilder
    private var runningRing: some View {
        let inset: CGFloat = -3.5
        Group {
            if isGroup {
                AvatarRunningRing(shape: RoundedRectangle(cornerRadius: Self.groupCorner + 3.5, style: .continuous))
            } else if squareAgents, participants.first?.isAgent == true {
                AvatarRunningRing(shape: RoundedRectangle(cornerRadius: diameter * 0.28 + 3.5, style: .continuous))
            } else {
                AvatarRunningRing(shape: Circle())
            }
        }
        .padding(inset)
        .accessibilityLabel(Text("Agent working"))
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
                .contentTransition(.numericText(value: Double(n)))
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(.white)
                .padding(.horizontal, 5)
                .frame(minWidth: 19, minHeight: 19)
                .background(Capsule().fill(Color.amux.cinnabar))
                .overlay(Capsule().stroke(Color.amux.mist, lineWidth: 2))
                .accessibilityLabel("\(n) unread")
        }
    }

    /// An agent waiting on this person. An agent mid-turn draws
    /// `runningRing` around the face instead.
    @ViewBuilder
    private var activityDot: some View {
        if activity == .needsAttention {
            Circle()
                .fill(Color.amux.cinnabar)
                .frame(width: 10, height: 10)
                .breathingOpacity(active: true)
                .padding(2)
                .background(Circle().fill(Color.amux.mist))
                .accessibilityLabel(Text("Waiting for you"))
        }
    }
}

/// A sage comet circling the face while an agent is mid-turn: a bright head
/// fading into a faint track, in the face's own shape (circle or rounded
/// square), sitting just outside it on the list background.
private struct AvatarRunningRing<S: InsettableShape>: View {
    let shape: S
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var period: Double { 1.6 }

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let turn = reduceMotion ? 0 : (t / period).truncatingRemainder(dividingBy: 1)
            let start = Angle.degrees(turn * 360)
            ZStack {
                shape.strokeBorder(Color.amux.sage.opacity(0.18), lineWidth: 2)
                shape.strokeBorder(
                    AngularGradient(
                        stops: [
                            .init(color: Color.amux.sage.opacity(0), location: 0),
                            .init(color: Color.amux.sage.opacity(0), location: 0.55),
                            .init(color: Color.amux.sage, location: 1),
                        ],
                        center: .center,
                        startAngle: start,
                        endAngle: start + .degrees(360)
                    ),
                    lineWidth: 2
                )
            }
        }
        .allowsHitTesting(false)
    }
}

#endif
