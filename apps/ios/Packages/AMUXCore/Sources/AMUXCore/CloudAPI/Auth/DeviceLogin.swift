import Foundation
import Observation

// Device login (扫码登录, #2322): a signed-in desktop shows a QR code, the
// phone scans and claims it, the desktop confirms, and the phone collects a
// refresh token for the SAME account. Contract: `/v1/auth/device-login*` in
// docs/openapi/teamclu-api.v1.yaml.

public extension Notification.Name {
    /// A `…://device-login?code=…` deep link was opened; `userInfo["code"]`
    /// carries the parsed code.
    static let amuxDeviceLoginCodeReceived = Notification.Name("amuxDeviceLoginCodeReceived")
}

// MARK: - QR payload

public enum DeviceLoginQRCode {
    /// The one-time code in a device-login QR payload
    /// (`teamclu://device-login?code=…`), or nil when the string is not one.
    ///
    /// Any scheme is accepted — branded builds print their own — as long as
    /// the host (or, for `scheme:device-login?…`, the path) is `device-login`
    /// and a non-empty `code` query item is present.
    public static func code(from payload: String) -> String? {
        let trimmed = payload.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme, !scheme.isEmpty else { return nil }
        let host = components.host?.lowercased()
        let path = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        let isWeb = scheme.lowercased() == "https" || scheme.lowercased() == "http"
        // The desktop's QR code is `https://<api host>/device-login?code=…` (so
        // WeChat / the system camera land on a web page); app links use
        // `<scheme>://device-login?code=…`.
        let isDeviceLogin = isWeb
            ? (!(host ?? "").isEmpty && path == "device-login")
            : host == "device-login" || ((host ?? "").isEmpty && path == "device-login")
        guard isDeviceLogin else { return nil }
        guard let code = components.queryItems?.first(where: { $0.name == "code" })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !code.isEmpty else { return nil }
        return code
    }

    public static func code(from url: URL) -> String? {
        code(from: url.absoluteString)
    }
}

// MARK: - API

public struct DeviceLoginClaim: Decodable, Equatable, Sendable {
    public let claimToken: String
    public let displayName: String?
    public let orgName: String?
    public let expiresAt: String
    /// Two digits ("10"–"99") the user types on the desktop to approve —
    /// number matching, so a stray approval cannot sign in someone else.
    public let matchCode: String

    public init(claimToken: String, displayName: String?, orgName: String?, expiresAt: String, matchCode: String) {
        self.claimToken = claimToken
        self.displayName = displayName
        self.orgName = orgName
        self.expiresAt = expiresAt
        self.matchCode = matchCode
    }
}

public struct DeviceLoginRedeem: Decodable, Equatable, Sendable {
    public enum Status: String, Decodable, Sendable {
        case claimed, denied, consumed, expired
    }
    public let status: Status
    public let refreshToken: String?

    public init(status: Status, refreshToken: String?) {
        self.status = status
        self.refreshToken = refreshToken
    }
}

public protocol DeviceLoginAPI: Sendable {
    func claim(code: String, deviceLabel: String) async throws -> DeviceLoginClaim
    func redeem(claimToken: String) async throws -> DeviceLoginRedeem
}

/// Both endpoints are unauthenticated, so they go through `AuthHTTP`.
public struct CloudAPIDeviceLoginAPI: DeviceLoginAPI {
    private let http: AuthHTTP

    public init(baseURL: URL, send: @escaping CloudAPISend = CloudAPIClient.urlSessionSend) {
        self.http = AuthHTTP(baseURL: baseURL, send: send)
    }

    public func claim(code: String, deviceLabel: String) async throws -> DeviceLoginClaim {
        try await http.post(
            "/v1/auth/device-login/claim",
            body: ClaimBody(code: code, deviceLabel: deviceLabel)
        )
    }

    public func redeem(claimToken: String) async throws -> DeviceLoginRedeem {
        try await http.post(
            "/v1/auth/device-login/redeem",
            body: RedeemBody(claimToken: claimToken)
        )
    }

