import Foundation

public enum InviteKind: String, Codable, Sendable { case member, agent }
public enum TeamRole:   String, Codable, Sendable { case member, admin }

public struct InviteCreateInput: Equatable, Sendable {
    public let kind: InviteKind
    public let displayName: String
    public let teamRole: TeamRole?
    public let agentKind: String?
    public let ttlSeconds: Int
    /// When non-nil, the claim rotates credentials on this existing agent
    /// instead of creating a new one. Member invites cannot name a target.
    public let targetActorID: String?

    public init(
        kind: InviteKind,
        displayName: String,
        teamRole: TeamRole? = nil,
        agentKind: String? = nil,
        ttlSeconds: Int = 604_800,
        targetActorID: String? = nil
    ) {
        self.kind = kind; self.displayName = displayName
        self.teamRole = teamRole; self.agentKind = agentKind
        self.ttlSeconds = ttlSeconds
        self.targetActorID = targetActorID
    }
}

public struct InviteCreated: Equatable, Sendable {
    public let token: String
    public let expiresAt: Date
    public let deeplink: String

    /// - Parameter cloudAPIURL: the endpoint this invite was minted against.
    ///   It rides along in the link so the invitee's onboarding reaches the
    ///   right backend without being told to type an address — the same
    ///   `cloud_api_url` parameter the daemon already reads off an agent invite
    ///   (`apps/daemon/src/onboarding/invite_url.rs`). Optional so callers with
    ///   no endpoint resolved emit the bare link rather than a lie.
    public init(token: String, expiresAt: Date, deeplink: String, cloudAPIURL: URL? = nil) {
        self.token = token
        self.expiresAt = expiresAt
        self.deeplink = Self.appDeeplink(from: deeplink, cloudAPIURL: cloudAPIURL)
    }

    private static func appDeeplink(from deeplink: String, cloudAPIURL: URL?) -> String {
        // The backend mints `amux://`, a scheme no build registers with the OS.
        var link = deeplink.hasPrefix("amux://")
            ? "teamclu://" + deeplink.dropFirst("amux://".count)
            : deeplink
        guard let cloudAPIURL, !link.isEmpty, !link.contains("cloud_api_url=") else { return link }
        let base = cloudAPIURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let encoded = base.addingPercentEncoding(withAllowedCharacters: .alphanumerics)
        else { return link }
        link += link.contains("?") ? "&" : "?"
        return link + "cloud_api_url=" + encoded
    }
}

public struct ClaimResult: Equatable, Sendable {
    public let actorID: String
    public let teamID: String
    public let actorType: String
    public let displayName: String
    public let refreshToken: String?   // non-nil only for kind='agent'

    public init(actorID: String, teamID: String, actorType: String,
                displayName: String, refreshToken: String?) {
        self.actorID = actorID; self.teamID = teamID
        self.actorType = actorType; self.displayName = displayName
        self.refreshToken = refreshToken
    }
}

public struct AgentDefaults: Equatable, Sendable {
    public let agentID: String
    public let defaultWorkspaceID: String?
    public let agentKind: String?
    public let defaultAgentType: String?
    public init(agentID: String, defaultWorkspaceID: String?, agentKind: String?,
                defaultAgentType: String? = nil) {
        self.agentID = agentID
        self.defaultWorkspaceID = defaultWorkspaceID
        self.agentKind = agentKind
        self.defaultAgentType = defaultAgentType
    }
}

public enum ActorRepositoryError: LocalizedError {
    case missingDisplayName
    case missingAgentKind
    case missingTeamRole
    case unsupportedAvatarContentType(String)
    case emptyResponse(String)

    public var errorDescription: String? {
        switch self {
        case .missingDisplayName: return "Display name is required."
        case .missingAgentKind:   return "Agent kind is required."
        case .missingTeamRole:    return "Team role is required."
        case .unsupportedAvatarContentType(let contentType):
            return "Unsupported avatar content type: \(contentType)."
        case .emptyResponse(let fn): return "\(fn) returned no rows."
        }
    }
}

/// Result of graduating the account out of the shared default org (org name +
/// contact -> own org, team reparented + renamed). See
/// docs/specs/2026-06-17-teamclu-phone-login-and-tenancy.md §8.
public struct OrgUpgradeResult: Sendable {
    public let orgID: String
    public let teamID: String
    public let teamName: String
    public init(orgID: String, teamID: String, teamName: String) {
        self.orgID = orgID; self.teamID = teamID; self.teamName = teamName
    }
}

