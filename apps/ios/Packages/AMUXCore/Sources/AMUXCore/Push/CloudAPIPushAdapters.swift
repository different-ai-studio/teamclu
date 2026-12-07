import Foundation

// Cloud API implementations of the push protocols. Identity is derived
// server-side from the bearer token, so these adapters never carry a user id.

// MARK: - Token uploader

public actor CloudAPIPushTokenUploader: PushTokenUploader {
    private let client: CloudAPIClient

    public init(client: CloudAPIClient) {
        self.client = client
    }

    public func upload(_ registration: PushTokenRegistration) async throws {
        // No user id — the FC route resolves it from the bearer token. An
        // older FC ignores `topic` / `environment` and uses its own config.
        try await client.postVoid("/v1/devices/push-token", body: TokenRequest(
            deviceId: registration.deviceID, platform: registration.platform,
            provider: registration.provider, token: registration.token,
            appVersion: registration.appVersion, topic: registration.topic,
            environment: registration.environment?.rawValue
        ))
    }

    public func revoke(deviceID: String, provider: String) async throws {
        var query = URLComponents()
        query.queryItems = [
            URLQueryItem(name: "deviceId", value: deviceID),
            URLQueryItem(name: "provider", value: provider),
        ]
        try await client.deleteVoid("/v1/devices/push-token?\(query.percentEncodedQuery ?? "")")
    }

    private struct TokenRequest: Encodable, Sendable {
        let deviceId: String
        let platform: String
        let provider: String
        let token: String
        let appVersion: String?
        let topic: String?
        let environment: String?
    }
}

// MARK: - Preferences

public actor CloudAPIPushPreferences: PushPreferencesAPI {
    private let client: CloudAPIClient

    public init(client: CloudAPIClient) {
        self.client = client
    }

    public func load() async throws -> NotificationPrefs {
        // FC returns the raw snake_case row, or `null` when no prefs exist.
        let row: PrefsRow? = try await client.get("/v1/notifications/prefs")
        guard let r = row else { return NotificationPrefs() }
        return NotificationPrefs(
            enabled: r.enabled,
            dndStartMin: r.dnd_start_min,
            dndEndMin: r.dnd_end_min,
            dndTz: r.dnd_tz ?? TimeZone.current.identifier
        )
    }

    public func save(_ prefs: NotificationPrefs) async throws {
        try await client.putVoid("/v1/notifications/prefs", body: PrefsWrite(
            enabled: prefs.enabled,
            dnd_start_min: prefs.dndStartMin,
            dnd_end_min: prefs.dndEndMin,
            dnd_tz: prefs.dndTz
        ))
    }

    public func setSessionMuted(sessionID: String, muted: Bool) async throws {
        let encoded = sessionID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionID
        if muted {
            try await client.postVoid("/v1/sessions/\(encoded)/mute", body: MuteRequest(until: nil))
        } else {
            try await client.deleteVoid("/v1/sessions/\(encoded)/mute")
        }
    }

    public func isSessionMuted(sessionID: String) async throws -> Bool {
        // No targeted endpoint — fetch the muted list and test membership.
        let list: MutedList = try await client.get("/v1/sessions/muted")
        return list.items.contains(sessionID)
    }

    private struct PrefsRow: Decodable, Sendable {
        let enabled: Bool
        let dnd_start_min: Int?
        let dnd_end_min: Int?
        let dnd_tz: String?
    }

    private struct PrefsWrite: Encodable, Sendable {
        let enabled: Bool
        let dnd_start_min: Int?
        let dnd_end_min: Int?
        let dnd_tz: String
    }

    private struct MuteRequest: Encodable, Sendable {
        let until: String?
    }

    private struct MutedList: Decodable, Sendable {
        let items: [String]
    }
}

// MARK: - Presence

public actor CloudAPIPresenceWriter: PresenceWriter {
    private let client: CloudAPIClient

    public init(client: CloudAPIClient) {
        self.client = client
    }

    public func writeForeground(deviceID: String, until: Date) async throws {
        try await client.postVoid("/v1/presence/foreground", body: PresenceRequest(
            deviceId: deviceID,
            foregroundUntil: ISO8601DateFormatter().string(from: until)
        ))
    }

    private struct PresenceRequest: Encodable, Sendable {
        let deviceId: String
        let foregroundUntil: String
    }
}

// MARK: - Live Activity tokens

/// Where the app reports the ActivityKit push token of an agent-turn Live
/// Activity, so the server can end it after the app has been swiped away.
public protocol LiveActivityTokenReporter: Sendable {
    /// `agentActorID`: the agent whose turn the activity shows, so FC ends it
    /// only when that agent replies. Older FC ignores it.
    func register(sessionID: String, token: String, agentActorID: String?) async throws
    /// Forgets `token` — only while it is still the one stored, so a late
    /// call cannot remove the next activity's token.
    func unregister(sessionID: String, token: String) async throws
}

/// `PUT/DELETE /v1/sessions/:id/live-activity`. FC ends the activity with an
/// `apns-push-type: liveactivity` push when the turn's agent_reply is stored,
/// then forgets the token itself; `unregister` covers an activity this device
/// ended first.
public actor CloudAPILiveActivityTokenReporter: LiveActivityTokenReporter {
    private let client: CloudAPIClient
    private let deviceID: String

    public init(client: CloudAPIClient, deviceID: String) {
        self.client = client
        self.deviceID = deviceID
    }

    public func register(sessionID: String, token: String, agentActorID: String?) async throws {
        try await client.putVoid(
            "/v1/sessions/\(Self.encoded(sessionID))/live-activity",
            body: TokenRequest(deviceId: deviceID, token: token, agentActorId: agentActorID)
        )
    }

    public func unregister(sessionID: String, token: String) async throws {
        var query = URLComponents()
        query.queryItems = [
            URLQueryItem(name: "deviceId", value: deviceID),
            URLQueryItem(name: "token", value: token),
        ]
        try await client.deleteVoid(
            "/v1/sessions/\(Self.encoded(sessionID))/live-activity?\(query.percentEncodedQuery ?? "")"
        )
    }

    private static func encoded(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
    }

    private struct TokenRequest: Encodable, Sendable {
        let deviceId: String
        let token: String
        let agentActorId: String?
    }
}

/// Hex encoding APNs expects for a push token.
public func apnsTokenHex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
}