    private struct ClaimBody: Encodable, Sendable { let code: String; let deviceLabel: String }
    private struct RedeemBody: Encodable, Sendable { let claimToken: String }
}

// MARK: - Flow

public struct DeviceLoginAccount: Equatable, Sendable {
    public let displayName: String?
    public let orgName: String?

    public init(displayName: String?, orgName: String?) {
        self.displayName = displayName
        self.orgName = orgName
    }

    /// "displayName · orgName", whichever parts exist; nil when neither does.
    public var label: String? {
        let parts = [displayName, orgName]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

public enum DeviceLoginFailure: Equatable, Sendable {
    /// Scanned something that is not a device-login QR code.
    case notADeviceLoginCode
    /// Claim refused: unknown, already used or expired code (404 / 400).
    case invalidCode
    /// The desktop declined.
    case denied
    /// The QR or the claim timed out before the desktop confirmed.
    case expired
    /// Network / server trouble, or adopting the session failed.
    case failed(String)
}

public enum DeviceLoginPhase: Equatable, Sendable {
    /// Waiting for a scan.
    case idle
    /// Opened from a link (not the in-app scanner): nothing is claimed until
    /// the user confirms they started this themselves. Guards against login
    /// CSRF — a link someone else sent would sign this phone into their
    /// account.
    case confirmingLink(code: String)
    case claiming
    /// Claimed; waiting for the desktop to confirm. `matchCode` is shown big
    /// and typed on the desktop.
    case awaitingConfirmation(DeviceLoginAccount, matchCode: String)
    /// Desktop confirmed; installing the session.
    case signingIn
    case signedIn
    case failed(DeviceLoginFailure)
}

/// Drives one device login: claim → poll redeem → adopt the refresh token.
///
/// `adopt` installs the session. The app passes
/// `AppOnboardingCoordinator.adoptDeviceLoginSession(refreshToken:)`, which
/// goes through the same `setSession(refreshToken:)` path an identity switch
/// uses, so there is one way a refresh token becomes a session.
@Observable
@MainActor
public final class DeviceLoginFlow {
    public typealias Sleep = @Sendable (Duration) async throws -> Void

    public private(set) var phase: DeviceLoginPhase = .idle

    private let api: any DeviceLoginAPI
    private let deviceLabel: String
    private let adopt: @MainActor (String) async throws -> Void
    private let pollInterval: Duration
    private let sleep: Sleep
    private let now: @Sendable () -> Date
    /// Consecutive transient redeem errors tolerated before giving up.
    private let maxTransientErrors: Int
    @ObservationIgnored private var task: Task<Void, Never>?
    /// Bumped by `cancel`/`start` so a superseded run cannot write state.
    @ObservationIgnored private var generation = 0

    public init(
        api: any DeviceLoginAPI,
        deviceLabel: String,
        pollInterval: Duration = .milliseconds(1500),
        maxTransientErrors: Int = 3,
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) },
        now: @escaping @Sendable () -> Date = { Date() },
        adopt: @escaping @MainActor (String) async throws -> Void
    ) {
        self.api = api
        self.deviceLabel = deviceLabel
        self.pollInterval = pollInterval
        self.maxTransientErrors = maxTransientErrors
        self.sleep = sleep
        self.now = now
        self.adopt = adopt
    }

    public var isBusy: Bool {
        switch phase {
        case .claiming, .awaitingConfirmation, .signingIn: return true
        default: return false
        }
    }

    /// Feed a scanned string (or a deep-link URL string). Returns false —
    /// and leaves the scanner running — when it is not a device-login code,
    /// or when a login is already in progress.
    @discardableResult
    public func submit(scanned payload: String) -> Bool {
        guard !isBusy, phase != .signedIn else { return false }
        if case .confirmingLink = phase { return false }
        guard let code = DeviceLoginQRCode.code(from: payload) else { return false }
        start(code: code)
        return true
    }

