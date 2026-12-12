import Foundation

/// How a session's agents handle tool permission requests. Mirrors the
/// desktop composer's dropdown and the daemon's `PermissionPolicy`:
/// `ask` waits for a person to approve each request; `fullAccess` lets the
/// daemon approve them itself, so the session keeps running while nobody is
/// looking (and while this phone is in the background).
public enum SessionPermissionMode: String, CaseIterable, Identifiable, Sendable {
    case ask
    case fullAccess

    public var id: String { rawValue }

    /// Wire value for `SessionPermissionModeRequest` / `RuntimeStartRequest`
    /// (`PermissionPolicy::from_wire` on the daemon).
    public var wireValue: String {
        switch self {
        case .ask: return "default"
        case .fullAccess: return "full_access"
        }
    }

    /// Parses a daemon wire value (and its aliases). Nil for empty or unknown.
    public init?(wire: String) {
        switch wire.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "default", "ask": self = .ask
        case "full_access", "fullaccess", "full": self = .fullAccess
        default: return nil
        }
    }
}
