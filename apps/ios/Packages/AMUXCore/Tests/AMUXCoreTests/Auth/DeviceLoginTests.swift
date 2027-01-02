import XCTest
@testable import AMUXCore

// MARK: - QR payload parsing

final class DeviceLoginQRCodeTests: XCTestCase {
    private let code = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE"

    func testParsesTeamcluPayload() {
        XCTAssertEqual(DeviceLoginQRCode.code(from: "teamclu://device-login?code=\(code)"), code)
    }

    func testAcceptsOtherBrandScheme() {
        XCTAssertEqual(DeviceLoginQRCode.code(from: "belayo://device-login?code=\(code)"), code)
        XCTAssertEqual(DeviceLoginQRCode.code(from: "teamclu:device-login?code=\(code)"), code)
    }

    func testTrimsWhitespaceAndParsesURL() {
        XCTAssertEqual(DeviceLoginQRCode.code(from: "  teamclu://device-login?code=\(code)\n"), code)
        XCTAssertEqual(DeviceLoginQRCode.code(from: URL(string: "teamclu://device-login?code=\(code)")!), code)
    }

    func testMissingOrEmptyCodeIsRejected() {
        XCTAssertNil(DeviceLoginQRCode.code(from: "teamclu://device-login"))
        XCTAssertNil(DeviceLoginQRCode.code(from: "teamclu://device-login?code="))
        XCTAssertNil(DeviceLoginQRCode.code(from: "teamclu://device-login?token=\(code)"))
    }

    func testJunkIsRejected() {
        XCTAssertNil(DeviceLoginQRCode.code(from: ""))
        XCTAssertNil(DeviceLoginQRCode.code(from: "hello world"))
        XCTAssertNil(DeviceLoginQRCode.code(from: code))
        XCTAssertNil(DeviceLoginQRCode.code(from: "teamclu://invite?code=\(code)"))
        XCTAssertNil(DeviceLoginQRCode.code(from: "https://example.com/?code=\(code)"))
        XCTAssertNil(DeviceLoginQRCode.code(from: "https://example.com/join/device-login?code=\(code)"))
        XCTAssertNil(DeviceLoginQRCode.code(from: "https:///device-login?code=\(code)"))
    }

    func testParsesWebPayload() {
        // The desktop's QR code is a web URL so WeChat / the system camera land on a page.
        XCTAssertEqual(DeviceLoginQRCode.code(from: "https://api.teamclu.cn/device-login?code=\(code)"), code)
        XCTAssertEqual(DeviceLoginQRCode.code(from: "http://localhost:9000/device-login/?code=\(code)"), code)
    }

    func testParsesServerFromQueryAndWebOrigin() {
        XCTAssertEqual(
            DeviceLoginQRCode.parse("teamclu://device-login?code=\(code)&server=https%3A%2F%2Fteamclu.mx5.cn%2F"),
            DeviceLoginPayload(code: code, server: URL(string: "https://teamclu.mx5.cn"))
        )
        XCTAssertEqual(
            DeviceLoginQRCode.parse("https://proxy.example/device-login?code=\(code)&server=https%3A%2F%2Fteamclu.mx5.cn"),
            DeviceLoginPayload(code: code, server: URL(string: "https://teamclu.mx5.cn"))
        )
        XCTAssertEqual(
            DeviceLoginQRCode.parse("https://teamclu.mx5.cn/device-login?code=\(code)"),
            DeviceLoginPayload(code: code, server: URL(string: "https://teamclu.mx5.cn"))
        )
        XCTAssertEqual(
            DeviceLoginQRCode.parse("http://localhost:9000/device-login?code=\(code)"),
            DeviceLoginPayload(code: code, server: URL(string: "http://localhost:9000"))
        )
        XCTAssertEqual(
            DeviceLoginQRCode.parse("teamclu://device-login?code=\(code)"),
            DeviceLoginPayload(code: code, server: nil)
        )
        XCTAssertEqual(
            DeviceLoginQRCode.parse("teamclu://device-login?code=\(code)&server="),
            DeviceLoginPayload(code: code, server: nil)
        )
    }

