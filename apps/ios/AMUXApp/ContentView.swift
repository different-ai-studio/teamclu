import SwiftUI
import UIKit
import os
import AMUXCore
import AMUXUI

private let logger = Logger(subsystem: "com.teamclu.mobile", category: "MQTT")

struct ContentView: View {
    let pairing: PairingManager
    @State private var mqtt = MQTTService()
    @State private var hub: MQTTMessageHub
    @State private var teamcluService = TeamcluService()
    @State private var onboarding: AppOnboardingCoordinator
    /// Bridges push/deep-link "open session" intents into RootView's
    /// session NavigationStack (which owns `sessionsPath`).
    @State private var navigationRouter = NavigationRouter()
    /// Deployment feature flags, refreshed with the broker config on every
    /// launch. Starts fail-open so the UI is not gated on a round trip.
    @State private var featureFlags = FeatureFlagsStore()
    @State private var isConnecting = false
    /// Set by the splash once its lap has played out.
    @State private var splashLapFinished = false
    @State private var connectTask: Task<Void, Never>?
    /// One-shot legacy→CloudAPI session migration, run before the first
    /// `bootstrap()`. Nil when no cloud config is resolvable (Supabase
    /// fallback) — nothing to migrate. Cleared after it runs once.
    @State private var pendingSessionMigration: (@Sendable () async -> Void)?
    /// Bumped whenever the Cloud API base URL changes (pre-auth server
    /// sheet). The `.task(id:)` modifiers key on it, so bootstrap re-runs
    /// against the rebuilt store and the token-refresh listener re-attaches.
    @State private var backendEpoch = 0
    /// Set by `switchServerForDeviceLogin` when the newly built coordinator is
    /// already settled at `.needsAuth` and must not re-enter `.loading`
    /// (which would flash the splash and race with `adoptDeviceLoginSession`).
    @State private var skipNextEpochBootstrap = false
    /// Presents the server sheet from the `.failed` route — the rescue hatch
    /// when the configured server is mistyped or gone.
    @State private var showServerSettings = false
    /// Pending partner login handoff link received via deep link / Universal Link (SEC-3).
    @State private var pendingLoginHandoff: PendingLoginHandoffIntent?
    /// A `…://device-login?code=…(&server=…)` deep link held until onboarding
    /// knows whether anyone is signed in (cold launch lands on `.loading`).
    @State private var pendingDeviceLogin: DeviceLoginPayload?
    /// Drives the 扫码登录 sheet — from either a deep link or LoginView's
    /// scanner button, anchored here so switching servers mid-scan never
    /// unmounts the sheet.
    @State private var deviceLoginPresentation: DeviceLoginPresentation?
    /// Shown when a device-login link arrives while already signed in: we
    /// never switch accounts silently.
    @State private var showDeviceLoginSignedInNotice = false
    /// A tapped notification for another team, held until onboarding is
    /// `.ready` (cold launch) so the team can be switched before the
    /// session opens.
    @State private var pendingPushOpen: PushOpenIntent?
    /// The Cloud API base the current onboarding store was built against.
    /// `rebuildCloudBackend` compares against it to detect a real server
    /// move (vs a same-URL re-save) before tearing down session + MQTT.
    @State private var activeCloudBaseURL = CloudAPIConfigurationStore.configuration()?.baseURL
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.modelContext) private var modelContext

    init(pairing: PairingManager) {
        self.pairing = pairing
        let mqtt = MQTTService()
        _mqtt = State(initialValue: mqtt)
        _hub = State(initialValue: MQTTMessageHub(mqtt: mqtt))
        _onboarding = State(initialValue: Self.makeOnboardingCoordinator())
        _pendingSessionMigration = State(initialValue: nil)
    }

    /// Cloud API is the only client backend. Build the Cloud-API-backed
    /// onboarding store from the resolved cloud endpoint; if none is
    /// configured, surface a failing store rather than a Supabase fallback
    /// (the Supabase SDK was removed in the cutover endgame). Existing
    /// sessions persisted only in the old Supabase keychain are not migrated
    /// — affected users re-authenticate once.
    private static func makeOnboardingCoordinator() -> AppOnboardingCoordinator {
        if let cloudConfig = CloudAPIConfigurationStore.configuration() {
            // The process-wide SessionStore, so push, quick replies and
            // attachments refresh through the same tokens as onboarding.
            let store = CloudAPIAppOnboardingStore(
                configuration: cloudConfig,
                storage: KeychainSessionStorage(),
                sessionStore: CloudAccessToken.sessionStore(for: cloudConfig)
            )
            return AppOnboardingCoordinator(store: store)
        }
        return AppOnboardingCoordinator(
            store: FailingOnboardingStore(
                error: NSError(
                    domain: "CloudAPI", code: 0,
                    userInfo: [NSLocalizedDescriptionKey: String(localized: "Cloud API is not configured.")]
                )
            )
        )
    }

    /// Re-points the whole Cloud API stack at the currently stored server —
    /// called after the user saves an address in ServerSettingsSheet
    /// (reachable from the welcome route AND from `.failed`, which can carry
    /// a signed-in session whose server just became unreachable).
    ///
    /// When the base URL actually changed, everything scoped to the old
    /// server is torn down: the MQTT socket (still pumping server-A data)
    /// and the keychain session — its service key is fixed, not URL-scoped,
    /// so without a signOut the rebuilt store would replay server A's
    /// refresh token against server B. A same-URL re-save keeps the
    /// session: that's a retry, not a move.
    private func registerPushClientForCurrentServer() {
        guard let config = CloudAPIConfigurationStore.configuration() else { return }
        let sessionStorage = KeychainSessionStorage()
        let pushClient = CloudAPIClient(configuration: config, accessToken: CloudAccessToken.provider())
        PushBootstrap.shared.registerWithCloudAPI(
            client: pushClient,
            isAuthenticated: { (try? sessionStorage.load()) != nil }
        )
    }

    private func rebuildCloudBackend() {
        let newBaseURL = CloudAPIConfigurationStore.configuration()?.baseURL
        if newBaseURL != activeCloudBaseURL {
            let oldStore = onboarding.store
            connectTask?.cancel()
            isConnecting = false
            Task {
                await mqtt.disconnect()
                mqtt.resetSubscriptions()
                // Best-effort remote revoke; always clears the shared
                // keychain locally even when server A is unreachable.
                try? await oldStore.signOut()
            }
        }
        activeCloudBaseURL = newBaseURL
        registerPushClientForCurrentServer()
        onboarding = Self.makeOnboardingCoordinator()
        backendEpoch += 1
    }

    /// Switches the persisted Cloud API endpoint during 扫码登录 without
    /// dismissing the sheet or flashing the splash screen: awaits old MQTT +
    /// keychain teardown first (so signOut cannot race with the upcoming
    /// session adopt), rebuilds the coordinator already in `.needsAuth`, and
    /// bumps `backendEpoch` to re-attach token/revocation listeners.
    private func switchServerForDeviceLogin(to url: URL) async {
        guard CloudAPIConfigurationStore.adoptServer(url) else { return }
        let newBaseURL = CloudAPIConfigurationStore.configuration()?.baseURL
        if newBaseURL != activeCloudBaseURL {
            let oldStore = onboarding.store
            connectTask?.cancel()
            isConnecting = false
            await mqtt.disconnect()
            mqtt.resetSubscriptions()
            try? await oldStore.signOut()
        }
        activeCloudBaseURL = newBaseURL
        registerPushClientForCurrentServer()
        let next = Self.makeOnboardingCoordinator()
        next.route = .needsAuth
        skipNextEpochBootstrap = true
        onboarding = next
        backendEpoch += 1
    }

    /// Open the 扫码登录 sheet for a deep-linked code once we know the user
    /// is signed out; when someone is already signed in, say so and drop it.
    private func routePendingDeviceLogin() {
        guard let payload = pendingDeviceLogin else { return }
        switch onboarding.route {
        case .loading, .failed:
            return // decide once bootstrap settles
        case .needsAuth:
            pendingDeviceLogin = nil
            deviceLoginPresentation = .link(code: payload.code, server: payload.server)
        default:
            pendingDeviceLogin = nil
            showDeviceLoginSignedInNotice = true
        }
    }

    @ViewBuilder
    private var readyView: some View {
        RootView(
            mqtt: mqtt,
            hub: hub,
            pairing: pairing,
            teamcluService: teamcluService,
            activeTeam: onboarding.currentContext?.team,
            currentActorID: onboarding.currentContext?.memberActorID,
            onReconnect: {
                forceReconnect()
            },
            onSignOut: {
                signOut()
            },
            preferencesAPI: PushBootstrap.shared.preferencesAPI
        )
        .environment(onboarding)
        .environment(navigationRouter)
        .environment(featureFlags)
        .task(id: onboarding.isOfflineLaunch) {
            // Entered on the cached team without network: recheck memberships
            // as soon as a path comes back, without leaving the app.
            guard onboarding.isOfflineLaunch else { return }
            for await _ in NetworkPathUpdates.becameReachable() {
                await onboarding.revalidateAfterOfflineLaunch()
                if !onboarding.isOfflineLaunch { break }
            }
        }
        .task {
            // Asked here, once signed in and in a team, rather than at launch:
            // at launch the system prompt lands on top of the intro cards,
            // before the user knows what the app would notify them about.
            _ = await PushPermissionManager.requestIfUndetermined()
        }
        .task {
            if let team = onboarding.currentContext?.team {
                OnboardingLocalCacheBootstrapper.ensureWorkspaceExists(team: team, modelContext: modelContext)
            }
            // Broker address before dial: it lives in Cloud API env, not the
            // bundle, so a moved broker doesn't need an App Store release.
            await refreshBrokerConfig()
            await connectMQTT()
        }
    }

    /// The splash stays up until BOTH the work is done and its lap has played.
    /// Bootstrap frequently finishes in well under a lap — on a warm start it
    /// is near-instant — and without this the animation is torn down before it
    /// is visible at all.
    private var showSplash: Bool {
        onboarding.route == .loading || !splashLapFinished
    }

    var body: some View {
        ZStack {
            routeContent

            if showSplash {
                ApertureSplashView { splashLapFinished = true }
                    // UI tests wait this out: the screen underneath is
                    // already in the accessibility tree while the splash
                    // still swallows every tap.
                    .accessibilityElement()
                    .accessibilityIdentifier("app.splash")
                    .transition(.opacity)
                    .zIndex(1)
            }
        }
        .animation(.easeOut(duration: 0.3), value: showSplash)
    }

    @ViewBuilder
    private var routeContent: some View {
        Group {
            switch onboarding.route {
            case .loading:
                // Covered by the splash; only needs to not be blank underneath
                // while it fades out.
                Color(.systemBackground).ignoresSafeArea()
            case .needsAuth:
                WelcomeView(
                    coordinator: onboarding,
                    onServerChanged: { rebuildCloudBackend() },
                    onOpenDeviceLogin: { deviceLoginPresentation = .scan }
                )
            case .createTeam:
                CreateTeamView(coordinator: onboarding)
            case .selectTeam:
                OrgTeamPickerView(coordinator: onboarding)
            case .selectIdentity:
                IdentityPickerView(coordinator: onboarding)
            case .noTeam:
                NoTeamView(coordinator: onboarding, onSignOut: { signOut() })
            case .ready:
                readyView
            case .failed:
                OnboardingErrorView(
                    message: onboarding.errorMessage ?? String(localized: "Unknown setup error."),
                    onRetry: {
                        Task { await onboarding.bootstrap() }
                    },
                    onSignOut: {
                        signOut()
                    },
                    onServerSettings: {
                        showServerSettings = true
                    }
                )
            }
        }
        .sheet(isPresented: $showServerSettings) {
            ServerSettingsSheet(onSaved: { rebuildCloudBackend() })
        }
        .sheet(item: $pendingLoginHandoff) { intent in
            LoginHandoffConfirmSheet(
                intent: intent,
                isSignedIn: onboarding.route == .ready || onboarding.route == .selectTeam || onboarding.route == .noTeam || onboarding.route == .createTeam,
                onPreview: { code, cloudAPIURL in
                    try await onboarding.previewLoginHandoff(code: code, cloudAPIURL: cloudAPIURL)
                },
                onConfirm: { code, cloudAPIURL in
                    if let cloudAPIURL, CloudAPIConfigurationStore.adoptServer(cloudAPIURL) {
                        rebuildCloudBackend()
                    }
                    let ok = await onboarding.redeemLoginHandoff(code: code, cloudAPIURL: cloudAPIURL)
                    return (ok, onboarding.errorMessage)
                }
            )
        }
        .onReceive(NotificationCenter.default.publisher(for: .amuxLoginHandoffReceived)) { note in
            guard let code = note.userInfo?["code"] as? String, !code.isEmpty else { return }
            let cloudAPIURL = note.userInfo?["cloudAPIURL"] as? URL
            pendingLoginHandoff = PendingLoginHandoffIntent(code: code, cloudAPIURL: cloudAPIURL)
        }
        .sheet(item: $deviceLoginPresentation) { presentation in
            if let base = CloudAPIConfigurationStore.configuration()?.baseURL {
                DeviceLoginSheet(
                    baseURL: base,
                    initialCode: presentation.code,
                    initialServer: presentation.server,
                    currentBaseURL: { CloudAPIConfigurationStore.configuration()?.baseURL },
                    onSwitchServer: { serverURL in
                        await switchServerForDeviceLogin(to: serverURL)
                    },
                    adopt: { refreshToken in
                        try await onboarding.adoptDeviceLoginSession(refreshToken: refreshToken)
                    }
                )
            }
        }
        .alert("Already signed in", isPresented: $showDeviceLoginSignedInNotice) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("To sign in with a different account on this phone, sign out first.")
        }
        .onReceive(NotificationCenter.default.publisher(for: .amuxDeviceLoginCodeReceived)) { note in
            guard let code = note.userInfo?["code"] as? String else { return }
            let server = note.userInfo?["server"] as? URL
            pendingDeviceLogin = DeviceLoginPayload(code: code, server: server)
            routePendingDeviceLogin()
        }
        .task(id: backendEpoch) {
            if skipNextEpochBootstrap {
                skipNextEpochBootstrap = false
                return
            }
            // Seed the Cloud API SessionStore from any pre-existing Supabase
            // session exactly once, BEFORE the first bootstrap, so existing
            // users stay signed in across the cutover. No-op (nil) on the
            // Supabase fallback path.
            if let migrate = pendingSessionMigration {
                pendingSessionMigration = nil
                await migrate()
            }
            await onboarding.bootstrap()
        }
        .task(id: backendEpoch) {
            // MQTT signs in with the access token as its CONNECT password,
            // and EMQX drops the connection once that JWT expires. Rebuilding
            // the socket on every refresh flashed the "Reconnecting…" banner
            // about once an hour, so the new token goes to the live client
            // instead: the redial CocoaMQTT makes after the expiry drop uses
            // it. Only a client that cannot redial on its own (none yet, or
            // the last CONNECT was refused) is rebuilt here.
            for await _ in onboarding.store.tokenRefreshes() {
                guard pairing.isPaired, onboarding.route == .ready else { continue }
                if let token = try? await onboarding.accessToken(), mqtt.updatePassword(token) {
                    logger.info("Auth token refreshed; handed to the live MQTT client")
                    continue
                }
                logger.info("Auth token refreshed; reconnecting MQTT")
                forceReconnect()
            }
        }
        .task(id: backendEpoch) {
            // The server refused the refresh token: the session was ended
            // somewhere else. Every screen would otherwise sit on a spinner
            // until its request failed with a bare AuthRequired, so go back to
            // sign-in and clear this account's data like a sign-out does.
            for await _ in onboarding.store.sessionRevocations() {
                guard onboarding.handleSessionRevoked() else { continue }
                logger.info("Auth session was revoked; returning to sign-in")
                connectTask?.cancel()
                isConnecting = false
                await AgentTurnActivityController.shared.endAll()
                await OutboxSender.stopAppWide()
                await mqtt.disconnect()
                mqtt.resetSubscriptions()
                await onboarding.wipeLocalCache(modelContext: modelContext)
            }
        }
        .onChange(of: onboarding.route) { _, route in
            routePendingDeviceLogin()
            // Anyone who has made it into the app — including people upgrading
            // from a build without the intro — never needs the intro cards.
            if route == .ready {
                routePendingPushOpen()
                ChatMetrics.shared.mark(.coldStart, "route_ready")
                #if DEBUG
                PerfFixtureInstaller.installIfEnabled(
                    teamID: onboarding.currentContext?.team.id,
                    modelContext: modelContext
                )
                #endif
                UserDefaults.standard.set(true, forKey: OnboardingFlags.hasSeenIntroKey)
            }
            // Signed out, by hand or by a dead session: nothing of that
            // account's is unread on this device any more.
            if route == .needsAuth {
                Task { await AppIconBadge.reset() }
            }
        }
        .onChange(of: onboarding.pendingCreatedTeam) { _, createdTeam in
            guard let createdTeam else { return }
            OnboardingLocalCacheBootstrapper.prime(createdTeam: createdTeam, modelContext: modelContext)
        }
        .onChange(of: pairing.isPaired) { _, paired in
            guard paired else { return }
            Task { await connectMQTT() }
        }
        .onChange(of: onboarding.teamRuntimeContext?.team.id) { _, newID in
            // start() is keyed on the active team and is idempotent
            // (cancels any prior listener), so a single onChange covers
            // first appearance + team switches.
            guard let id = newID, let runtime = onboarding.teamRuntimeContext else { return }
            teamcluService.start(
                mqtt: mqtt,
                hub: hub,
                teamId: id,
                peerId: "ios-\(pairing.authToken.prefix(6))",
                modelContext: modelContext,
                connectedAgentsStore: runtime.connectedAgentsStore,
                currentActorID: runtime.memberActorID,
                messagesRepository: runtime.messagesRepo
            )
            // One outbox loop for the whole app, so a message queued in a
            // session that is no longer open still goes out.
            let outbox = OutboxSender.appWide(teamclu: teamcluService, modelContainer: modelContext.container)
            Task { await outbox.start() }
        }
        .onReceive(NotificationCenter.default.publisher(for: .amuxAuthCallbackReceived)) { notification in
            guard let url = notification.object as? URL else { return }
            Task { await onboarding.handleAuthCallback(url: url) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .amuxOpenSession)) { note in
            guard let sid = note.userInfo?["session_id"] as? String else { return }
            // Record the intent on the shared router. RootView observes
            // `pendingSessionID` and pushes the
            // session onto its NavigationStack. We record even before
            // onboarding is `.ready` (cold launch from a push): RootView
            // consumes any already-pending intent when it first mounts, so the
            // deep link survives the launch-time onboarding gap.
            logger.info("Open-session deep link received; routing to \(sid, privacy: .public)")
            // A push names the message it is about; the session screen
            // scrolls to it once its feed is up.
            let intent = PushOpenIntent(
                sessionID: sid,
                messageID: note.userInfo?["message_id"] as? String,
                teamID: note.userInfo?["team_id"] as? String
            )
            if let team = intent.teamID, team != onboarding.currentContext?.team.id {
                // Another team's session (or the team is not known yet at a
                // cold launch): switch first, open after.
                pendingPushOpen = intent
                routePendingPushOpen()
            } else {
                navigationRouter.openSession(sid, focusMessageID: intent.messageID)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active && pairing.isPaired && onboarding.route == .ready {
                Task { await reconnectIfStale() }
            }
        }
    }

    /// Opens the held notification's session, switching to its team first
    /// when the user belongs to it. Waits for `.ready`; a team the user is
    /// not in (or a failed switch) opens nothing in the wrong team.
    private func routePendingPushOpen() {
        guard let intent = pendingPushOpen, onboarding.route == .ready else { return }
        pendingPushOpen = nil
        Task {
            if let teamID = intent.teamID {
                let switched = await onboarding.switchTeamForNotification(teamID)
                guard switched else {
                    logger.info("Push names team \(teamID, privacy: .public), which this account cannot switch to")
                    return
                }
            }
            navigationRouter.openSession(intent.sessionID, focusMessageID: intent.messageID)
        }
    }

    private func signOut() {
        connectTask?.cancel()
        isConnecting = false
        Task {
            // While the session still exists: the revoke needs its bearer.
            await PushBootstrap.shared.revokeTokenForSignOut()
            await AgentTurnActivityController.shared.endAll()
            await OutboxSender.stopAppWide()
            await mqtt.disconnect()
            mqtt.resetSubscriptions()
            await onboarding.signOutAndWipeCache(modelContext: modelContext)
        }
    }

    /// Foreground check. iOS freezes sockets in the background but rarely
    /// delivers a clean disconnect, so `connectionState` can read `.connected`
    /// on a dead socket ("zombie"). A PINGREQ tells the two apart: a live
    /// connection is kept as is, anything else is rebuilt. Rebuilding a live
    /// one used to cost a full re-seed in every open screen.
    private func reconnectIfStale() async {
        // M5: ends when the connection is known good — the ping answered
        // here, or `connectMQTT` succeeding after a rebuild.
        let metrics = ChatMetrics.shared
        metrics.begin(.foregroundResume, restart: true)
        metrics.tag(.foregroundResume, "state", mqtt.connectionState.rawValue)
        switch mqtt.connectionState {
        case .connected:
            if await mqtt.probeAlive() {
                metrics.tag(.foregroundResume, "path", "ping")
                metrics.end(.foregroundResume)
                return
            }
            metrics.mark(.foregroundResume, "ping_failed")
            logger.info("App became active and MQTT did not answer a ping; reconnecting…")
        case .connecting:
            // Someone else's connect is in flight; it ends the interval.
            metrics.tag(.foregroundResume, "path", "connecting")
            return
        case .reconnecting, .disconnected:
            // Don't wait out CocoaMQTT's back-off: the user is looking now.
            logger.info("App became active while MQTT was down; reconnecting…")
        }
        metrics.tag(.foregroundResume, "path", "reconnect")
        forceReconnect()
    }

    /// User-initiated reconnect: cancels any in-flight connect Task (so a
    /// hung MQTTService.connect can't leave `isConnecting` stuck `true`),
    /// clears the flag, then disconnects and reconnects.
    private func forceReconnect() {
        connectTask?.cancel()
        isConnecting = false
        connectTask = Task {
            await mqtt.disconnect()
            await connectMQTT()
        }
    }

    /// One-shot attach of an MQTTTraceRecorder to the hub. Idempotent —
    /// re-attaching across reconnects keeps appending to the same file,
    /// which is what we want for cross-session captures.
    private func attachTraceRecorder() async {
        let docs = try? FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        guard let docs else { return }
        let url = docs.appendingPathComponent("teamclu-trace.jsonl")
        let recorder = MQTTTraceRecorder(fileURL: url)
        do {
            try await recorder.start()
            await hub.attachRecorder(recorder)
            logger.info("MQTT trace recording enabled → \(url.path)")
        } catch {
            logger.error("Failed to start MQTT trace recorder: \(error)")
        }
    }

    /// Pull the broker address from `GET /v1/config/bootstrap` and hand it to
    /// the PairingManager (which caches it and ignores it when the user has
    /// chosen their own server). Best-effort: on failure the cached address
    /// from the last successful fetch is what `connectMQTT` dials.
    private func refreshBrokerConfig() async {
        guard let config = CloudAPIConfigurationStore.configuration() else { return }
        // Resolve the bearer up front so the client's token closure captures a
        // plain String rather than the non-Sendable coordinator.
        let token: String
        do {
            token = try await onboarding.accessToken()
        } catch {
            logger.error("Failed to get access token for broker config: \(error)")
            return
        }
        let client = CloudAPIClient(configuration: config, accessToken: { token })
        do {
            let bootstrap = try await ServerBrokerConfig.fetchBootstrap(client: client)
            // Flags ride the same answer, so they land even when this
            // deployment ships no broker block and the early return below
            // fires.
            featureFlags.apply(bootstrap.features)
            guard let endpoint = bootstrap.broker else {
                logger.warning("Cloud API returned no MQTT broker config")
                return
            }
            pairing.applyServerBrokerConfig(endpoint)
        } catch {
            logger.error("Failed to fetch broker config: \(error)")
        }
    }

    /// Random, generated on first use and kept for the life of the install.
    private static var mqttInstallID: String {
        let key = "teamclu.mqtt.installID"
        if let existing = UserDefaults.standard.string(forKey: key) { return existing }
        let id = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(8)).lowercased()
        UserDefaults.standard.set(id, forKey: key)
        return id
    }

    private func connectMQTT() async {
        guard onboarding.route == .ready, pairing.isPaired, !isConnecting else { return }
        isConnecting = true
        defer { isConnecting = false }

        let token: String
        do {
            token = try await onboarding.accessToken()
        } catch {
            logger.error("Failed to get access token for MQTT: \(error)")
            return
        }

        let userID = onboarding.currentContext?.memberActorID ?? "teamclu-ios"
        // Per install, not per account: two devices on one account sharing
        // a client id made the broker kick one whenever the other connected,
        // and both auto-reconnecting kept the "Reconnecting…" banner up.
        let clientId = "teamclu-ios-\(userID.prefix(8))-\(Self.mqttInstallID)"
        logger.info("Connecting to \(pairing.brokerHost):\(pairing.brokerPort) tls=\(pairing.useTLS)")
        do {
            try await mqtt.connect(
                host: pairing.brokerHost, port: pairing.brokerPort,
                username: userID, password: token,
                clientId: clientId, useTLS: pairing.useTLS
            )
            logger.info("MQTT connected")
            ChatMetrics.shared.mark(.coldStart, "mqtt_connected")
            ChatMetrics.shared.end(.foregroundResume)
            // Hub consumes MQTTService.messages() once and fans out per
            // topic-filter to every downstream consumer. Restart on every
            // (re)connect so the listener picks up the fresh upstream
            // stream — `start()` cancels any prior task.
            await hub.start()
            // Debug-only MQTT trace capture: enable by writing
            // `UserDefaults.standard.set(true, forKey: "TeamcluRecordMQTT")`
            // before launch. Captured JSONL lands in
            // Documents/teamclu-trace.jsonl on the device/simulator.
            // Used to capture Phase 4 reducer fixtures from a real session.
            if UserDefaults.standard.bool(forKey: "TeamcluRecordMQTT") ||
                UserDefaults.standard.bool(forKey: "AMUXRecordMQTT") {
                await attachTraceRecorder()
            }
            // Coordinator-driven team runtime preparation runs from
            // RootView's .task; TeamcluService start follows from
            // the onChange(teamRuntimeContext) hook above.
        } catch {
            ChatMetrics.shared.end(.foregroundResume, outcome: .failed)
            logger.error("MQTT connect failed: \(error)")
        }
    }
}

