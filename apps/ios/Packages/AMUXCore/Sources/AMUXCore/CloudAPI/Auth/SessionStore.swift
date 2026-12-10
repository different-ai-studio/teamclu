import Foundation
import Synchronization

/// Owns the access/refresh token lifecycle that the Supabase SDK previously
/// managed: Keychain persistence, proactive + reactive refresh, and the
/// `tokenRefreshes()` stream that MQTT depends on.
public actor SessionStore {
    public nonisolated let baseURL: URL
    private let storage: SessionStorage
    private var started = false
    private let http: AuthHTTP

    private var session: StoredSession?
    private var refreshTask: Task<Void, Never>?
    /// The refresh request in flight, if any. Concurrent callers (the
    /// proactive timer, `accessToken()` from every Cloud API caller sharing
    /// this store) await it instead of each spending the same rotating
    /// refresh token — the loser of that race gets a 4xx and the session is
    /// dropped.
    private var inFlightRefresh: Task<StoredSession, Error>?
    /// Subscribers are registered synchronously, under a lock, the moment a
    /// stream is created. Registering through a `Task` hop onto the actor let
    /// an event emitted right after subscribing go out before the subscriber
    /// was listed, and it was silently lost.
    private nonisolated let continuations = Mutex<[UUID: AsyncStream<Void>.Continuation]>([:])
    private nonisolated let revocationContinuations = Mutex<[UUID: AsyncStream<Void>.Continuation]>([:])

    /// Refresh this many seconds before the JWT `exp` to absorb clock skew.
    private let refreshLeadSeconds: TimeInterval = 60

    public init(baseURL: URL, storage: SessionStorage, send: @escaping CloudAPISend = CloudAPIClient.urlSessionSend) {
        self.baseURL = baseURL
        self.storage = storage
        self.http = AuthHTTP(baseURL: baseURL, send: send)
    }

    public func start() {
        started = true
        session = (try? storage.load()) ?? nil
        scheduleProactiveRefresh()
    }

    /// `start()` once: the store is shared (`CloudAccessToken`), and a second
    /// load from storage must not clobber what an earlier caller already holds.
    public func startIfNeeded() {
        guard !started else { return }
        start()
    }

    public func setSession(_ new: StoredSession) {
        session = new
        try? storage.save(new)
        scheduleProactiveRefresh()
    }

    public func currentSession() -> StoredSession? { session }

    public func clear() {
        session = nil
        try? storage.clear()
        refreshTask?.cancel()
        refreshTask = nil
    }

    public func accessToken() async throws -> String {
        guard let s = session else { throw AuthRequired.notAuthenticated }
        if Self.effectiveExpiry(of: s).timeIntervalSinceNow <= refreshLeadSeconds {
            return try await refreshLocked().accessToken
        }
        return s.accessToken
    }

    /// When the stored `expiresAt` and the access token's own `exp` disagree, the
    /// token wins: a server that reports its refresh-credential lifetime here
    /// (FC's Better-Auth backend did — ~7d session expiry for a ~15m JWT) would
    /// otherwise park us on a dead token, and every Cloud API read 401s with
    /// "Invalid or expired access token" until the session lapses. Taking the
    /// earlier of the two also recovers sessions already persisted with a bad
    /// expiry, since their `exp` is in the past.
    static func effectiveExpiry(of session: StoredSession) -> Date {
        guard let claimed = jwtExpiry(session.accessToken) else { return session.expiresAt }
        return min(claimed, session.expiresAt)
    }

    /// `exp` of a JWT, read without verifying the signature — this only reads the
    /// lifetime the issuer advertised, it is not an authorization decision.
    static func jwtExpiry(_ token: String) -> Date? {
        let segments = token.split(separator: ".", omittingEmptySubsequences: false)
        guard segments.count == 3 else { return nil }
        var payload = String(segments[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let data = Data(base64Encoded: payload),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let exp = json["exp"] as? NSNumber else { return nil }
        return Date(timeIntervalSince1970: exp.doubleValue)
    }

    /// `sub` of a JWT — the authenticated user's id — read without verifying
    /// the signature. Like `jwtExpiry` this is not an authorization decision:
    /// it only names the topic to subscribe to, and the broker's own ACL
    /// decides whether that subscription is allowed.
    ///
    /// FC publishes the inbox ping to `inbox/<auth user id>`, which is a
    /// different UUID from the member actor id this app otherwise works in.
    static func jwtSubject(_ token: String) -> String? {
        let segments = token.split(separator: ".", omittingEmptySubsequences: false)
        guard segments.count == 3 else { return nil }
        var payload = String(segments[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let data = Data(base64Encoded: payload),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sub = json["sub"] as? String,
              !sub.isEmpty else { return nil }
        return sub
    }

    /// The authenticated user's id for the session currently held, if any.
    public func currentUserID() -> String? {
        session.flatMap { Self.jwtSubject($0.accessToken) }
    }

    public func forceRefresh() async throws {
        _ = try await refreshLocked()
    }

    /// A request carrying `staleToken` came back 401. Refresh — unless the
    /// token has already moved on (another caller's refresh finished while
    /// that request was in flight), in which case the current one is the
    /// answer. Concurrent callers share the one refresh in flight
    /// (`refreshLocked`), so a burst of 401s spends the refresh token once.
    public func refreshAfterUnauthorized(staleToken: String) async throws -> String {
        guard let s = session else { throw AuthRequired.notAuthenticated }
        if s.accessToken != staleToken { return s.accessToken }
        return try await refreshLocked().accessToken
    }

    public nonisolated func tokenRefreshes() -> AsyncStream<Void> {
        AsyncStream { continuation in
            let id = UUID()
            continuations.withLock { $0[id] = continuation }
            continuation.onTermination = { [weak self] _ in
                self?.continuations.withLock { $0[id] = nil }
            }
        }
    }

    private func emitRefresh() {
        for c in continuations.withLock({ Array($0.values) }) { c.yield() }
    }

    /// Emits when the server refuses the refresh token and the session is
    /// dropped — it was ended somewhere else. Every later call throws
    /// `AuthRequired`, so the app has to go back to sign-in rather than keep
    /// showing screens that can no longer load.
    public nonisolated func sessionRevocations() -> AsyncStream<Void> {
        AsyncStream { continuation in
            let id = UUID()
            revocationContinuations.withLock { $0[id] = continuation }
            continuation.onTermination = { [weak self] _ in
                self?.revocationContinuations.withLock { $0[id] = nil }
            }
        }
    }

    private func emitRevocation() {
        for c in revocationContinuations.withLock({ Array($0.values) }) { c.yield() }
    }

    private func refreshLocked() async throws -> StoredSession {
        if let inFlightRefresh { return try await inFlightRefresh.value }
        let task = Task { try await self.performRefresh() }
        inFlightRefresh = task
        defer { inFlightRefresh = nil }
        return try await task.value
    }

    private func performRefresh() async throws -> StoredSession {
        guard let s = session else { throw AuthRequired.notAuthenticated }
        struct Req: Encodable { let refreshToken: String }
        struct Res: Decodable { let accessToken: String; let refreshToken: String; let expiresAt: Int }
        do {
            let res: Res = try await http.post("/v1/auth/refresh", body: Req(refreshToken: s.refreshToken))
            let updated = StoredSession(
                accessToken: res.accessToken, refreshToken: res.refreshToken,
                expiresAt: Date(timeIntervalSince1970: TimeInterval(res.expiresAt)),
                isAnonymous: s.isAnonymous, email: s.email
            )
            session = updated
            try? storage.save(updated)
            scheduleProactiveRefresh()
            emitRefresh()
            return updated
        } catch let apiError as CloudAPIError {
            if Self.isRefreshTokenRejected(apiError) {
                // Token is invalid/expired — clear session to force re-login.
                clear()
                emitRevocation()
                throw AuthRequired.notAuthenticated
            }
            // Rate limit, timeout, server or gateway error — keep the session
            // alive so a later attempt can retry instead of forcing a full
            // re-login.
            throw apiError
        } catch {
            // URLError, decoding failure, etc. — preserve the session.
            throw error
        }
    }

    /// Whether a failed `/v1/auth/refresh` means the refresh token itself is
    /// dead (revoked, already used, expired, unknown) rather than that the
    /// refresh could not be done right now.
    ///
    /// Only 400 and 401 qualify: FC answers 400 for a missing token and 401
    /// for anything GoTrue refused. But FC wraps *every* non-2xx GoTrue answer
    /// as 401 `missing_auth`, with GoTrue's body in the message — so a 401
    /// whose embedded upstream status is 429 or 5xx (or names the rate limit)
    /// is a transient failure, not a revocation. 403, 408, 429, 5xx and
    /// anything else keep the session.
    static func isRefreshTokenRejected(_ error: CloudAPIError) -> Bool {
        guard case let .requestFailed(status, _, message) = error, status == 400 || status == 401 else {
            return false
        }
        if message.contains("over_request_rate_limit") || message.contains("over_email_send_rate_limit") {
            return false
        }
        if let upstream = upstreamStatus(in: message), upstream == 429 || upstream >= 500 {
            return false
        }
        return true
    }

    /// GoTrue's status as embedded in FC's "Token refresh failed: {…}" text:
    /// its JSON body carries `"code": <status>`.
    private static func upstreamStatus(in message: String) -> Int? {
        guard let match = message.firstMatch(of: /"code"\s*:\s*(\d{3})/) else { return nil }
        return Int(match.1)
    }

    private func scheduleProactiveRefresh() {
        refreshTask?.cancel()
        guard let s = session else { return }
        let delay = max(0, Self.effectiveExpiry(of: s).timeIntervalSinceNow - refreshLeadSeconds)
        refreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            if Task.isCancelled { return }
            try? await self?.forceRefresh()
        }
    }
}
