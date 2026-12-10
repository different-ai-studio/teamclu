import Foundation

/// Reads a field of a message push's payload.
///
/// FC put the message fields (`session_id`, `team_id`, `message_id`,
/// `preview`, `sender_actor_id`, `sender_kind`, `sender_avatar_url`, `kind`)
/// under a `data` object, while this app read them from the top level, so
/// every one of them came back nil. Newer FC sends both; this reads the top
/// level first and falls back to `data`, which covers either server.
///
/// Also compiled into the notification service extension, so it depends on
/// nothing but Foundation.
public enum PushPayload {
    public static let sessionID = "session_id"
    public static let teamID = "team_id"
    public static let messageID = "message_id"
    public static let preview = "preview"
    public static let senderActorID = "sender_actor_id"
    public static let senderKind = "sender_kind"
    public static let senderAvatarURL = "sender_avatar_url"

    /// The non-empty string under `key`, top level first, then `data`.
    public static func string(_ key: String, in userInfo: [AnyHashable: Any]) -> String? {
        if let value = nonEmpty(userInfo[key]) { return value }
        guard let data = userInfo["data"] as? [AnyHashable: Any] else { return nil }
        return nonEmpty(data[key])
    }

    private static func nonEmpty(_ value: Any?) -> String? {
        guard let string = value as? String, !string.isEmpty else { return nil }
        return string
    }
}