private actor FailingOnboardingStore: AppOnboardingStore {
    let error: Error

    init(error: Error) {
        self.error = error
    }

    func ensureSession() async throws {
        throw error
    }

    func loadBootstrap() async throws -> AppBootstrap {
        throw error
    }

    func createTeam(named name: String) async throws -> CreatedTeam {
        throw error
    }
    func bootstrapTeam() async throws -> CreatedTeam { throw error }
    func listAllMyTeams() async throws -> [MembershipTeam] { throw error }
    func switchActiveTeam(teamID: String) async throws -> TeamSwitchResult { throw error }

    func signIn(email: String, password: String) async throws { throw error }
    func signUp(email: String, password: String) async throws { throw error }
    func sendEmailOTP(email: String) async throws { throw error }
    func verifyOTP(email: String, token: String) async throws { throw error }
    func sendPhoneOTP(phone: String) async throws { throw error }
    func verifyPhoneOTP(phone: String, token: String) async throws { throw error }
    func signInWithAppleCredential(idToken: String, nonce: String) async throws { throw error }
    func signInWithGoogle() async throws { throw error }
    func handleAuthCallback(url: URL) async throws { throw error }
    func accessToken() async throws -> String { throw error }
    func signOut() async throws { throw error }
    func isAnonymous() async -> Bool { false }
    func currentUserEmail() async -> String? { nil }
    func claimInvite(token: String) async throws -> ClaimResult { throw error }
    func setSession(refreshToken: String) async throws { throw error }
    nonisolated func tokenRefreshes() -> AsyncStream<Void> { AsyncStream { $0.finish() } }
}

