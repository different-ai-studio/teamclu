import Testing
import Foundation
@testable import AMUXCore

@Suite("Team documents tree")
struct TeamDocumentTreeTests {

    private func file(_ path: String, size: Int64 = 1) -> TeamDocumentFile {
        TeamDocumentFile(path: path, size: size, version: 1)
    }

    @Test("flat paths fold into nested folders, folders before files")
    func buildsNestedTree() throws {
        let tree = TeamDocumentFolder.build(root: .documents, items: [
            file("documents/财务/报表.xlsx"),
            file("documents/财务/2024/一月.pdf"),
            file("documents/readme.md"),
            file("documents/合同/甲方.docx"),
        ])
        #expect(tree.path == "documents")
        #expect(tree.files.map(\.name) == ["readme.md"])
        #expect(Set(tree.folders.map(\.name)) == ["财务", "合同"])
        #expect(tree.fileCount == 4)

        let finance = try #require(tree.folder(at: "documents/财务"))
        #expect(finance.folders.map(\.name) == ["2024"])
        #expect(finance.folders.first?.path == "documents/财务/2024")
        #expect(finance.files.map(\.path) == ["documents/财务/报表.xlsx"])
        #expect(tree.folder(at: "documents/财务/2024")?.files.map(\.name) == ["一月.pdf"])
        #expect(tree.folder(at: "documents/nope") == nil)
    }

    @Test("each level sorts in Finder order")
    func finderOrder() {
        let tree = TeamDocumentFolder.build(root: .knowledge, items: [
            file("knowledge/note10.md"),
            file("knowledge/note2.md"),
            file("knowledge/B/x.md"),
            file("knowledge/a/x.md"),
        ])
        #expect(tree.files.map(\.name) == ["note2.md", "note10.md"])
        #expect(tree.folders.map(\.name) == ["a", "B"])
    }

    @Test("paths outside the root are dropped")
    func dropsForeignPaths() {
        let tree = TeamDocumentFolder.build(root: .documents, items: [
            file("knowledge/x.md"),
            file("documentsX/y.md"),
            file("documents/"),
            file("documents/ok.md"),
        ])
        #expect(tree.fileCount == 1)
        #expect(tree.files.first?.path == "documents/ok.md")
    }

    @Test("content kind follows the extension")
    func contentKind() {
        #expect(TeamDocumentContent.kind(forFileNamed: "a.md") == .markdown)
        #expect(TeamDocumentContent.kind(forFileNamed: "A.MARKDOWN") == .markdown)
        #expect(TeamDocumentContent.kind(forFileNamed: "notes.txt") == .text)
        #expect(TeamDocumentContent.kind(forFileNamed: "Makefile") == .text)
        #expect(TeamDocumentContent.kind(forFileNamed: "报表.xlsx") == .quickLook)
        #expect(TeamDocumentContent.kind(forFileNamed: "scan.pdf") == .quickLook)
        #expect(TeamDocumentContent.fileExtension(of: ".gitignore") == "")
    }

    @Test("legacy AMXC envelope is recognised by its magic and version byte")
    func legacyEnvelope() {
        #expect(TeamDocumentContent.isLegacyEncrypted(Data([0x41, 0x4D, 0x58, 0x43, 0x01, 0xFF])))
        #expect(TeamDocumentContent.isLegacyEncrypted(Data([0x41, 0x4D, 0x58, 0x43, 0x02])))
        #expect(!TeamDocumentContent.isLegacyEncrypted(Data([0x41, 0x4D, 0x58, 0x43, 0x03])))
        #expect(!TeamDocumentContent.isLegacyEncrypted(Data("AMXC".utf8)))
        #expect(!TeamDocumentContent.isLegacyEncrypted(Data("# AMXC notes".utf8)))
    }

    @Test("inline text is refused for binary or oversize bytes")
    func inlineText() {
        #expect(TeamDocumentContent.inlineText(Data("# hi".utf8), kind: .markdown) == "# hi")
        #expect(TeamDocumentContent.inlineText(Data("x".utf8), kind: .quickLook) == nil)
        #expect(TeamDocumentContent.inlineText(Data([0xFF, 0xFE, 0x00, 0xD8]), kind: .text) == nil)
        let big = Data(repeating: 0x61, count: TeamDocumentContent.maxInlineTextBytes + 1)
        #expect(TeamDocumentContent.inlineText(big, kind: .text) == nil)
    }
}

