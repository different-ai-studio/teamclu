import XCTest
@testable import AMUXCore

@MainActor
final class PushServiceTests: XCTestCase {
    final class MockUploader: PushTokenUploader, @unchecked Sendable {
        var calls: [PushTokenRegistration] = []
        var revoked: [String] = []
        func upload(_ registration: PushTokenRegistration) async throws {
            calls.append(registration)
        }
        func revoke(deviceID: String, provider: String) async throws {
            revoked.append(deviceID)
        }
    }

    func testUploadCallsUploaderOnce() async throws {
        let uploader = MockUploader()
        let svc = PushService(uploader: uploader,
                              userIDProvider: { "USER" },
                              deviceIDProvider: { "DEVICE" },
                              appVersionProvider: { "1.0.0" },
                              topicProvider: { "com.teamclu.mobile" },
                              environmentProvider: { .sandbox })
        try await svc.uploadToken("HEXTOKEN")
        XCTAssertEqual(uploader.calls, [PushTokenRegistration(
            deviceID: "DEVICE", platform: "ios", provider: "apns", token: "HEXTOKEN",
            appVersion: "1.0.0", topic: "com.teamclu.mobile", environment: .sandbox
        )])
    }

    func testNothingIsSentWithoutASession() async throws {
        let uploader = MockUploader()
        let svc = PushService(uploader: uploader,
                              userIDProvider: { nil },
                              deviceIDProvider: { "DEVICE" },
                              appVersionProvider: { nil })
        try await svc.uploadToken("HEXTOKEN")
        try await svc.revokeToken()
        XCTAssertTrue(uploader.calls.isEmpty)
        XCTAssertTrue(uploader.revoked.isEmpty)
    }

    func testRevokeNamesThisDevice() async throws {
        let uploader = MockUploader()
        let svc = PushService(uploader: uploader,
                              userIDProvider: { "USER" },
                              deviceIDProvider: { "DEVICE" },
                              appVersionProvider: { nil })
        try await svc.revokeToken()
        XCTAssertEqual(uploader.revoked, ["DEVICE"])
    }

    // MARK: - APNs environment

    private func profile(apsEnvironment: String?) -> Data {
        var entitlements = ""
        if let apsEnvironment {
            entitlements = "<key>aps-environment</key><string>\(apsEnvironment)</string>"
        }
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict><key>Name</key><string>p</string>
        <key>Entitlements</key><dict>\(entitlements)</dict></dict></plist>
        """
        // CMS framing bytes on either side, as in a real profile.
        return Data([0x30, 0x82, 0x1F, 0x00]) + Data(plist.utf8) + Data([0xA0, 0x82, 0x00])
    }

    func testDevelopmentProfileMeansSandbox() {
        XCTAssertEqual(APNsEnvironment.fromProvisioningProfile(profile(apsEnvironment: "development")), .sandbox)
    }

    func testProductionProfileMeansProduction() {
        XCTAssertEqual(APNsEnvironment.fromProvisioningProfile(profile(apsEnvironment: "production")), .production)
    }

    func testUnreadableProfileIsNil() {
        XCTAssertNil(APNsEnvironment.fromProvisioningProfile(profile(apsEnvironment: nil)))
        XCTAssertNil(APNsEnvironment.fromProvisioningProfile(Data([0x01, 0x02])))
    }
}
