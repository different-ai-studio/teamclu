import Foundation
import Testing
@testable import AMUXCore

@Suite("Agent daemon update")
struct AgentDaemonUpdateTests {
    // MARK: - Cloud API decode

    @Test
    func getActorDecodesClientVersions() async throws {
        let client = CloudAPIClient(
            configuration: configuration(),
            accessToken: { "access-token" },
            send: { request in
                #expect(request.httpMethod == "GET")
                #expect(request.url?.path == "/v1/actors/agent-1")
                return try Self.response("""
                {
                  "id": "agent-1", "teamId": "team-1", "kind": "agent",
                  "displayName": "Bot",
                  "clientVersions": [
                    { "clientType": "daemon", "version": "0.9.3", "deviceId": "dev-a",
                      "build": null, "lastReportedAt": "2026-12-01T10:00:00Z" },
                    { "clientType": "daemon", "version": "0.10.1", "deviceId": "dev-b",
                      "build": "abc123", "lastReportedAt": "2026-12-10T10:00:00Z" },
                    { "clientType": "ios", "version": "1.2", "deviceId": "phone",
                      "build": "53", "lastReportedAt": "2026-12-11T10:00:00Z" }
                  ]
                }
                """)
            }
        )
        let versions = try await CloudAPIActorRepository(client: client).listClientVersions(actorID: "agent-1")
        #expect(versions.count == 3)
        #expect(versions[0].clientType == "daemon")
        #expect(versions[0].build == nil)
        #expect(versions[1].build == "abc123")
        #expect(versions[1].deviceID == "dev-b")
        #expect(versions[1].lastReportedAt != nil)

        let daemons = ActorClientVersion.daemons(versions)
        #expect(daemons.map(\.deviceID) == ["dev-b", "dev-a"])
        #expect(ActorClientVersion.newest(daemons)?.version == "0.10.1")
    }

    @Test
    func getActorWithoutClientVersionsDecodesEmpty() async throws {
        let client = CloudAPIClient(
            configuration: configuration(),
            accessToken: { "access-token" },
            send: { _ in
                try Self.response(#"{ "id": "agent-1", "teamId": "team-1", "kind": "agent" }"#)
            }
        )
        let versions = try await CloudAPIActorRepository(client: client).listClientVersions(actorID: "agent-1")
        #expect(versions.isEmpty)
    }

    @Test
    func createManagementGrantPostsTeamAndScopes() async throws {
        let captured = BodyBox()
        let client = CloudAPIClient(
            configuration: configuration(),
            accessToken: { "access-token" },
            send: { request in
                #expect(request.httpMethod == "POST")
                #expect(request.url?.path == "/v1/agents/agent-1/management-grants")
                await captured.set(request.httpBody)
                return try Self.response("""
                {
                  "grant": "signed-grant", "expiresAt": "2026-12-12T10:05:00Z",
                  "nonce": "nonce-1", "requesterActorId": "me-1",
                  "targetAgentId": "agent-1", "scopes": ["daemon:update"]
                }
                """)
            }
        )
        let grant = try await CloudAPIActorRepository(client: client)
            .createManagementGrant(agentID: "agent-1", teamID: "team-1", scopes: ["daemon:update"])
        #expect(grant.grant == "signed-grant")
        #expect(grant.nonce == "nonce-1")
        #expect(grant.requesterActorID == "me-1")
        #expect(grant.targetAgentID == "agent-1")
        #expect(grant.expiresAt != nil)

        let body = try #require(await captured.value)
        let json = try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        #expect(json["teamId"] as? String == "team-1")
        #expect(json["scopes"] as? [String] == ["daemon:update"])
    }

    @Test
    func createManagementGrantSurfacesForbidden() async throws {
        let client = CloudAPIClient(
            configuration: configuration(),
            accessToken: { "access-token" },
            send: { _ in
                try Self.response(#"{ "error": { "code": "forbidden", "message": "owner only" } }"#, status: 403)
            }
        )
        await #expect(throws: CloudAPIError.self) {
            _ = try await CloudAPIActorRepository(client: client)
                .createManagementGrant(agentID: "agent-1", teamID: "team-1", scopes: ["daemon:update"])
        }
    }

    // MARK: - RPC request / response

    @Test
    func daemonUpdateRequestUsesNonceAndGrantRequester() {
        let grant = AgentManagementGrant(grant: "signed", expiresAt: nil, nonce: "nonce-7",
                                         requesterActorID: "me-1", targetAgentID: "agent-1",
                                         scopes: ["daemon:update"])
        let req = TeamcluService.makeDaemonUpdateRequest(grant: grant,
                                                         fallbackRequesterActorID: "local",
                                                         install: true)
        #expect(req.requestID == "nonce-7")
        #expect(req.requesterActorID == "me-1")
        guard case .daemonUpdate(let update)? = req.method else {
            Issue.record("expected daemonUpdate method")
            return
        }
        #expect(update.managementGrant == "signed")
        #expect(update.install == true)
    }

    @Test
    func daemonUpdateRequestFallsBackToLocalRequester() {
        let grant = AgentManagementGrant(grant: "g", expiresAt: nil, nonce: "n",
                                         requesterActorID: "", targetAgentID: "a", scopes: [])
        let req = TeamcluService.makeDaemonUpdateRequest(grant: grant,
                                                         fallbackRequesterActorID: "local",
                                                         install: false)
        #expect(req.requesterActorID == "local")
        #expect(req.daemonUpdate.install == false)
    }

    @Test
    func daemonUpdateResultParsing() throws {
        #expect(throws: DaemonUpdateRPCError.timeout) {
            _ = try TeamcluService.daemonUpdateResult(from: nil)
        }

        var failed = Teamclu_RpcResponse()
        failed.success = false
        failed.error = "management_forbidden: expired"
        #expect(throws: DaemonUpdateRPCError.failed("management_forbidden: expired")) {
            _ = try TeamcluService.daemonUpdateResult(from: failed)
        }

