import Foundation

/// Reads the team-shared resources an actor detail screen reports: which skills
/// and MCP servers an actor has installed, and the team's environment keys.
///
/// Read-only on purpose. Installing is a desktop concern (it writes a local
/// lockfile alongside the server row), and MCP refuses installs on anyone
/// else's behalf outright, so a phone that could install for the agent it is
/// looking at would be lying about what it did.
public protocol TeamResourceRepository: Sendable {
    /// `actorID` selects whose install state decorates each row. Nil means the
    /// caller.
    func listSkills(teamID: String, actorID: String?) async throws -> [TeamSkillRecord]
    func listMcpServers(teamID: String, actorID: String?) async throws -> [TeamMcpServerRecord]
    /// Team-wide: there is no actor dimension on env secrets.
    func listEnvSecrets(teamID: String) async throws -> [TeamEnvSecretRecord]
    /// One skill's page, with its version history. `actorID` as for
    /// `listSkills`.
    func skillDetail(teamID: String, slug: String, actorID: String?) async throws -> TeamSkillDetail
    /// A short-lived signed URL for one version's package zip.
    func skillPackageDownload(teamID: String, slug: String, version: Int) async throws -> TeamSkillPackageDownload
}

/// `GET …/skills/{slug}/versions/{version}/download`. The URL carries its own
/// credentials and expires in minutes; fetch it without the bearer token.
public struct TeamSkillPackageDownload: Equatable, Sendable {
    public let url: URL
    public let contentHash: String
    public let size: Int

    public init(url: URL, contentHash: String, size: Int) {
        self.url = url
        self.contentHash = contentHash
        self.size = size
    }
}

public enum TeamSkillPackageError: LocalizedError, Equatable {
    case tooLarge
    case hashMismatch
    case httpStatus(Int)

    public var errorDescription: String? {
        switch self {
        case .tooLarge: "技能包太大，手机上不预览。"
        case .hashMismatch: "下载的技能包校验失败。"
        case .httpStatus(let code): "下载技能包失败（HTTP \(code)）。"
        }
    }
}

public extension TeamResourceRepository {
    /// The most of a package this client downloads just to show SKILL.md.
    static var maxPreviewPackageBytes: Int { 20 * 1024 * 1024 }

    /// SKILL.md of one published version: sign, download without the bearer,
    /// check the hash, read the one entry. Nil when the package has none.
    /// `fetch` is the plain GET, swappable in tests.
    func skillMarkdown(
        teamID: String,
        slug: String,
        version: Int,
        fetch: @Sendable (URL) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(from: $0) }
    ) async throws -> String? {
        let download = try await skillPackageDownload(teamID: teamID, slug: slug, version: version)
        if download.size > Self.maxPreviewPackageBytes { throw TeamSkillPackageError.tooLarge }
        let (data, response) = try await fetch(download.url)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw TeamSkillPackageError.httpStatus(http.statusCode)
        }
        if !download.contentHash.isEmpty,
           SkillPackageReader.sha256Hex(data) != download.contentHash.lowercased() {
            throw TeamSkillPackageError.hashMismatch
        }
        return try SkillPackageReader.skillMarkdown(fromZip: data)
    }

    /// The three numbers together, fetched concurrently.
    ///
    /// A failing leg yields 0 for that number rather than failing the whole
    /// screen: these are decorations on a detail page that is useful without
    /// them, and one unreachable endpoint should not blank the other two.
    func counts(teamID: String, actorID: String?) async -> TeamResourceCounts {
        async let skills = try? listSkills(teamID: teamID, actorID: actorID)
        async let mcp = try? listMcpServers(teamID: teamID, actorID: actorID)
        async let env = try? listEnvSecrets(teamID: teamID)
        return TeamResourceCounts(
            skills: (await skills)?.filter(\.installed).count ?? 0,
            mcp: (await mcp)?.filter(\.installed).count ?? 0,
            env: (await env)?.count ?? 0
        )
    }
}

