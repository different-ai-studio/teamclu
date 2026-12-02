import Foundation

/// How an outgoing user message names the agents it addresses — the same
/// rules the desktop composer follows, so a message from iOS reads and
/// routes exactly like one from the desktop.
///
/// - Desktop source of truth: `packages/app/src/lib/actor/outgoing-mention-content.ts`
///   (body shape) and `packages/app/src/lib/actor/resolve-text-mentions.ts`
///   (inline `@Name` resolution).
/// - Routing is decided by `mention_actor_ids` alone: the daemon silent-queues
///   a message whose list is empty. An `@Name` typed without going through the
///   picker therefore has to be resolved to an actor id here, or the agent
///   never answers even though the text visibly names it.
public enum OutgoingMentionContent {
    public struct Candidate: Equatable, Sendable {
        public let actorID: String
        public let displayName: String

        public init(actorID: String, displayName: String) {
            self.actorID = actorID
            self.displayName = displayName
        }
    }

    /// `@Name` tokens in free text, deduplicated, in order of appearance.
    /// Stops at whitespace, `@`, `#` and `{` — the desktop's
    /// `/@([^\s@#{]+)/g`, which also keeps `@{path}` file tokens out.
    public static func atMentionNames(in text: String) -> [String] {
        var names: [String] = []
        for match in text.matches(of: atMention) {
            let raw = String(match.output.1).trimmingCharacters(in: .whitespaces)
            guard !raw.isEmpty, !names.contains(raw) else { continue }
            names.append(raw)
        }
        return names
    }

    /// The desktop's `nameMatchesToken`: case-insensitive, and a prefix in
    /// either direction counts. The token side covers trailing punctuation
    /// typed straight after a CJK name (`@研小蕉，帮我…`); the name side covers
    /// a typed abbreviation.
    public static func nameMatchesToken(_ displayName: String, _ token: String) -> Bool {
        let name = displayName.trimmingCharacters(in: .whitespaces).lowercased()
        let tok = token.trimmingCharacters(in: .whitespaces).lowercased()
        guard !name.isEmpty, !tok.isEmpty else { return false }
        return name == tok || name.hasPrefix(tok) || tok.hasPrefix(name)
    }

    /// Actor ids of the `candidates` named inline in `text`, in mention order.
    public static func resolveAgentIDs(in text: String, candidates: [Candidate]) -> [String] {
        var ids: [String] = []
        for name in atMentionNames(in: text) {
            guard let hit = candidates.first(where: { nameMatchesToken($0.displayName, name) }),
                  !ids.contains(hit.actorID)
            else { continue }
            ids.append(hit.actorID)
        }
        return ids
    }

    /// `[Mentioned agents: A, B]\n\n<body>` — the desktop's structured prefix
    /// line, which every client renders back as `@A @B` chips
    /// (`MentionDisplayText`). No names, or a body that already carries the
    /// line, leaves the body as it is.
    public static func compose(body: String, agentNames: [String]) -> String {
        let names = agentNames
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !names.isEmpty, !hasStructuredMentionLine(body) else { return body }
        let header = "[Mentioned agents: \(names.joined(separator: ", "))]"
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? header : "\(header)\n\n\(trimmed)"
    }

    public static func hasStructuredMentionLine(_ content: String) -> Bool {
        content.range(of: #"\[Mentioned agents:[^\]]*\]"#,
                      options: [.regularExpression, .caseInsensitive]) != nil
    }

    // Computed: `Regex` is not Sendable, so it cannot be a stored static.
    private static var atMention: Regex<(Substring, Substring)> { /@([^\s@#{]+)/ }
}
