import SwiftUI
import UIKit
import AVFoundation
import VisionKit
import AMUXCore
import AMUXSharedUI

/// 扫码登录 (#2322): scan the QR the signed-in desktop shows, wait for the
/// desktop to confirm, then adopt the session for that same account.
///
/// `initialCode` skips the scanner (the `…://device-login?code=…` deep link
/// the system camera opens). A linked code is never claimed straight away:
/// the user first confirms they opened the QR themselves (login CSRF guard). `adopt` installs the refresh token — the app
/// passes `AppOnboardingCoordinator.adoptDeviceLoginSession(refreshToken:)`.
public struct DeviceLoginSheet: View {
    @State private var flow: DeviceLoginFlow
    @State private var camera: CameraState = .checking
    @State private var rejectedScan = false
    @State private var rejectTask: Task<Void, Never>?
    #if DEBUG
    @State private var debugPayload = ""
    #endif
    private let initialCode: String?
    private let initialServer: URL?
    private let currentBaseURL: @MainActor () -> URL?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    private enum CameraState { case checking, dataScanner, captureSession, denied, unavailable }

    public init(
        baseURL: URL,
        initialCode: String? = nil,
        initialServer: URL? = nil,
        currentBaseURL: (@MainActor () -> URL?)? = nil,
        onSwitchServer: (@MainActor (URL) async throws -> Void)? = nil,
        adopt: @escaping @MainActor (String) async throws -> Void
    ) {
        let resolveBaseURL = currentBaseURL ?? { baseURL }
        self.initialCode = initialCode
        self.initialServer = initialServer.flatMap { DeviceLoginQRCode.normalizeServer($0.absoluteString) }
        self.currentBaseURL = resolveBaseURL
        _flow = State(initialValue: DeviceLoginFlow(
            api: CloudAPIDeviceLoginAPI(baseURL: baseURL),
            deviceLabel: UIDevice.current.model,
            currentBaseURL: resolveBaseURL,
            adoptServer: onSwitchServer,
            adopt: adopt
        ))
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    content
                }
                .padding(.horizontal, 24)
                .padding(.top, 12)
                .padding(.bottom, 32)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Color.amux.mist)
            .navigationTitle("Scan to sign in")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    ToolbarIconButton(.close, "Cancel") {
                        flow.cancel()
                        dismiss()
                    }
                }
            }
        }
        .interactiveDismissDisabled(flow.isBusy)
        .task {
            if let initialCode {
                flow.startFromLink(code: initialCode, server: initialServer)
            } else {
                await prepareCamera()
            }
        }
        .onChange(of: flow.phase) { _, phase in
            if phase == .signedIn { dismiss() }
        }
        .onDisappear { flow.cancel() }
    }

    // MARK: - Content per phase

    @ViewBuilder
    private var content: some View {
        switch flow.phase {
        case .idle:
            scanner
        case .confirmingLink(_, let server):
            statusBlock(
                title: "Sign in with a link?",
                detail: nil,
                showsProgress: false
            )
            Text("Only continue if you opened the “Sign in on phone” QR code on your computer yourself.")
                .font(.body)
                .foregroundStyle(Color.amux.basalt)
                .fixedSize(horizontal: false, vertical: true)
            if let server,
               let target = DeviceLoginQRCode.normalizeServer(server.absoluteString),
               target != currentBaseURL().flatMap({ DeviceLoginQRCode.normalizeServer($0.absoluteString) })
            {
                let host = DeviceLoginQRCode.displayHost(for: target)
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "globe")
                        .foregroundStyle(Color.amux.cinnabar)
                    Text("This will switch the server to \(host).")
                        .font(.footnote)
                        .foregroundStyle(Color.amux.onyx)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(12)
                .background(Color.amux.pebble)
                .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                .accessibilityIdentifier("deviceLogin.confirmLink.server")
            }
            primaryButton("Continue") { flow.confirmLink() }
                .accessibilityIdentifier("deviceLogin.confirmLink")
            secondaryButton("Cancel") {
                flow.cancel()
                dismiss()
            }
        case .claiming:
            statusBlock(title: "Connecting…", detail: nil, showsProgress: false)
            ProgressView()
        case .awaitingConfirmation(let account, let matchCode):
            statusBlock(
                title: "Confirm the sign-in on your computer",
                detail: account.label,
                showsProgress: false
            )
            matchCodeBlock(matchCode)
            secondaryButton("Cancel") {
                flow.cancel()
                dismiss()
            }
        case .signingIn, .signedIn:
            statusBlock(title: "Signing in…", detail: nil, showsProgress: true)
        case .failed(let failure):
            statusBlock(title: failureTitle(failure), detail: nil, showsProgress: false, isError: true)
            secondaryButton("Scan again") {
                flow.reset()
                if camera == .checking { Task { await prepareCamera() } }
            }
        }
    }

    private func failureTitle(_ failure: DeviceLoginFailure) -> LocalizedStringKey {
        switch failure {
        case .notADeviceLoginCode: return "That isn't a sign-in QR code."
        case .invalidCode: return "This QR code is invalid or has already been used. Open it again on your computer."
        case .denied: return "Declined on your computer"
        case .expired: return "This QR code has expired. Open it again on your computer."
        case .failed(let message): return "Sign-in failed: \(message)"
        }
    }

    // MARK: - Scanner

    @ViewBuilder
    private var scanner: some View {
        Text("On your computer, open the avatar menu and click the QR code next to your name, then scan it with this phone.")
            .font(.body)
            .foregroundStyle(Color.amux.basalt)
            .fixedSize(horizontal: false, vertical: true)

        ZStack {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.amux.pebble)
            switch camera {
            case .checking:
                ProgressView()
            case .dataScanner:
                DataScannerRepresentable(onScan: handleScan)
            case .captureSession:
                CaptureScannerRepresentable(onScan: handleScan)
            case .denied:
                cameraNotice("Camera access is off. Allow it in Settings to scan the code.", showsSettings: true)
            case .unavailable:
                cameraNotice("No camera is available on this device.", showsSettings: false)
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .stroke(Color.amux.hairline, lineWidth: 0.5)
        )

        if rejectedScan {
            Text("That isn't a sign-in QR code.")
                .font(.footnote)
                .foregroundStyle(Color.amux.cinnabarDeep)
        }

        #if DEBUG
        debugPasteField
        #endif
    }

    private func cameraNotice(_ text: LocalizedStringKey, showsSettings: Bool) -> some View {
        VStack(spacing: 12) {
            Text(text)
                .font(.footnote)
                .foregroundStyle(Color.amux.basalt)
                .multilineTextAlignment(.center)
            if showsSettings, let url = URL(string: UIApplication.openSettingsURLString) {
                Button("Open Settings") { openURL(url) }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Color.amux.onyx)
                    .buttonStyle(.plain)
            }
        }
        .padding(24)
    }

    #if DEBUG
    /// The simulator has no camera: paste the QR payload instead.
    private var debugPasteField: some View {
        HStack(spacing: 8) {
            TextField("Paste QR content (debug)", text: $debugPayload)
                .font(.footnote.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("deviceLogin.debugPayload")
            Button("Use") { handleScan(debugPayload) }
                .font(.footnote.weight(.semibold))
                .buttonStyle(.plain)
                .disabled(debugPayload.isEmpty)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.amux.paper))
    }
    #endif

    private func handleScan(_ payload: String) {
        guard !flow.isBusy else { return }
        if flow.submit(scanned: payload) {
            rejectedScan = false
            return
        }
        // Some other QR: say so briefly and keep scanning.
        rejectedScan = true
        rejectTask?.cancel()
        rejectTask = Task {
            try? await Task.sleep(for: .seconds(2.5))
            if !Task.isCancelled { rejectedScan = false }
        }
    }

    private func prepareCamera() async {
        var status = AVCaptureDevice.authorizationStatus(for: .video)
        if status == .notDetermined {
            status = await AVCaptureDevice.requestAccess(for: .video) ? .authorized : .denied
        }
        guard status == .authorized else {
            camera = .denied
            return
        }
        if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
            camera = .dataScanner
        } else if AVCaptureDevice.default(for: .video) != nil {
            camera = .captureSession
        } else {
            camera = .unavailable
        }
    }

    // MARK: - Shared pieces

    private func statusBlock(
        title: LocalizedStringKey, detail: String?, showsProgress: Bool, isError: Bool = false
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(.amuxSerif(26))
                .foregroundStyle(isError ? Color.amux.cinnabarDeep : Color.amux.onyx)
                .fixedSize(horizontal: false, vertical: true)
            if let detail {
                Text(detail)
                    .font(.body)
                    .foregroundStyle(Color.amux.basalt)
            }
            if showsProgress {
                ProgressView()
                    .padding(.top, 6)
            }
        }
        .padding(.top, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Number matching: the two digits the user types on the desktop.
    private func matchCodeBlock(_ code: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(code)
                .font(.system(size: 64, weight: .semibold, design: .monospaced))
                .tracking(8)
                .foregroundStyle(Color.amux.onyx)
                .accessibilityIdentifier("deviceLogin.matchCode")
            Text("Enter this number on your computer to confirm the sign-in.")
                .font(.footnote)
                .foregroundStyle(Color.amux.basalt)
                .fixedSize(horizontal: false, vertical: true)
            ProgressView()
                .padding(.top, 4)
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func primaryButton(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundStyle(Color.white)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 15)
                .background(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(Color.amux.cinnabar)
                )
        }
        .buttonStyle(.plain)
    }

    private func secondaryButton(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundStyle(Color.amux.onyx)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 15)
                .background(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(Color.amux.paper.opacity(0.82))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(Color.amux.hairline, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
    }
}

