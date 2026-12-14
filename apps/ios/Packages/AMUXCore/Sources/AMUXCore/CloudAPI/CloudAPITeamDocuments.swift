import Foundation

/// Read-only browse of a team's synced document library and knowledge vault,
/// for a client with no sync engine of its own.
///
/// The server applies the caller's folder ACL: a restricted folder is absent
/// from the listing, and a download of a path the caller may not see answers
/// 404 exactly like a missing file.
public protocol TeamDocumentRepository: Sendable {
    func listDocuments(teamID: String, root: TeamDocumentRoot) async throws -> TeamDocumentListing
    /// Throws `TeamDocumentRepositoryError.notFound` for a missing or
    /// not-visible path.
    func download(teamID: String, path: String) async throws -> TeamDocumentDownload
}

public enum TeamDocumentRepositoryError: LocalizedError, Equatable, Sendable {
    case notFound
    case invalidDownloadURL

    public var errorDescription: String? {
        switch self {
        case .notFound: "文件不存在或你没有权限查看。"
        case .invalidDownloadURL: "服务器返回的下载地址无效。"
        }
    }
}

public actor CloudAPITeamDocumentRepository: TeamDocumentRepository {
    private let client: CloudAPIClient

    public init(client: CloudAPIClient) {
        self.client = client
    }

    public func listDocuments(teamID: String, root: TeamDocumentRoot) async throws -> TeamDocumentListing {
        let wire: CloudTeamDocumentList = try await client.get(
            "/v1/teams/\(Self.enc(teamID))/documents?root=\(root.rawValue)"
        )
        return TeamDocumentListing(
            // An unknown root echo reads as the one that was asked for.
            root: TeamDocumentRoot(rawValue: wire.root ?? "") ?? root,
            truncated: wire.truncated ?? false,
            items: wire.items.map(\.record)
        )
    }

    public func download(teamID: String, path: String) async throws -> TeamDocumentDownload {
        let wire: CloudTeamDocumentDownload
        do {
            wire = try await client.get(
                "/v1/teams/\(Self.enc(teamID))/documents/download?path=\(Self.encQuery(path))"
            )
        } catch let error as CloudAPIError {
            if case .requestFailed(let status, _, _) = error, status == 404 {
                throw TeamDocumentRepositoryError.notFound
            }
            throw error
        }
        guard let url = URL(string: wire.downloadUrl) else {
            throw TeamDocumentRepositoryError.invalidDownloadURL
        }
        return TeamDocumentDownload(
            path: wire.path,
            size: wire.size,
            version: wire.version,
            updatedAt: parseCloudDate(wire.updatedAt),
            downloadURL: url,
            ttlSec: wire.ttlSec ?? 900
        )
    }

    private static func enc(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? value
    }

    /// A query value: unlike `enc`, also escapes `&`, `=`, `+` and `#`.
    static func encQuery(_ value: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

// MARK: - Wire shapes

private struct CloudTeamDocumentList: Decodable, Sendable {
    let root: String?
    let truncated: Bool?
    let items: [CloudTeamDocument]
}

private struct CloudTeamDocument: Decodable, Sendable {
    let path: String
    let size: Int64
    let version: Int
    let updatedAt: String?
    let updatedBy: String?

    var record: TeamDocumentFile {
        TeamDocumentFile(
            path: path,
            size: size,
            version: version,
            updatedAt: parseCloudDate(updatedAt),
            updatedBy: updatedBy
        )
    }
}

private struct CloudTeamDocumentDownload: Decodable, Sendable {
    let path: String
    let size: Int64
    let version: Int
    let updatedAt: String?
    let downloadUrl: String
    let ttlSec: Int?
}