        var empty = Teamclu_RpcResponse()
        empty.success = true
        #expect(throws: DaemonUpdateRPCError.missingResult) {
            _ = try TeamcluService.daemonUpdateResult(from: empty)
        }

        var ok = Teamclu_RpcResponse()
        ok.success = true
        var result = Teamclu_DaemonUpdateResult()
        result.status = "update_available"
        result.currentVersion = "0.9.0"
        result.latestVersion = "0.10.0"
        ok.daemonUpdateResult = result
        let parsed = try TeamcluService.daemonUpdateResult(from: ok)
        #expect(DaemonUpdateStatus(parsed) == .updateAvailable(current: "0.9.0", latest: "0.10.0"))
    }

    @Test
    func statusMapping() {
        func status(_ raw: String, detail: String = "") -> DaemonUpdateStatus {
            var r = Teamclu_DaemonUpdateResult()
            r.status = raw
            r.currentVersion = "1.0.0"
            r.latestVersion = "1.1.0"
            r.detail = detail
            return DaemonUpdateStatus(r)
        }
        #expect(status("up_to_date") == .upToDate(current: "1.0.0"))
        #expect(status("started") == .updating(current: "1.0.0", latest: "1.1.0"))
        #expect(status("in_progress") == .updating(current: "1.0.0", latest: "1.1.0"))
        #expect(status("unsupported", detail: "bundled") == .unsupported(current: "1.0.0", detail: "bundled"))
        #expect(status("weird") == .unknown(raw: "weird", current: "1.0.0"))
    }

    // MARK: - Model

    @Test @MainActor
    func modelMintsAFreshGrantPerStep() async {
        let minted = Counter()
        let calls = CallLog()
        let model = AgentDaemonUpdateModel(
            agentID: "agent-1",
            mintGrant: { agentID in
                let n = await minted.next()
                return AgentManagementGrant(grant: "g\(n)", expiresAt: nil, nonce: "n\(n)",
                                            requesterActorID: "me", targetAgentID: agentID,
                                            scopes: ["daemon:update"])
            },
            sendUpdate: { _, grant, install in
                calls.entries.append((grant.nonce, install))
                var r = Teamclu_DaemonUpdateResult()
                r.currentVersion = "1.0.0"
                r.latestVersion = "1.1.0"
                r.status = install ? "started" : "update_available"
                return r
            }
        )
        await model.check()
        #expect(model.status == .updateAvailable(current: "1.0.0", latest: "1.1.0"))
        await model.install()
        #expect(model.status == .updating(current: "1.0.0", latest: "1.1.0"))
        #expect(calls.entries.map(\.0) == ["n1", "n2"])
        #expect(calls.entries.map(\.1) == [false, true])
        #expect(model.errorMessage == nil)
        #expect(model.isWorking == false)
    }

    @Test @MainActor
    func modelSurfacesErrors() async {
        let model = AgentDaemonUpdateModel(
            agentID: "agent-1",
            mintGrant: { _ in throw CloudAPIError.requestFailed(status: 403, code: "forbidden", message: "owner only") },
            sendUpdate: { _, _, _ in Teamclu_DaemonUpdateResult() }
        )
        await model.check()
        #expect(model.status == nil)
        #expect(model.errorMessage == "owner only")
    }

    // MARK: - Helpers

    private func configuration() -> CloudAPIConfiguration {
        CloudAPIConfiguration(baseURL: URL(string: "https://fc.example.com")!)
    }

    private static func response(_ json: String, status: Int = 200) throws -> (Data, HTTPURLResponse) {
        let url = URL(string: "https://fc.example.com")!
        let http = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
        return (Data(json.utf8), http)
    }
}

private actor BodyBox {
    private(set) var value: Data?
    func set(_ data: Data?) { value = data }
}

private actor Counter {
    private var n = 0
    func next() -> Int { n += 1; return n }
}

@MainActor
private final class CallLog {
    var entries: [(String, Bool)] = []
}