public actor CloudAPITeamResourceRepository: TeamResourceRepository {
    private let client: CloudAPIClient

    public init(client: CloudAPIClient) {
        self.client = client
    }

    public func listSkills(teamID: String, actorID: String?) async throws -> [TeamSkillRecord] {
        let page: CloudPage<CloudTeamSkill> = try await client.get(
            "/v1/teams/\(Self.enc(teamID))/skills\(Self.actorQuery(actorID))"
        )
        return page.items
            .map(\.record)
            .sorted { $0.slug.localizedCaseInsensitiveCompare($1.slug) == .orderedAscending }
    }

    public func listMcpServers(teamID: String, actorID: String?) async throws -> [TeamMcpServerRecord] {
        let page: CloudPage<CloudTeamMcpServer> = try await client.get(
            "/v1/teams/\(Self.enc(teamID))/mcp-servers\(Self.actorQuery(actorID))"
        )
        return page.items
            .map(\.record)
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    public func listEnvSecrets(teamID: String) async throws -> [TeamEnvSecretRecord] {
        let page: CloudPage<CloudTeamEnvSecret> = try await client.get(
            "/v1/teams/\(Self.enc(teamID))/env-secrets"
        )
        return page.items
            .map(\.record)
            .sorted { $0.keyId.localizedCaseInsensitiveCompare($1.keyId) == .orderedAscending }
    }

    public func skillDetail(teamID: String, slug: String, actorID: String?) async throws -> TeamSkillDetail {
        let skill: CloudTeamSkillDetail = try await client.get(
            "/v1/teams/\(Self.enc(teamID))/skills/\(Self.encSegment(slug))\(Self.actorQuery(actorID))"
        )
        return skill.detail
    }

    public func skillPackageDownload(teamID: String, slug: String, version: Int) async throws -> TeamSkillPackageDownload {
        let body: CloudTeamSkillDownload = try await client.get(
            "/v1/teams/\(Self.enc(teamID))/skills/\(Self.encSegment(slug))/versions/\(version)/download"
        )
        guard let url = URL(string: body.url) else { throw URLError(.badURL) }
        return TeamSkillPackageDownload(url: url, contentHash: body.contentHash ?? "", size: body.size ?? 0)
    }

    private static func actorQuery(_ actorID: String?) -> String {
        guard let actorID, !actorID.isEmpty else { return "" }
        return "?actorId=\(encQuery(actorID))"
    }

    private static func enc(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? value
    }

    /// A slug is one path segment and may be Chinese; `/` must not survive.
    private static func encSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    private static func encQuery(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? value
    }
}

// MARK: - Wire shapes

private struct CloudPage<Item: Decodable & Sendable>: Decodable, Sendable {
    let items: [Item]
}

private struct CloudTeamSkill: Decodable, Sendable {
    let id: String
    let slug: String
    let summary: String?
    let category: String?
    let whenToUse: String?
    let status: String?
    let latestVersion: Int?
    let installed: Bool?
    let installedVersion: Int?
    let installScope: String?
    let hasUpdate: Bool?

    var record: TeamSkillRecord {
        TeamSkillRecord(
            id: id,
            slug: slug,
            summary: summary ?? "",
            category: category ?? "general",
            whenToUse: whenToUse ?? "",
            status: status ?? "published",
            latestVersion: latestVersion ?? 1,
            installed: installed ?? false,
            installedVersion: installedVersion,
            installScope: installScope,
            hasUpdate: hasUpdate ?? false
        )
    }
}

private struct CloudTeamSkillDetail: Decodable, Sendable {
    let displayName: String?
    let whenNotToUse: String?
    let requires: [String]?
    let ownerActorId: String?
    let supersededBy: String?
    let updatedAt: String?
    let versions: [CloudTeamSkillVersion]?

    var detail: TeamSkillDetail {
        let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return TeamSkillDetail(
            displayName: (name?.isEmpty ?? true) ? nil : name,
            whenNotToUse: whenNotToUse ?? "",
            requires: requires ?? [],
            ownerActorID: ownerActorId,
            supersededBy: supersededBy,
            updatedAt: parseCloudDate(updatedAt),
            versions: (versions ?? []).map(\.record).sorted { $0.version > $1.version }
        )
    }
}

private struct CloudTeamSkillDownload: Decodable, Sendable {
    let url: String
    let contentHash: String?
    let size: Int?
}

private struct CloudTeamSkillVersion: Decodable, Sendable {
    let version: Int
    let changelog: String?
    let size: Int?
    let createdBy: String?
    let createdAt: String?

    var record: TeamSkillVersionRecord {
        TeamSkillVersionRecord(version: version, changelog: changelog ?? "", size: size ?? 0,
                               createdBy: createdBy, createdAt: parseCloudDate(createdAt))
    }
}

private struct CloudTeamMcpServer: Decodable, Sendable {
    let id: String
    let name: String
    let transport: String?
    let description: String?
    let command: String?
    let url: String?
    let installed: Bool?

    var record: TeamMcpServerRecord {
        TeamMcpServerRecord(
            id: id,
            name: name,
            transport: transport ?? "local",
            description: description,
            command: command,
            url: url,
            installed: installed ?? false
        )
    }
}

private struct CloudTeamEnvSecret: Decodable, Sendable {
    let keyId: String
    let updatedAt: String?

    // `envelope` is deliberately not decoded: it is AES-GCM ciphertext this
    // client has no key for, so pulling it in would only invite someone to try
    // to display it.
    var record: TeamEnvSecretRecord {
        TeamEnvSecretRecord(keyId: keyId, updatedAt: parseCloudDate(updatedAt))
    }
}
