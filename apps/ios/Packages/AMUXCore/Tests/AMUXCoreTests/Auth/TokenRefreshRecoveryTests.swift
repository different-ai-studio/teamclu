import XCTest
@testable import AMUXCore

/// Which refresh failures end the session, and how a 401 is recovered.
final class TokenRefreshRecoveryTests: XCTestCase {
    private func failure(_ status: Int, _ message: String = "") -> CloudAPIError {
        .requestFailed(status: status, code: "missing_auth", message: message)
    }

    func testDeadRefreshTokensAreRejections() {
        XCTAssertTrue(SessionStore.isRefreshTokenRejected(failure(400, "refreshToken is required")))
        XCTAssertTrue(SessionStore.isRefreshTokenRejected(failure(401,
            #"Token refresh failed: {"code":400,"error_code":"refresh_token_not_found","msg":"Invalid Refresh Token: Refresh Token Not Found"}"#)))
        XCTAssertTrue(SessionStore.isRefreshTokenRejected(failure(401,
            #"Token refresh failed: {"code":400,"error_code":"refresh_token_already_used"}"#)))
        XCTAssertTrue(SessionStore.isRefreshTokenRejected(failure(401, "Unauthorized")))
    }

    func testTransientFailuresKeepTheSession() {
        for status in [403, 404, 408, 429, 500, 502, 503] {
            XCTAssertFalse(SessionStore.isRefreshTokenRejected(failure(status)), "\(status)")
        }
        // FC wraps every GoTrue error as 401; GoTrue's own status says what it was.
        XCTAssertFalse(SessionStore.isRefreshTokenRejected(failure(401,
            #"Token refresh failed: {"code":429,"error_code":"over_request_rate_limit","msg":"Request rate limit reached"}"#)))
        XCTAssertFalse(SessionStore.isRefreshTokenRejected(failure(401,
            #"Token refresh failed: {"code":500,"msg":"Database error"}"#)))
        XCTAssertFalse(SessionStore.isRefreshTokenRejected(failure(401,
            #"Token refresh failed: {"code": 503, "msg":"upstream"}"#)))
    }

    func testARateLimitedRefreshKeepsTheSession() async throws {
        let storage = InMemorySessionStorage()
        try storage.save(StoredSession(accessToken: "old", refreshToken: "rt",
            expiresAt: Date().addingTimeInterval(3600), isAnonymous: false, email: nil))
        let store = SessionStore(baseURL: URL(string: "https://c")!, storage: storage, send: { req in
            let json = #"{"error":{"code":"rate_limited","message":"slow down"}}"#
            return (Data(json.utf8), HTTPURLResponse(url: req.url!, statusCode: 429, httpVersion: nil, headerFields: nil)!)
        })
        await store.start()
        do { try await store.forceRefresh(); XCTFail("expected throw") } catch {}
        let remaining = await store.currentSession()
        XCTAssertNotNil(remaining)
    }

    // MARK: - 401 retry

    private actor Calls {
        var authorizations: [String] = []
        var refreshes = 0
        func record(_ auth: String?) { authorizations.append(auth ?? "") }
        func refreshed() { refreshes += 1 }
    }

    private func client(calls: Calls, acceptedToken: String, refreshTo: String) -> CloudAPIClient {
        CloudAPIClient(
            configuration: CloudAPIConfiguration(baseURL: URL(string: "https://fc.example.com")!),
            accessToken: { "stale" },
            send: { request in
                let auth = request.value(forHTTPHeaderField: "Authorization")
                await calls.record(auth)
                let ok = auth == "Bearer \(acceptedToken)"
                let body = ok ? #"{"ok":true}"# : #"{"error":{"code":"missing_auth","message":"expired"}}"#
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: ok ? 200 : 401,
                                                         httpVersion: nil, headerFields: nil)!)
            },
            onUnauthorized: { stale in
                XCTAssertEqual(stale, "stale")
                await calls.refreshed()
                return refreshTo
            }
        )
    }

    private struct Ack: Decodable, Sendable { let ok: Bool }

    func testA401IsRefreshedAndRetriedOnce() async throws {
        let calls = Calls()
        let ack: Ack = try await client(calls: calls, acceptedToken: "fresh", refreshTo: "fresh").get("/v1/x")
        XCTAssertTrue(ack.ok)
        let auths = await calls.authorizations
        let refreshes = await calls.refreshes
        XCTAssertEqual(auths, ["Bearer stale", "Bearer fresh"])
        XCTAssertEqual(refreshes, 1)
    }

    func testAStill401RetryIsNotRetriedAgain() async throws {
        let calls = Calls()
        do {
            let _: Ack = try await client(calls: calls, acceptedToken: "never", refreshTo: "fresh").get("/v1/x")
            XCTFail("expected 401")
        } catch let CloudAPIError.requestFailed(status, _, _) {
            XCTAssertEqual(status, 401)
        }
        let auths = await calls.authorizations
        XCTAssertEqual(auths.count, 2)
    }

    func testNoRetryWhenTheRefreshYieldsTheSameToken() async throws {
        let calls = Calls()
        do {
            try await client(calls: calls, acceptedToken: "never", refreshTo: "stale").deleteVoid("/v1/x")
            XCTFail("expected 401")
        } catch {}
        let auths = await calls.authorizations
        XCTAssertEqual(auths, ["Bearer stale"])
    }

    func testConcurrent401sShareOneRefresh() async throws {
        let storage = InMemorySessionStorage()
        try storage.save(StoredSession(accessToken: "stale", refreshToken: "rt",
            expiresAt: Date().addingTimeInterval(3600), isAnonymous: false, email: nil))
        let refreshes = LockedBox<Int>(); refreshes.set(0)
        let store = SessionStore(baseURL: URL(string: "https://c")!, storage: storage, send: { req in
            refreshes.set((refreshes.get() ?? 0) + 1)
            try await Task.sleep(for: .milliseconds(50))
            let json = #"{"accessToken":"fresh","refreshToken":"rt2","expiresAt":9000000000}"#
            return (Data(json.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        })
        await store.start()
        let tokens = try await withThrowingTaskGroup(of: String.self) { group in
            for _ in 0..<5 { group.addTask { try await store.refreshAfterUnauthorized(staleToken: "stale") } }
            var out: [String] = []
            for try await t in group { out.append(t) }
            return out
        }
        XCTAssertEqual(Set(tokens), ["fresh"])
        XCTAssertEqual(refreshes.get(), 1)
        // A late 401 for the old token after the refresh landed: no second refresh.
        let late = try await store.refreshAfterUnauthorized(staleToken: "stale")
        XCTAssertEqual(late, "fresh")
        XCTAssertEqual(refreshes.get(), 1)
    }
}