    /// A code that arrived by link: ask before claiming (see `confirmingLink`).
    public func startFromLink(code: String) {
        task?.cancel()
        task = nil
        generation += 1
        phase = .confirmingLink(code: code)
    }

    /// The user confirmed the link step: claim now.
    public func confirmLink() {
        guard case let .confirmingLink(code) = phase else { return }
        start(code: code)
    }

    /// Start a login for an already-parsed (scanned) code, replacing any run
    /// in flight.
    public func start(code: String) {
        task?.cancel()
        generation += 1
        let gen = generation
        phase = .claiming
        task = Task { [weak self] in
            await self?.run(code: code, generation: gen)
        }
    }

    /// Stop polling and go back to scanning. The server-side claim simply
    /// expires; nothing is adopted.
    public func cancel() {
        task?.cancel()
        task = nil
        generation += 1
        if phase != .signedIn { phase = .idle }
    }

    /// Back to scanning after a failure.
    public func reset() { cancel() }

    /// Runs the whole flow inline. Tests await this directly.
    public func run(code: String) async {
        generation += 1
        phase = .claiming
        await run(code: code, generation: generation)
    }

    private func run(code: String, generation gen: Int) async {
        let claim: DeviceLoginClaim
        do {
            claim = try await api.claim(code: code, deviceLabel: deviceLabel)
        } catch {
            guard gen == generation, !Task.isCancelled else { return }
            phase = .failed(Self.isClientRejection(error) ? .invalidCode : .failed(error.localizedDescription))
            return
        }
        guard gen == generation, !Task.isCancelled else { return }
        phase = .awaitingConfirmation(
            DeviceLoginAccount(displayName: claim.displayName, orgName: claim.orgName),
            matchCode: claim.matchCode
        )

        // Server holds the claim ≤2 min; stop a little after its own deadline
        // so a lost "expired" answer cannot keep us polling forever.
        let deadline = (Self.parseDate(claim.expiresAt) ?? now().addingTimeInterval(120))
            .addingTimeInterval(10)
        var transientErrors = 0

        while true {
            guard gen == generation, !Task.isCancelled else { return }
            if now() > deadline {
                phase = .failed(.expired)
                return
            }
            let result: DeviceLoginRedeem
            do {
                result = try await api.redeem(claimToken: claim.claimToken)
                transientErrors = 0
            } catch {
                guard gen == generation, !Task.isCancelled else { return }
                if Self.status(of: error) == 404 {
                    phase = .failed(.expired)
                    return
                }
                transientErrors += 1
                if transientErrors > maxTransientErrors {
                    phase = .failed(.failed(error.localizedDescription))
                    return
                }
                do { try await sleep(pollInterval) } catch { return }
                continue
            }
            guard gen == generation, !Task.isCancelled else { return }

            switch result.status {
            case .claimed:
                do { try await sleep(pollInterval) } catch { return }
            case .denied:
                phase = .failed(.denied)
                return
            case .expired:
                phase = .failed(.expired)
                return
            case .consumed:
                // The token is handed out once; a consumed answer without one
                // means another poll already took it — nothing to adopt.
                guard let refreshToken = result.refreshToken, !refreshToken.isEmpty else {
                    phase = .failed(.expired)
                    return
                }
                phase = .signingIn
                do {
                    try await adopt(refreshToken)
                    guard gen == generation else { return }
                    phase = .signedIn
                } catch {
                    guard gen == generation else { return }
                    phase = .failed(.failed(error.localizedDescription))
                }
                return
            }
        }
    }

    private static func status(of error: Error) -> Int? {
        if case let CloudAPIError.requestFailed(status, _, _) = error { return status }
        return nil
    }

    private static func isClientRejection(_ error: Error) -> Bool {
        guard let status = status(of: error) else { return false }
        return status == 400 || status == 404 || status == 410
    }

    static func parseDate(_ string: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: string) { return date }
        return ISO8601DateFormatter().date(from: string)
    }
}