public enum TeamJoinLinkTtl: String, Codable, Sendable {
    case sevenDays = "7d"
    case thirtyDays = "30d"
    case never
}

public struct TeamJoinLink: Equatable, Sendable {
    public let token: String
    public let url: String
    public let expiresAt: Date?
    public let maxUses: Int?
    public let useCount: Int
    public let status: String
    public let createdAt: Date

    public init(token: String, url: String, expiresAt: Date?, maxUses: Int?,
                useCount: Int, status: String, createdAt: Date) {
        self.token = token
        self.url = url
        self.expiresAt = expiresAt
        self.maxUses = maxUses
        self.useCount = useCount
        self.status = status
        self.createdAt = createdAt
    }
}

public struct TeamJoinLinkInput: Equatable, Sendable {
    public let ttl: TeamJoinLinkTtl
    public let maxUses: Int?
    public let rotate: Bool

    public init(ttl: TeamJoinLinkTtl, maxUses: Int?, rotate: Bool) {
        self.ttl = ttl
        self.maxUses = maxUses
        self.rotate = rotate
    }
}

public struct JoinByLinkResult: Equatable, Sendable {
    public let teamID: String
    public init(teamID: String) { self.teamID = teamID }
}

public protocol ActorRepository: Sendable {
    func listActors(teamID: String) async throws -> [ActorRecord]
    func createInvite(teamID: String, input: InviteCreateInput) async throws -> InviteCreated
    func getJoinLink(teamID: String) async throws -> TeamJoinLink?
    func putJoinLink(teamID: String, input: TeamJoinLinkInput) async throws -> TeamJoinLink
    func revokeJoinLink(teamID: String) async throws
    func joinByLink(token: String, cloudAPIURL: URL?) async throws -> JoinByLinkResult
    /// Graduate the account into its own org (create org + reparent/rename team).
    func upgradeAccount(teamID: String, orgName: String, contact: String?) async throws -> OrgUpgradeResult
    func claimInvite(token: String) async throws -> ClaimResult
    func heartbeat() async throws
    func removeActor(actorID: String) async throws
    func uploadAvatar(actorID: String, imageData: Data, contentType: String) async throws -> String
    func updateCurrentActorProfile(actorID: String, displayName: String, avatarURL: String?) async throws -> ActorRecord
    /// Set (`avatarURL`) or clear (nil) an agent's avatar
    /// (`PATCH /v1/agents/{id}` with only `avatarUrl`). 403 unless the caller
    /// owns the agent or is an owner/admin of its team.
    func updateOwnedAgentAvatar(agentID: String, avatarURL: String?) async throws
    func updateAgentDefaults(actorID: String, defaultWorkspaceID: String?, agentKind: String?,
                             defaultAgentType: String?) async throws -> AgentDefaults
    /// The calling member's default agent id for a team (nil if unset).
    func getMemberDefaultAgent(teamID: String) async throws -> String?
    /// Set (agentID) or clear (nil) the calling member's default agent. Returns the new value.
    func setMemberDefaultAgent(teamID: String, agentID: String?) async throws -> String?
    /// The team-level default agent id (nil if unset). Any member may read.
    func getTeamDefaultAgent(teamID: String) async throws -> String?
    /// Set (agentID) or clear (nil) the team default agent. Owner/admin only (server-enforced). Returns the new value.
    func setTeamDefaultAgent(teamID: String, agentID: String?) async throws -> String?
    /// The calling member's effective default (member default, else team default, else nil).
    func getEffectiveDefaultAgent(teamID: String) async throws -> String?
    /// Client builds the actor has reported (`GET /v1/actors/{id}` → `clientVersions`).
    /// Empty when the server sends none.
    func listClientVersions(actorID: String) async throws -> [ActorClientVersion]
    /// Mint a single-use management grant for `agentID` in `teamID`
    /// (`POST /v1/agents/{id}/management-grants`). 403 unless the caller may
    /// manage the agent for these scopes (`daemon:update` is owner-only).
    func createManagementGrant(agentID: String, teamID: String, scopes: [String]) async throws -> AgentManagementGrant
}
