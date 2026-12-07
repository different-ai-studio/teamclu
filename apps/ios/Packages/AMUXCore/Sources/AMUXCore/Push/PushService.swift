import Foundation

/// One APNs token as the server stores it.
public struct PushTokenRegistration: Equatable, Sendable {
    public let deviceID: String
    public let platform: String
    public let provider: String
    public let token: String
    public let appVersion: String?
    /// The APNs topic — this app's bundle id. FC sends to it instead of its
    /// own configured topic, so a second build (other bundle id) still works.
    public let topic: String?
    /// Which APNs host issued the token. A sandbox token sent to the
    /// production host is refused as `BadDeviceToken`, and vice versa.
    public let environment: APNsEnvironment?

    public init(deviceID: String, platform: String, provider: String, token: String,
                appVersion: String?, topic: String?, environment: APNsEnvironment?) {
        self.deviceID = deviceID
        self.platform = platform
        self.provider = provider
        self.token = token
        self.appVersion = appVersion
        self.topic = topic
        self.environment = environment
    }
}

public protocol PushTokenUploader: Sendable {
    func upload(_ registration: PushTokenRegistration) async throws
    /// Forgets this device's token for the signed-in user. Called on sign-out
    /// while the bearer is still valid, so the next account on this phone
    /// does not receive the previous one's pushes.
    func revoke(deviceID: String, provider: String) async throws
}

public actor PushService {
    private let uploader: PushTokenUploader
    private let userIDProvider: @Sendable () -> String?
    private let deviceIDProvider: @Sendable () -> String?
    private let appVersionProvider: @Sendable () -> String?
    private let topicProvider: @Sendable () -> String?
    private let environmentProvider: @Sendable () -> APNsEnvironment?

    public init(uploader: PushTokenUploader,
                userIDProvider: @escaping @Sendable () -> String?,
                deviceIDProvider: @escaping @Sendable () -> String?,
                appVersionProvider: @escaping @Sendable () -> String?,
                topicProvider: @escaping @Sendable () -> String? = { Bundle.main.bundleIdentifier },
                environmentProvider: @escaping @Sendable () -> APNsEnvironment? = { APNsEnvironment.current() }) {
        self.uploader = uploader
        self.userIDProvider = userIDProvider
        self.deviceIDProvider = deviceIDProvider
        self.appVersionProvider = appVersionProvider
        self.topicProvider = topicProvider
        self.environmentProvider = environmentProvider
    }

    public func uploadToken(_ hex: String) async throws {
        guard userIDProvider() != nil, let did = deviceIDProvider() else { return }
        try await uploader.upload(PushTokenRegistration(
            deviceID: did, platform: "ios", provider: "apns",
            token: hex, appVersion: appVersionProvider(),
            topic: topicProvider(), environment: environmentProvider()
        ))
    }

    /// Sign-out: drop this device's token server-side. No-op without a
    /// session — there is no bearer to authorise the call.
    public func revokeToken() async throws {
        guard userIDProvider() != nil, let did = deviceIDProvider() else { return }
        try await uploader.revoke(deviceID: did, provider: "apns")
    }
}
