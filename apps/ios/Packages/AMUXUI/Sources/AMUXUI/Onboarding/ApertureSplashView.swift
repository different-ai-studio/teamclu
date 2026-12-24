import SwiftUI
import UIKit

/// Splash shown while `AppOnboardingCoordinator.bootstrap()` runs.
///
/// Draws the TeamClu mark — "缺口 / The Aperture", a ring broken at the upper
/// right with a coral dot resting in the notch — and animates it once: the dot
/// leaves the notch, travels one lap of the ring, and settles back into it.
///
/// The ring itself never changes. The brand kit also describes a completion
/// state where the ring closes behind the returning dot; that is deliberately
/// not implemented here, because the splash reads better as a mark that stays
/// itself while something loads behind it.
///
/// The lap is a Core Animation animation, not a SwiftUI one. SwiftUI advances
/// its animations on the main thread, one frame at a time, and the main thread
/// is exactly what is busy while the splash is up: bootstrap usually finishes
/// mid-lap and `RootView` is then built underneath, stalling the main thread
/// for 100–200 ms at a time. Measured on a cold launch, a SwiftUI-driven lap
/// dropped 27–39 of its ~168 frames. Core Animation runs a committed animation
/// in the render server, so the dot keeps moving however long the app's own
/// main thread is blocked. Keep it that way: do not drive the dot from
/// SwiftUI state.
///
/// Vector rather than sliced PNGs. The old lobster splash composited three
/// image slices so its claws could pivot, which bounds the animation to what
/// was sliced in advance; a dot travelling the ring cannot be expressed that
/// way at all. Drawing it keeps the mark sharp at any size and makes the
/// geometry below the brand spec verbatim.
///
/// Geometry is the kit's, against its 120-unit viewBox, scaled to `size`:
///   ring   centre (60,60) · radius 38 · stroke 12 · round caps
///   notch  centred on -45° (upper right), 60° wide
///   dot    radius 9, sitting on the ring line at -45°
public struct ApertureSplashView: View {
    /// One unhurried lap. Eased at both ends so the dot leaves and rejoins the
    /// notch rather than starting and stopping dead.
    static let lapDuration: Double = 2.8

    @Environment(\.colorScheme) private var colorScheme

    private let size: CGFloat
    private let onLapFinished: (() -> Void)?

    @State private var lapStarted = false

    /// - Parameter onLapFinished: called once the dot has completed its lap and
    ///   settled back in the notch. Callers that would otherwise tear the
    ///   splash down the instant their work finishes use this to let the
    ///   animation actually play — bootstrap can complete in well under a lap.
    public init(size: CGFloat = 240, onLapFinished: (() -> Void)? = nil) {
        self.size = size
        self.onLapFinished = onLapFinished
    }

    public var body: some View {
        ZStack {
            Color(.systemBackground).ignoresSafeArea()

            VStack(spacing: 28) {
                ApertureMark(
                    ringColor: colorScheme == .dark ? ApertureLayerView.Brand.cream : ApertureLayerView.Brand.ink,
                    lapStarted: lapStarted,
                    lapDuration: Self.lapDuration
                )
                .frame(width: size, height: size)

                VStack(spacing: 12) {
                    Text("Setting up TeamClu")
                        .font(.system(.headline, design: .rounded, weight: .medium))
                        .foregroundStyle(.primary)

                    // Carries the "still working" signal once the dot has
                    // parked, so a slow bootstrap never looks frozen.
                    Image(systemName: "ellipsis")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                        .symbolEffect(.variableColor.iterative, options: .repeating)
                }
            }
        }
        .task {
            // Let the first frame land before starting, so the dot is visible
            // at rest in the notch rather than mid-lap on appear.
            try? await Task.sleep(for: .milliseconds(80))
            lapStarted = true
            try? await Task.sleep(for: .seconds(Self.lapDuration))
            onLapFinished?()
        }
    }
}

/// Hosts `ApertureLayerView`. SwiftUI only hands over the colour and the
/// moment to start; the lap itself belongs to Core Animation.
private struct ApertureMark: UIViewRepresentable {
    let ringColor: UIColor
    let lapStarted: Bool
    let lapDuration: Double

    func makeUIView(context: Context) -> ApertureLayerView {
        ApertureLayerView()
    }

    func updateUIView(_ view: ApertureLayerView, context: Context) {
        view.ringColor = ringColor
        if lapStarted {
            view.startLapIfNeeded(duration: lapDuration)
        }
    }
}

final class ApertureLayerView: UIView {
    enum Brand {
        /// #1a1a14 — the ring on light backgrounds.
        static let ink = UIColor(red: 0.102, green: 0.102, blue: 0.078, alpha: 1)
        /// #fdfbf7 — the ring reversed out on dark backgrounds.
        static let cream = UIColor(red: 0.992, green: 0.984, blue: 0.969, alpha: 1)
        /// #e85a4a — the dot. The kit's only accent; do not introduce a third colour.
        static let coral = UIColor(red: 0.910, green: 0.353, blue: 0.290, alpha: 1)
    }

    /// Kit viewBox. Every dimension below is a fraction of this.
    private enum Geometry {
        static let viewBox: CGFloat = 120
        static let ringRadius: CGFloat = 38
        static let strokeWidth: CGFloat = 12
        static let dotRadius: CGFloat = 9
        /// The notch spans 60° of 360°.
        static let gapDegrees: CGFloat = 60
        /// Notch centre, clockwise from 3 o'clock (UIKit's y-down angles).
        static let notchCentreDegrees: CGFloat = -45
    }