@Suite("Team documents Cloud API")
struct TeamDocumentRepositoryTests {

    private func client(_ handler: @escaping @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)) -> CloudAPIClient {
        CloudAPIClient(
            configuration: CloudAPIConfiguration(baseURL: URL(string: "https://fc.example.com")!),
            accessToken: { "access-token" },
            send: { request in try handler(request) }
        )
    }

    private static func response(_ json: String, status: Int = 200) -> (Data, HTTPURLResponse) {
        let http = HTTPURLResponse(url: URL(string: "https://fc.example.com")!,
                                   statusCode: status, httpVersion: nil, headerFields: nil)!
        return (Data(json.utf8), http)
    }

    @Test("list decodes items and asks for the requested root")
    func listDecodes() async throws {
        let seen = DocumentRequestBox<URLRequest?>(nil)
        let repo = CloudAPITeamDocumentRepository(client: client { request in
            seen.set(request)
            return Self.response("""
            {
              "root": "knowledge",
              "truncated": true,
              "items": [
                { "path": "knowledge/a.md", "size": 12, "version": 3,
                  "updatedAt": "2026-12-01T08:00:00.000Z", "updatedBy": "actor-1" },
                { "path": "knowledge/b/c.txt", "size": 0, "version": 1,
                  "updatedAt": null, "updatedBy": null }
              ]
            }
            """)
        })
        let listing = try await repo.listDocuments(teamID: "team-1", root: .knowledge)
        #expect(listing.root == .knowledge)
        #expect(listing.truncated)
        #expect(listing.items.count == 2)
        #expect(listing.items[0].size == 12)
        #expect(listing.items[0].version == 3)
        #expect(listing.items[0].updatedBy == "actor-1")
        #expect(listing.items[0].updatedAt != nil)
        #expect(listing.items[1].updatedAt == nil)
        let request = try #require(seen.get())
        #expect(request.url?.path == "/v1/teams/team-1/documents")
        #expect(request.url?.query == "root=knowledge")
    }

    @Test("download encodes the path and decodes the signed URL")
    func downloadDecodes() async throws {
        let seen = DocumentRequestBox<URLRequest?>(nil)
        let repo = CloudAPITeamDocumentRepository(client: client { request in
            seen.set(request)
            return Self.response("""
            { "path": "documents/财务/a&b.xlsx", "size": 2048, "version": 2,
              "updatedAt": "2026-12-01T08:00:00Z",
              "downloadUrl": "https://oss.example.com/x?sig=1", "ttlSec": 900 }
            """)
        })
        let download = try await repo.download(teamID: "team-1", path: "documents/财务/a&b.xlsx")
        #expect(download.downloadURL.absoluteString == "https://oss.example.com/x?sig=1")
        #expect(download.ttlSec == 900)
        #expect(download.size == 2048)
        let request = try #require(seen.get())
        #expect(request.url?.path == "/v1/teams/team-1/documents/download")
        let path = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "path" })?.value
        #expect(path == "documents/财务/a&b.xlsx")
    }

    @Test("404 becomes notFound")
    func downloadNotFound() async throws {
        let repo = CloudAPITeamDocumentRepository(client: client { _ in
            Self.response(#"{ "error": { "code": "not_found", "message": "nope" } }"#, status: 404)
        })
        await #expect(throws: TeamDocumentRepositoryError.notFound) {
            _ = try await repo.download(teamID: "team-1", path: "documents/secret/x.pdf")
        }
    }
}

private final class DocumentRequestBox<Value>: @unchecked Sendable {
    private var value: Value
    private let lock = NSLock()
    init(_ value: Value) { self.value = value }
    func set(_ newValue: Value) { lock.lock(); value = newValue; lock.unlock() }
    func get() -> Value { lock.lock(); defer { lock.unlock() }; return value }
}
