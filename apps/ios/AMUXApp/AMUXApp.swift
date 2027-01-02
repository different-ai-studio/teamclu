import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI
import Sentry

@main
struct AMUXApp: App {
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) var pushDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var pairing = PairingManager()
    let modelContainer: ModelContainer

    init() {
        // M4 runs from process start to the session list's first rows.
        ChatMetrics.shared.begin(.coldStart, at: ProcessLaunch.startDate())
        ChatMetrics.shared.tag(.coldStart, "prewarmed", ProcessLaunch.isPrewarmed ? "true" : "false")
        SentrySDK.start { options in
            options.dsn = "https://7551f3236520b84b27ec473a1d7c1480@o60909.ingest.us.sentry.io/4511233545011200"
            options.tracesSampleRate = 0.2
            options.enableAutoPerformanceTracing = true
            options.enableUIViewControllerTracing = true
            options.enableSwizzling = true
            // Sentry's Core Data swizzling spams "saveSpan is nil" once per
            // SwiftData save (every event the chat view streams). Disable it —
            // we don't have any direct Core Data usage to observe anyway.
            options.enableCoreDataTracing = false
            options.attachScreenshot = true
            options.attachViewHierarchy = true
            // Hang / crash / CPU diagnostics from MetricKit; the daily metric
            // payloads go through MetricKitReporter.
            options.enableMetricKit = true
            #if DEBUG
            options.debug = true
            options.environment = "development"
            // A debugger pause or breakpoint stops the main thread and was
            // reported as an "App Hanging" with an idle run-loop stack — all
            // 46 events of TEAMCLU-IOS-F came from Xcode runs. Hangs are only
            // worth reporting from real builds.
            options.enableAppHangTracking = false
            // Every 5xx a dev build got from the self-host test box (it
            // restarts on each nightly deploy) became an event: 3412 of them
            // in TEAMCLU-IOS-B. Failed requests matter from real builds only.
            options.enableCaptureFailedRequests = false
            #else
            options.environment = "production"
            #endif
        }

        ChatMetrics.shared.setSink(SentryChatMetricsSink())
        MetricKitReporter.shared.start()
        ChatMetrics.shared.mark(.coldStart, "app_init")

        // Explicit VersionedSchema + migration plan so SwiftData never falls
        // back to destructive migration on a field-shape change. See
        // AMUXSchema.swift for the upgrade checklist when models evolve.
        do {
            modelContainer = try AMUXModelContainerFactory.make()
            NotificationReplySender.modelContainer = modelContainer
            TurnActivityCenter.sink = AgentTurnActivityController.shared
            AgentTurnActivityController.shared.endStaleActivities()
        } catch {
            fatalError("Failed to initialise ModelContainer: \(error)")
        }
        NotificationCenter.default.addObserver(
            forName: .amuxApnsTokenReady, object: nil, queue: .main) { note in
            guard let hex = note.userInfo?["token"] as? String else { return }
            Task { await PushBootstrap.shared.handleApnsToken(hex) }
        }

        // Wire Cloud-API-backed push adapters. The bearer comes from the
        // shared SessionStore (`CloudAccessToken`) that onboarding also uses,
        // so an expired token is refreshed once, not raced. Identity is
        // derived server-side from the bearer; registration no-ops gracefully
        // until a session exists.
        if let config = CloudAPIConfigurationStore.configuration() {
            let sessionStorage = KeychainSessionStorage()
            let pushClient = CloudAPIClient(configuration: config, accessToken: CloudAccessToken.provider())
            PushBootstrap.shared.registerWithCloudAPI(
                client: pushClient,
                isAuthenticated: { (try? sessionStorage.load()) != nil }
            )
        }
    }

    var body: some Scene {
        WindowGroup {
            ContentView(pairing: pairing)
                .onOpenURL { url in handle(url) }
                // App-wide tint flips iOS 26 glass buttons, tab-bar selection,
                // toggle accents, and other system tinted surfaces to the Hai
                // Cinnabar accent without disturbing liquid-glass behaviour.
                .tint(Color.amux.cinnabar)
        }
        .modelContainer(modelContainer)
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .active:
                PushBootstrap.shared.heartbeat?.enterForeground()
                AgentTurnActivityController.shared.endStaleActivities()
            case .background: PushBootstrap.shared.heartbeat?.enterBackground()
            default: break
            }
        }
    }

    private func handle(_ url: URL) {
        if let login = InviteURL.parseLoginLink(url.absoluteString) {
            var info: [AnyHashable: Any] = ["code": login.code]
            if let cloudAPIURL = login.cloudAPIURL {
                info["cloudAPIURL"] = cloudAPIURL
            }
            NotificationCenter.default.post(
                name: .amuxLoginHandoffReceived, object: nil, userInfo: info
            )
            return
        }

        // 扫码登录 deep link (the system camera opens the desktop's QR).
        // Checked before the scheme list: branded builds use their own scheme.
        if let payload = DeviceLoginQRCode.parse(url) {
            var info: [AnyHashable: Any] = ["code": payload.code]
            if let server = payload.server {
                info["server"] = server
            }
            NotificationCenter.default.post(
                name: .amuxDeviceLoginCodeReceived, object: nil, userInfo: info
            )
            return
        }
        guard let scheme = url.scheme, ["teamclu", "teamclaw", "amux"].contains(scheme) else { return }

        switch url.host {
        case "invite":
            guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  let token = comps.queryItems?.first(where: { $0.name == "token" })?.value
            else { return }
            // Persist before posting: on a cold launch the notification has no
            // live listener (RootView isn't mounted until bootstrap finishes),
            // so the token would be lost and bootstrap would auto-create a junk
            // team. bootstrap() reads this key before its auto-create branch.
            UserDefaults.standard.set(token, forKey: InviteDeepLink.pendingTokenDefaultsKey)
            NotificationCenter.default.post(
                name: .amuxInviteTokenReceived, object: nil, userInfo: ["token": token]
            )
        case "auth-callback":
            NotificationCenter.default.post(
                name: .amuxAuthCallbackReceived, object: url
            )
        case "session":
            // teamclu://session/<id>
            let sid = url.pathComponents.last ?? ""
            if !sid.isEmpty {
                NotificationCenter.default.post(
                    name: .amuxOpenSession, object: nil, userInfo: ["session_id": sid])
            }
        default:
            break
        }
    }
}
