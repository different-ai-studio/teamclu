import SwiftUI

/// Press feedback for custom-label buttons. `.plain` gives a glyph or a
/// pill no visual response at all, which is most of why taps felt dead:
/// this shrinks the label a little and dims it while the finger is down,
/// springing back on release. Reduce Motion keeps the dim, drops the scale.
///
/// Not for `.toolbar` items — the system already wraps those in glass.
public struct PressableButtonStyle: ButtonStyle {
    var scale: CGFloat
    var pressedOpacity: Double

    public init(scale: CGFloat = 0.94, pressedOpacity: Double = 0.75) {
        self.scale = scale
        self.pressedOpacity = pressedOpacity
    }

    public func makeBody(configuration: Configuration) -> some View {
        PressableBody(configuration: configuration, scale: scale, pressedOpacity: pressedOpacity)
    }

    private struct PressableBody: View {
        let configuration: Configuration
        let scale: CGFloat
        let pressedOpacity: Double
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            let pressed = configuration.isPressed && isEnabled
            configuration.label
                .scaleEffect(pressed && !reduceMotion ? scale : 1)
                .opacity(pressed ? pressedOpacity : 1)
                .animation(pressed ? AMUXAnimation.micro : AMUXAnimation.fast, value: pressed)
        }
    }
}

/// Row press feedback: no scale (a full-width row shrinking reads as a
/// glitch), just a hairline-tinted wash over the row while pressed.
public struct RowPressButtonStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                Color.amux.onyx.opacity(configuration.isPressed ? 0.06 : 0)
                    .animation(configuration.isPressed ? AMUXAnimation.micro : .easeOut(duration: 0.25),
                               value: configuration.isPressed)
            )
    }
}

extension ButtonStyle where Self == PressableButtonStyle {
    /// Shrink-and-dim press feedback for custom-label buttons.
    public static var pressable: PressableButtonStyle { PressableButtonStyle() }
}

extension ButtonStyle where Self == RowPressButtonStyle {
    /// A wash over a full-width row while pressed.
    public static var rowPress: RowPressButtonStyle { RowPressButtonStyle() }
}