    private static let lapKey = "aperture.lap"

    private let ringLayer = CAShapeLayer()
    private let dotLayer = CAShapeLayer()
    private var lapStarted = false
    private var laidOutSide: CGFloat = 0

    var ringColor: UIColor = Brand.ink {
        didSet {
            guard ringColor != oldValue else { return }
            withoutImplicitAnimations { ringLayer.strokeColor = ringColor.cgColor }
        }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        isUserInteractionEnabled = false

        ringLayer.fillColor = nil
        ringLayer.lineCap = .round
        ringLayer.strokeColor = ringColor.cgColor

        dotLayer.fillColor = Brand.coral.cgColor

        // Matches the lobster splash's glow at its 240pt size. Set per layer
        // with an explicit `shadowPath`, so the render server never has to
        // derive the shadow from the layer's pixels. The dot carries its own
        // and moves by `position` (never by rotation), so its shadow keeps
        // falling straight down as it travels.
        for shape in [ringLayer, dotLayer] {
            shape.shadowColor = Brand.coral.cgColor
            shape.shadowOpacity = 0.22
            layer.addSublayer(shape)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let side = min(bounds.width, bounds.height)
        guard side > 0, side != laidOutSide else { return }
        laidOutSide = side
        let scale = side / Geometry.viewBox
        let centre = CGPoint(x: bounds.midX, y: bounds.midY)
        let ringRadius = Geometry.ringRadius * scale
        let strokeWidth = Geometry.strokeWidth * scale
        let dotRadius = Geometry.dotRadius * scale

        withoutImplicitAnimations {
            // The arc runs clockwise from the notch's trailing edge round to
            // its leading edge, leaving the 60° centred on -45° open.
            let half = Geometry.gapDegrees / 2
            let arc = UIBezierPath(
                arcCenter: centre,
                radius: ringRadius,
                startAngle: Self.radians(Geometry.notchCentreDegrees + half),
                endAngle: Self.radians(Geometry.notchCentreDegrees - half + 360),
                clockwise: true
            ).cgPath
            ringLayer.frame = bounds
            ringLayer.path = arc
            ringLayer.lineWidth = strokeWidth
            ringLayer.shadowPath = arc.copy(
                strokingWithWidth: strokeWidth,
                lineCap: .round,
                lineJoin: .round,
                miterLimit: 10
            )

            let dotBounds = CGRect(x: 0, y: 0, width: dotRadius * 2, height: dotRadius * 2)
            let dotPath = CGPath(ellipseIn: dotBounds, transform: nil)
            dotLayer.bounds = dotBounds
            dotLayer.path = dotPath
            dotLayer.shadowPath = dotPath
            dotLayer.position = Self.point(on: centre, radius: ringRadius, degrees: Geometry.notchCentreDegrees)

            let shadowRadius = side * 22 / 240
            let shadowOffset = CGSize(width: 0, height: side * 14 / 240)
            for shape in [ringLayer, dotLayer] {
                shape.shadowRadius = shadowRadius
                shape.shadowOffset = shadowOffset
            }
        }

        // A relayout mid-lap (size change) rebuilds the path at the new scale
        // and carries on from where the lap is now.
        if lapStarted, let running = dotLayer.animation(forKey: Self.lapKey) {
            let elapsed = dotLayer.convertTime(CACurrentMediaTime(), from: nil) - running.beginTime
            addLap(duration: running.duration, startingAt: elapsed)
        }
    }

    func startLapIfNeeded(duration: Double) {
        guard !lapStarted else { return }
        lapStarted = true
        layoutIfNeeded()
        addLap(duration: duration, startingAt: 0)
    }

    /// One lap round the ring line, starting and ending in the notch. The
    /// model `position` already sits in the notch, so when the animation is
    /// removed on completion the dot stays exactly where it finished.
    private func addLap(duration: Double, startingAt elapsed: CFTimeInterval) {
        guard elapsed < duration else {
            dotLayer.removeAnimation(forKey: Self.lapKey)
            return
        }
        let side = min(bounds.width, bounds.height)
        let centre = CGPoint(x: bounds.midX, y: bounds.midY)
        let ringRadius = Geometry.ringRadius * side / Geometry.viewBox
        let start = Self.radians(Geometry.notchCentreDegrees)
        let orbit = UIBezierPath(
            arcCenter: centre,
            radius: ringRadius,
            startAngle: start,
            endAngle: start + 2 * .pi,
            clockwise: true
        ).cgPath

        let lap = CAKeyframeAnimation(keyPath: "position")
        lap.path = orbit
        lap.calculationMode = .paced
        lap.duration = duration
        lap.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        lap.beginTime = dotLayer.convertTime(CACurrentMediaTime(), from: nil) - elapsed
        dotLayer.add(lap, forKey: Self.lapKey)
    }

    private func withoutImplicitAnimations(_ body: () -> Void) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        body()
        CATransaction.commit()
    }

    private static func radians(_ degrees: CGFloat) -> CGFloat {
        degrees * .pi / 180
    }

    private static func point(on centre: CGPoint, radius: CGFloat, degrees: CGFloat) -> CGPoint {
        let angle = radians(degrees)
        return CGPoint(x: centre.x + radius * cos(angle), y: centre.y + radius * sin(angle))
    }
}

#Preview {
    ApertureSplashView()
}

#Preview("Dark") {
    ApertureSplashView()
        .preferredColorScheme(.dark)
}