// MARK: - VisionKit scanner

private struct DataScannerRepresentable: UIViewControllerRepresentable {
    let onScan: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isHighlightingEnabled: true
        )
        controller.delegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {
        context.coordinator.onScan = onScan
        if !controller.isScanning {
            try? controller.startScanning()
        }
    }

    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        controller.stopScanning()
    }

    func makeCoordinator() -> Coordinator { Coordinator(onScan: onScan) }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var onScan: @MainActor (String) -> Void

        init(onScan: @escaping @MainActor (String) -> Void) { self.onScan = onScan }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didAdd addedItems: [RecognizedItem],
            allItems: [RecognizedItem]
        ) {
            report(addedItems)
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
            report([item])
        }

        private func report(_ items: [RecognizedItem]) {
            for item in items {
                if case .barcode(let barcode) = item, let payload = barcode.payloadStringValue {
                    onScan(payload)
                    return
                }
            }
        }
    }
}

// MARK: - AVFoundation fallback

private struct CaptureScannerRepresentable: UIViewControllerRepresentable {
    let onScan: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRCaptureViewController {
        let controller = QRCaptureViewController()
        controller.onScan = onScan
        return controller
    }

    func updateUIViewController(_ controller: QRCaptureViewController, context: Context) {
        controller.onScan = onScan
    }
}

private final class QRCaptureViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onScan: (@MainActor (String) -> Void)?
    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var lastPayload: String?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        if output.availableMetadataObjectTypes.contains(.qr) {
            output.metadataObjectTypes = [.qr]
        }
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        view.layer.addSublayer(layer)
        previewLayer = layer
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        nonisolated(unsafe) let session = session
        DispatchQueue.global(qos: .userInitiated).async {
            if !session.isRunning { session.startRunning() }
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        nonisolated(unsafe) let session = session
        DispatchQueue.global(qos: .userInitiated).async {
            if session.isRunning { session.stopRunning() }
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        let payloads = metadataObjects
            .compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }
        guard let payload = payloads.first else { return }
        // Delegate queue is .main (set in viewDidLoad).
        MainActor.assumeIsolated {
            // The same code is reported every frame; only pass on a change.
            guard payload != lastPayload else { return }
            lastPayload = payload
            onScan?(payload)
        }
    }
}