    func testRejectsInvalidServerParameter() {
        XCTAssertNil(DeviceLoginQRCode.parse("teamclu://device-login?code=\(code)&server=javascript%3Aalert(1)"))
        XCTAssertNil(DeviceLoginQRCode.parse("teamclu://device-login?code=\(code)&server=ftp%3A%2F%2Fexample.com"))
        XCTAssertNil(DeviceLoginQRCode.parse("teamclu://device-login?code=\(code)&server=https%3A%2F%2Fuser%3Apass%40teamclu.mx5.cn"))
        XCTAssertNil(DeviceLoginQRCode.normalizeServer("teamclu.mx5.cn"))
        XCTAssertEqual(DeviceLoginQRCode.displayHost(for: URL(string: "https://teamclu.mx5.cn")!), "teamclu.mx5.cn")
        XCTAssertEqual(DeviceLoginQRCode.displayHost(for: URL(string: "https://teamclu.mx5.cn:8443/api")!), "teamclu.mx5.cn:8443/api")
    }
}

// MARK: - HTTP client

final class CloudAPIDeviceLoginAPITests: XCTestCase {
    func testClaimPostsCodeAndLabelWithoutBearer() async throws {
        let captured = LockedBox<URLRequest>()
        let send: CloudAPISend = { req in
            captured.set(req)
            let body = #"{"claimToken":"ct","displayName":"Ada","orgName":null,"expiresAt":"2026-12-12T10:00:00.000Z","matchCode":"42"}"#
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let api = CloudAPIDeviceLoginAPI(baseURL: URL(string: "https://cloud.example")!, send: send)
        let claim = try await api.claim(code: "c1", deviceLabel: "iPhone")
        XCTAssertEqual(claim, DeviceLoginClaim(claimToken: "ct", displayName: "Ada", orgName: nil, expiresAt: "2026-12-12T10:00:00.000Z", matchCode: "42"))
        let req = try XCTUnwrap(captured.get())
        XCTAssertEqual(req.url?.absoluteString, "https://cloud.example/v1/auth/device-login/claim")
        XCTAssertNil(req.value(forHTTPHeaderField: "Authorization"))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: String])
        XCTAssertEqual(json, ["code": "c1", "deviceLabel": "iPhone"])
    }

    func testRedeemDecodesStatus() async throws {
        let send: CloudAPISend = { req in
            let body = #"{"status":"consumed","refreshToken":"rt"}"#
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let api = CloudAPIDeviceLoginAPI(baseURL: URL(string: "https://cloud.example")!, send: send)
        let result = try await api.redeem(claimToken: "ct")
        XCTAssertEqual(result, DeviceLoginRedeem(status: .consumed, refreshToken: "rt"))
    }
}

// MARK: - Poll state machine

private actor StubDeviceLoginAPI: DeviceLoginAPI {
    var claimResult: Result<DeviceLoginClaim, Error>
    var redeemResults: [Result<DeviceLoginRedeem, Error>]
    private(set) var redeemCalls = 0
    private(set) var claimedCodes: [String] = []

    init(claim: Result<DeviceLoginClaim, Error>, redeems: [Result<DeviceLoginRedeem, Error>]) {
        self.claimResult = claim
        self.redeemResults = redeems
    }

    func claim(code: String, deviceLabel: String) async throws -> DeviceLoginClaim {
        claimedCodes.append(code)
        return try claimResult.get()
    }

    func redeem(claimToken: String) async throws -> DeviceLoginRedeem {
        redeemCalls += 1
        // Repeat the last scripted answer once the script runs out.
        let next = redeemResults.count > 1 ? redeemResults.removeFirst() : redeemResults[0]
        return try next.get()
    }
}

@MainActor
private final class AdoptRecorder {
    var tokens: [String] = []
    var error: Error?
}

