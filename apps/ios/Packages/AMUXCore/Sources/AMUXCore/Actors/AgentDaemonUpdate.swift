import Foundation
import Observation

/// One client build an actor has reported (`GET /v1/actors/{id}` →
/// `clientVersions`). For an agent, the `daemon` entries are its amuxd
/// install(s) — one per device it runs on.
public struct ActorClientVersion: Equatable, Hashable, Sendable {
    public let clientType: String
    public let version: String
    public let deviceID: String
    public let build: String?
    public let lastReportedAt: Date?

    public init(clientType: String, version: String, deviceID: String,
                build: String? = nil, lastReportedAt: Date? = nil) {
        self.clientType = clientType
        self.version = version
        self.deviceID = deviceID
        self.build = build
        self.lastReportedAt = lastReportedAt
    }

    public static let daemonClientType = "daemon"

    /// The daemon entries, most recently reported first.
    public static func daemons(_ versions: [ActorClientVersion]) -> [ActorClientVersion] {
        versions
            .filter { $0.clientType == daemonClientType }
            .sorted { ($0.lastReportedAt ?? .distantPast) > ($1.lastReportedAt ?? .distantPast) }
    }

    /// The highest version string among `versions` (semver-ish compare,
    /// numeric per dot segment, so `1.10.0` > `1.9.3`).
    public static func newest(_ versions: [ActorClientVersion]) -> ActorClientVersion? {
        versions.max { compareVersions($0.version, $1.version) == .orderedAscending }
    }

    static func compareVersions(_ lhs: String, _ rhs: String) -> ComparisonResult {
        lhs.trimmingPrefixV().compare(rhs.trimmingPrefixV(), options: .numeric)
    }
}

private extension String {
    func trimmingPrefixV() -> String {
        hasPrefix("v") || hasPrefix("V") ? String(dropFirst()) : self
    }
}

/// A short-lived, single-use management grant
/// (`POST /v1/agents/{id}/management-grants`). It may be spent on exactly one
/// RPC — the one whose `request_id` equals `nonce`.
public struct AgentManagementGrant: Equatable, Sendable {
    public let grant: String
    public let expiresAt: Date?
    public let nonce: String
    public let requesterActorID: String
    public let targetAgentID: String
    public let scopes: [String]

    public init(grant: String, expiresAt: Date?, nonce: String,
                requesterActorID: String, targetAgentID: String, scopes: [String]) {
        self.grant = grant
        self.expiresAt = expiresAt
        self.nonce = nonce
        self.requesterActorID = requesterActorID
        self.targetAgentID = targetAgentID
        self.scopes = scopes
    }

    public static let daemonUpdateScope = "daemon:update"
}

public enum DaemonUpdateRPCError: LocalizedError, Equatable, Sendable {
    case notConfigured
    case timeout
    case missingResult
    case failed(String)

    public var errorDescription: String? {
        switch self {
        case .notConfigured:
            return String(localized: "Not connected to the message broker.")
        case .timeout:
            return String(localized: "The agent did not answer in time.")
        case .missingResult:
            return String(localized: "The agent returned no update result.")
        case let .failed(message):
            return message
        }
    }
}

/// What the daemon said about its update state (`DaemonUpdateResult.status`).
public enum DaemonUpdateStatus: Equatable, Sendable {
    case upToDate(current: String)
    case updateAvailable(current: String, latest: String)
    /// `started` or `in_progress`: the daemon restarts once it is idle.
    case updating(current: String, latest: String)
    /// Bundled with the desktop app, a container, or a source build —
    /// it updates with whatever installed it.
    case unsupported(current: String, detail: String)
    case unknown(raw: String, current: String)

    public init(_ result: Teamclu_DaemonUpdateResult) {
        let current = result.currentVersion
        let latest = result.latestVersion
        switch result.status {
        case "up_to_date": self = .upToDate(current: current)
        case "update_available": self = .updateAvailable(current: current, latest: latest)
        case "started", "in_progress": self = .updating(current: current, latest: latest)
        case "unsupported": self = .unsupported(current: current, detail: result.detail)
        default: self = .unknown(raw: result.status, current: current)
        }
    }
}

/// Owner-only "check for / install a daemon update" state machine behind the
/// agent detail screen. Each step mints its own grant: a grant is single-use
/// and bound to one RPC request id, so the check and the install cannot share.
@Observable
@MainActor
public final class AgentDaemonUpdateModel {
    public typealias GrantMinter = @Sendable (_ agentID: String) async throws -> AgentManagementGrant
    public typealias UpdateSender = @MainActor (_ agentID: String, _ grant: AgentManagementGrant,
                                                _ install: Bool) async throws -> Teamclu_DaemonUpdateResult

    public private(set) var status: DaemonUpdateStatus?
    public private(set) var isWorking = false
    public private(set) var errorMessage: String?

    public let agentID: String
    private let mintGrant: GrantMinter
    private let sendUpdate: UpdateSender

    public init(agentID: String, mintGrant: @escaping GrantMinter, sendUpdate: @escaping UpdateSender) {
        self.agentID = agentID
        self.mintGrant = mintGrant
        self.sendUpdate = sendUpdate
    }

    /// Asks the daemon whether a newer release exists (`install: false`).
    public func check() async {
        await run(install: false)
    }

    /// Asks the daemon to install the newer release (`install: true`).
    public func install() async {
        await run(install: true)
    }

    private func run(install: Bool) async {
        guard !isWorking else { return }
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            let grant = try await mintGrant(agentID)
            let result = try await sendUpdate(agentID, grant, install)
            status = DaemonUpdateStatus(result)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
