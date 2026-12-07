import Foundation

/// The APNs host a device token belongs to.
///
/// A token minted by a development-signed build (Xcode run, debug install)
/// is only valid on the sandbox host; TestFlight and App Store builds get
/// production tokens. The entitlements file in the repo says `production`,
/// but Xcode re-signs development builds with `development`, so the source
/// of truth is the provisioning profile embedded in the app — App Store and
/// TestFlight builds carry none.
public enum APNsEnvironment: String, Sendable, Codable {
    case sandbox
    case production

    public static func current(bundle: Bundle = .main) -> APNsEnvironment {
        #if targetEnvironment(simulator)
        return .sandbox
        #else
        guard let url = bundle.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url)
        else { return .production }
        return fromProvisioningProfile(data) ?? .production
        #endif
    }

    /// Reads `Entitlements.aps-environment` from an `embedded.mobileprovision`.
    /// The file is a CMS envelope around an XML plist; the plist is cut out by
    /// its markers rather than verifying the signature — this only picks a
    /// host, it is not a security decision. Nil when unreadable or unset.
    static func fromProvisioningProfile(_ data: Data) -> APNsEnvironment? {
        guard let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex)
        else { return nil }
        let plistData = data.subdata(in: start.lowerBound..<end.upperBound)
        guard let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any],
              let value = entitlements["aps-environment"] as? String
        else { return nil }
        return value == "development" ? .sandbox : .production
    }
}
