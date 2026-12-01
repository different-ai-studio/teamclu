import Foundation
import Testing
@testable import AMUXCore

@Suite("Cloud API configuration")
struct CloudAPIConfigurationTests {
    @Test
    func defaultsToBundledCloudURL() {
        // No stored override. The bundled services.default.json ships a
        // cloudApiUrl, so a usable configuration is resolved from it.
        let defaults = UserDefaults(suiteName: "CloudAPIConfigurationTests.defaults")!
        defaults.removePersistentDomain(forName: "CloudAPIConfigurationTests.defaults")

        let config = CloudAPIConfigurationStore.configuration(in: defaults)
        #expect(config != nil)
        #expect(config?.baseURL.absoluteString == "https://api.teamclu.cn")
    }

    @Test
    func buildsCloudAPIConfigurationWhenStored() throws {
        let suite = "CloudAPIConfigurationTests.cloud"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defaults.set("https://fc.example.com", forKey: CloudAPIConfigurationStore.cloudAPIURLKey)

        let config = try #require(CloudAPIConfigurationStore.configuration(in: defaults))
        #expect(config.baseURL.absoluteString == "https://fc.example.com")
    }

    @Test
    func adoptServerSwitchesToJoinLinkServerAndBackToBundled() throws {
        let suite = "CloudAPIConfigurationTests.adopt"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)

        // Already on the bundled server: nothing to change.
        #expect(!CloudAPIConfigurationStore.adoptServer(URL(string: "https://api.teamclu.cn")!, in: defaults))
        #expect(!CloudAPIConfigurationStore.hasCloudAPIURLOverride(in: defaults))

        // A link from another deployment pins that server.
        #expect(CloudAPIConfigurationStore.adoptServer(URL(string: "https://fc.example.com/")!, in: defaults))
        #expect(CloudAPIConfigurationStore.configuration(in: defaults)?.baseURL.absoluteString == "https://fc.example.com")

        // Pointing back at the bundled server clears the override.
        #expect(CloudAPIConfigurationStore.adoptServer(URL(string: "https://api.teamclu.cn")!, in: defaults))
        #expect(!CloudAPIConfigurationStore.hasCloudAPIURLOverride(in: defaults))
    }
}