@MainActor
final class DeviceLoginFlowTests: XCTestCase {
    private let validClaim = DeviceLoginClaim(
        claimToken: "claim-1", displayName: "Ada", orgName: "Acme",
        expiresAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(120)),
        matchCode: "37"
    )

    private func makeFlow(
        _ api: StubDeviceLoginAPI, recorder: AdoptRecorder, now: @escaping @Sendable () -> Date = { Date() }
    ) -> DeviceLoginFlow {
        DeviceLoginFlow(
            api: api,
            deviceLabel: "iPhone",
            sleep: { _ in },
            now: now,
            adopt: { token in
                recorder.tokens.append(token)
                if let error = recorder.error { throw error }
            }
        )
    }

    func testClaimedThenConsumedAdoptsTokenOnce() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .claimed, refreshToken: nil)),
            .success(.init(status: .claimed, refreshToken: nil)),
            .success(.init(status: .consumed, refreshToken: "rt-1")),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "code-1")
        XCTAssertEqual(flow.phase, .signedIn)
        XCTAssertEqual(recorder.tokens, ["rt-1"])
        let calls = await api.redeemCalls
        XCTAssertEqual(calls, 3)
        let codes = await api.claimedCodes
        XCTAssertEqual(codes, ["code-1"])
    }

    func testSubmitIgnoresJunkAndStartsOnValidPayload() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt-2")),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        XCTAssertFalse(flow.submit(scanned: "https://example.com"))
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertTrue(flow.submit(scanned: "teamclu://device-login?code=abc"))
        XCTAssertFalse(flow.submit(scanned: "teamclu://device-login?code=abc"), "second scan while busy is ignored")
        for _ in 0..<200 where flow.phase != .signedIn { await Task.yield() }
        XCTAssertEqual(flow.phase, .signedIn)
        XCTAssertEqual(recorder.tokens, ["rt-2"])
        let codes = await api.claimedCodes
        XCTAssertEqual(codes, ["abc"])
    }

    func testDenied() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .claimed, refreshToken: nil)),
            .success(.init(status: .denied, refreshToken: nil)),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.denied))
        XCTAssertTrue(recorder.tokens.isEmpty)
    }

    func testExpired() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .expired, refreshToken: nil)),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.expired))
        XCTAssertTrue(recorder.tokens.isEmpty)
    }

    func testRedeem404IsExpired() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .failure(CloudAPIError.requestFailed(status: 404, code: "not_found", message: "gone")),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.expired))
    }

    func testClaim404IsInvalidCode() async {
        let api = StubDeviceLoginAPI(
            claim: .failure(CloudAPIError.requestFailed(status: 404, code: "not_found", message: "gone")),
            redeems: [.success(.init(status: .claimed, refreshToken: nil))]
        )
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.invalidCode))
        let calls = await api.redeemCalls
        XCTAssertEqual(calls, 0)
    }

    func testConsumedWithoutTokenDoesNotAdopt() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: nil)),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.expired))
        XCTAssertTrue(recorder.tokens.isEmpty)
    }

    func testTransientErrorsAreRetriedThenGiveUp() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .failure(CloudAPIError.requestFailed(status: 503, code: nil, message: "busy")),
            .success(.init(status: .consumed, refreshToken: "rt")),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .signedIn)
        XCTAssertEqual(recorder.tokens, ["rt"])

        let failing = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .failure(CloudAPIError.requestFailed(status: 503, code: nil, message: "busy")),
        ])
        let flow2 = makeFlow(failing, recorder: AdoptRecorder())
        await flow2.run(code: "c")
        XCTAssertEqual(flow2.phase, .failed(.failed("busy")))
    }

    func testClientDeadlineStopsPolling() async {
        let past = DeviceLoginClaim(
            claimToken: "ct", displayName: nil, orgName: nil,
            expiresAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-60)),
            matchCode: "11"
        )
        let api = StubDeviceLoginAPI(claim: .success(past), redeems: [
            .success(.init(status: .claimed, refreshToken: nil)),
        ])
        let flow = makeFlow(api, recorder: AdoptRecorder())
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.expired))
    }

    func testAdoptFailureSurfaces() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt")),
        ])
        let recorder = AdoptRecorder()
        recorder.error = CloudAPIError.requestFailed(status: 401, code: nil, message: "refresh failed")
        let flow = makeFlow(api, recorder: recorder)
        await flow.run(code: "c")
        XCTAssertEqual(flow.phase, .failed(.failed("refresh failed")))
        XCTAssertEqual(recorder.tokens, ["rt"])
    }

    func testCancelReturnsToIdleWithoutAdopting() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .claimed, refreshToken: nil)),
        ])
        let recorder = AdoptRecorder()
        let flow = DeviceLoginFlow(
            api: api, deviceLabel: "iPhone",
            sleep: { _ in try await Task.sleep(for: .milliseconds(5)) },
            adopt: { recorder.tokens.append($0) }
        )
        flow.start(code: "c")
        for _ in 0..<500 {
            if case .awaitingConfirmation = flow.phase { break }
            await Task.yield()
        }
        XCTAssertEqual(flow.phase, .awaitingConfirmation(.init(displayName: "Ada", orgName: "Acme"), matchCode: "37"))
        flow.cancel()
        XCTAssertEqual(flow.phase, .idle)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertTrue(recorder.tokens.isEmpty)
    }

    func testClaimWithoutMatchCodeFailsToDecode() async {
        let send: CloudAPISend = { req in
            let body = #"{"claimToken":"ct","displayName":null,"orgName":null,"expiresAt":"2026-12-12T10:00:00.000Z"}"#
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let api = CloudAPIDeviceLoginAPI(baseURL: URL(string: "https://cloud.example")!, send: send)
        do { _ = try await api.claim(code: "c", deviceLabel: "iPhone"); XCTFail("matchCode is required") }
        catch {}
    }

    func testLinkStartedFlowDoesNotClaimUntilConfirmed() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt-link")),
        ])
        let recorder = AdoptRecorder()
        let flow = makeFlow(api, recorder: recorder)
        flow.startFromLink(code: "link-code")
        XCTAssertEqual(flow.phase, .confirmingLink(code: "link-code", server: nil))
        XCTAssertFalse(flow.isBusy)
        XCTAssertFalse(flow.submit(scanned: "teamclu://device-login?code=other"), "no scan while the link waits")
        for _ in 0..<50 { await Task.yield() }
        var codes = await api.claimedCodes
        XCTAssertEqual(codes, [], "nothing is claimed before the user confirms")

        flow.confirmLink()
        for _ in 0..<200 where flow.phase != .signedIn { await Task.yield() }
        XCTAssertEqual(flow.phase, .signedIn)
        codes = await api.claimedCodes
        XCTAssertEqual(codes, ["link-code"])
        XCTAssertEqual(recorder.tokens, ["rt-link"])
    }

    func testLinkStartedFlowCancelledNeverClaims() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt")),
        ])
        let flow = makeFlow(api, recorder: AdoptRecorder())
        flow.startFromLink(code: "link-code")
        flow.cancel()
        flow.confirmLink() // no-op once cancelled
        for _ in 0..<50 { await Task.yield() }
        XCTAssertEqual(flow.phase, .idle)
        let codes = await api.claimedCodes
        XCTAssertEqual(codes, [])
    }

    func testAccountLabel() {
        XCTAssertEqual(DeviceLoginAccount(displayName: "Ada", orgName: "Acme").label, "Ada · Acme")
        XCTAssertEqual(DeviceLoginAccount(displayName: "Ada", orgName: nil).label, "Ada")
        XCTAssertEqual(DeviceLoginAccount(displayName: " ", orgName: "Acme").label, "Acme")
        XCTAssertNil(DeviceLoginAccount(displayName: nil, orgName: nil).label)
    }

    func testScanSwitchesServerAfterProbeAndClaimsTargetServer() async {
        let defaultAPI = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt-default")),
        ])
        let targetAPI = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt-private")),
        ])
        let probed = LockedBox<URL>()
        var adoptedServers: [URL] = []
        var activeServer = URL(string: "https://api.teamclu.cn")!
        let recorder = AdoptRecorder()

        let flow = DeviceLoginFlow(
            api: defaultAPI,
            deviceLabel: "iPhone",
            currentBaseURL: { activeServer },
            makeAPI: { _ in targetAPI },
            probeServer: { url in
                probed.set(url)
                return .reachable
            },
            adoptServer: { url in
                adoptedServers.append(url)
                activeServer = url
            },
            sleep: { _ in },
            adopt: { recorder.tokens.append($0) }
        )

        XCTAssertTrue(flow.submit(scanned: "https://teamclu.mx5.cn/device-login?code=code-private"))
        for _ in 0..<200 where flow.phase != .signedIn { await Task.yield() }
        XCTAssertEqual(flow.phase, .signedIn)
        XCTAssertEqual(probed.get(), URL(string: "https://teamclu.mx5.cn"))
        XCTAssertEqual(adoptedServers, [URL(string: "https://teamclu.mx5.cn")!])
        let defaultCodes = await defaultAPI.claimedCodes
        let targetCodes = await targetAPI.claimedCodes
        XCTAssertEqual(defaultCodes, [])
        XCTAssertEqual(targetCodes, ["code-private"])
        XCTAssertEqual(recorder.tokens, ["rt-private"])
    }

    func testLinkWithServerWaitsForConfirmationBeforeProbingOrSwitching() async {
        let defaultAPI = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [])
        let targetAPI = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt-link-private")),
        ])
        let probed = LockedBox<URL>()
        var adoptedServers: [URL] = []
        let recorder = AdoptRecorder()

        let flow = DeviceLoginFlow(
            api: defaultAPI,
            deviceLabel: "iPhone",
            currentBaseURL: { URL(string: "https://api.teamclu.cn") },
            makeAPI: { _ in targetAPI },
            probeServer: { url in
                probed.set(url)
                return .reachable
            },
            adoptServer: { adoptedServers.append($0) },
            sleep: { _ in },
            adopt: { recorder.tokens.append($0) }
        )

        let targetURL = URL(string: "https://teamclu.mx5.cn/")!
        flow.startFromLink(code: "link-code", server: targetURL)
        XCTAssertEqual(flow.phase, .confirmingLink(code: "link-code", server: URL(string: "https://teamclu.mx5.cn")))
        XCTAssertNil(probed.get())
        XCTAssertEqual(adoptedServers, [])

        flow.confirmLink()
        for _ in 0..<200 where flow.phase != .signedIn { await Task.yield() }
        XCTAssertEqual(flow.phase, .signedIn)
        XCTAssertEqual(probed.get(), URL(string: "https://teamclu.mx5.cn"))
        XCTAssertEqual(adoptedServers, [URL(string: "https://teamclu.mx5.cn")!])
        XCTAssertEqual(recorder.tokens, ["rt-link-private"])
    }

    func testSameServerSkipsProbeAndSwitch() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [
            .success(.init(status: .consumed, refreshToken: "rt-same")),
        ])
        let probed = LockedBox<URL>()
        var adoptedServers: [URL] = []
        let recorder = AdoptRecorder()

        let flow = DeviceLoginFlow(
            api: api,
            deviceLabel: "iPhone",
            currentBaseURL: { URL(string: "https://api.teamclu.cn/") },
            probeServer: { url in
                probed.set(url)
                return .reachable
            },
            adoptServer: { adoptedServers.append($0) },
            sleep: { _ in },
            adopt: { recorder.tokens.append($0) }
        )

        await flow.run(code: "same-code", server: URL(string: "https://api.teamclu.cn"))
        XCTAssertEqual(flow.phase, .signedIn)
        XCTAssertNil(probed.get())
        XCTAssertEqual(adoptedServers, [])
        XCTAssertEqual(recorder.tokens, ["rt-same"])
    }

    func testProbeFailureDoesNotSwitchServer() async {
        let api = StubDeviceLoginAPI(claim: .success(validClaim), redeems: [])
        var adoptedServers: [URL] = []
        let flow = DeviceLoginFlow(
            api: api,
            deviceLabel: "iPhone",
            currentBaseURL: { URL(string: "https://api.teamclu.cn") },
            probeServer: { _ in .badStatus(404) },
            adoptServer: { adoptedServers.append($0) },
            sleep: { _ in },
            adopt: { _ in }
        )

        await flow.run(code: "bad-server-code", server: URL(string: "https://not-teamclu.example"))
        XCTAssertEqual(adoptedServers, [])
        let claimed = await api.claimedCodes
        XCTAssertEqual(claimed, [])
        if case .failed(.failed(let message)) = flow.phase {
            XCTAssertTrue(message.contains("404"))
        } else {
            XCTFail("expected failed server probe, got \(flow.phase)")
        }
    }
}
