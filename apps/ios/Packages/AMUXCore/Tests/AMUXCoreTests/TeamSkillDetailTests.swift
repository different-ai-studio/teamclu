import Testing
import Foundation
@testable import AMUXCore

@Suite("Team skill detail Cloud API")
struct TeamSkillDetailTests {

    private final class Box: @unchecked Sendable {
        private let lock = NSLock()
        private var value: URLRequest?
        func set(_ v: URLRequest) { lock.lock(); value = v; lock.unlock() }
        func get() -> URLRequest? { lock.lock(); defer { lock.unlock() }; return value }
    }

    @Test("decodes metadata and versions newest first, encoding a Chinese slug")
    func decodes() async throws {
        let seen = Box()
        let client = CloudAPIClient(
            configuration: CloudAPIConfiguration(baseURL: URL(string: "https://fc.example.com")!),
            accessToken: { "access-token" },
            send: { request in
                seen.set(request)
                let http = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data("""
                {
                  "id": "s1", "slug": "整车成本", "displayName": "  ",
                  "summary": "x", "whenToUse": "y", "whenNotToUse": "z",
                  "requires": ["feishu"], "ownerActorId": "a1",
                  "supersededBy": null, "updatedAt": "2026-12-01T08:00:00.000Z",
                  "versions": [
                    { "version": 1, "changelog": "first", "size": 10, "createdBy": "a1",
                      "createdAt": "2026-11-01T08:00:00.000Z" },
                    { "version": 2, "changelog": "second", "size": 12, "createdBy": "a2",
                      "createdAt": null }
                  ]
                }
                """.utf8), http)
            }
        )
        let repo = CloudAPITeamResourceRepository(client: client)
        let detail = try await repo.skillDetail(teamID: "team-1", slug: "整车成本", actorID: "me")
        #expect(detail.displayName == nil)
        #expect(detail.whenNotToUse == "z")
        #expect(detail.requires == ["feishu"])
        #expect(detail.ownerActorID == "a1")
        #expect(detail.updatedAt != nil)
        #expect(detail.versions.map(\.version) == [2, 1])
        #expect(detail.versions[1].changelog == "first")
        #expect(detail.versions[0].createdAt == nil)
        let request = try #require(seen.get())
        #expect(request.url?.path == "/v1/teams/team-1/skills/整车成本")
        #expect(request.url?.query == "actorId=me")
    }
}