/// What a tapped notification asks to open.
private struct PushOpenIntent: Equatable {
    let sessionID: String
    let messageID: String?
    let teamID: String?
}

/// Pending partner login handoff link held until the user confirms (SEC-3).
private struct PendingLoginHandoffIntent: Identifiable, Equatable {
    let id = UUID()
    let code: String
    let cloudAPIURL: URL?
}

private struct LoginHandoffConfirmSheet: View {
    let intent: PendingLoginHandoffIntent
    let isSignedIn: Bool
    let onPreview: (String, URL?) async throws -> LoginHandoffPreview
    let onConfirm: (String, URL?) async -> (Bool, String?)

    @Environment(\.dismiss) private var dismiss
    @State private var preview: LoginHandoffPreview?
    @State private var errorMessage: String?
    @State private var isRedeeming = false

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                Text("Sign in to TeamClu?")
                    .font(.title3.bold())
                Text("Confirm that you opened this login link yourself before signing in.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)

                if let preview {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(preview.orgName.isEmpty ? "Organization" : preview.orgName)
                            .font(.headline)
                        if !preview.displayName.isEmpty {
                            Text(preview.displayName)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        if preview.willProvisionOrg {
                            Text("First sign-in will create a TeamClu workspace for this organization.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(Color(.secondarySystemBackground))
                    )
                }

                if isSignedIn && errorMessage == nil {
                    Text("You are currently signed in. Confirming will sign out and switch to this account.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }

                Spacer(minLength: 0)

                Button {
                    Task { await confirm() }
                } label: {
                    Text(isRedeeming ? "Signing in…" : (isSignedIn ? "Switch account" : "Sign in"))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .disabled(isRedeeming || preview == nil || errorMessage != nil)
            }
            .padding(20)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(isRedeeming)
                }
            }
        }
        .task {
            await loadPreview()
        }
    }

    private func loadPreview() async {
        errorMessage = nil
        do {
            preview = try await onPreview(intent.code, intent.cloudAPIURL)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func confirm() async {
        isRedeeming = true
        errorMessage = nil
        let (ok, err) = await onConfirm(intent.code, intent.cloudAPIURL)
        isRedeeming = false
        if ok {
            dismiss()
        } else {
            errorMessage = err ?? "Could not sign in with this link."
        }
    }
}

/// Sheet item for the 扫码登录 sheet (in-app scanner or deep-linked code).
private enum DeviceLoginPresentation: Identifiable {
    case scan
    case link(code: String, server: URL?)

    var id: String {
        switch self {
        case .scan: return "scan"
        case .link(let code, let server): return "link:\(code):\(server?.absoluteString ?? "")"
        }
    }

    var code: String? {
        if case let .link(code, _) = self { return code }
        return nil
    }

    var server: URL? {
        if case let .link(_, server) = self { return server }
        return nil
    }
}
