import Foundation

/// What an agent that is still producing output is doing right now, for the
/// one-line row the chat feed shows in its place. The row never grows: when
/// two agents answer at once, two of these stack, and the full trace stays
/// on the process page.
///
/// Only the stage and a tool's name surface here, never thinking text or a
/// tool's arguments — the row says what the agent is busy with, not what it
/// is thinking.
public enum ActiveStreamPhase: Equatable, Sendable {
    /// Sent, nothing back yet.
    case pending
    case thinking
    /// A tool call that has not returned; the name may be unknown.
    case tool(name: String?)
    /// Writing the reply; `snippet` is the tail of what it has written.
    case replying(snippet: String)
    /// Between steps: a tool returned and nothing new has started.
    case working

    /// - Parameters:
    ///   - liveText: the agent's streaming reply buffer.
    ///   - events: the turn's runtime events, oldest first.
    public static func resolve(liveText: String, events: [AgentEvent]) -> ActiveStreamPhase {
        if !liveText.isEmpty {
            return .replying(snippet: snippet(liveText))
        }
        guard let last = events.last else { return .pending }
        switch last.eventType {
        case "thinking":
            return .thinking
        case "tool_use" where !last.isComplete:
            let name = last.toolName?.trimmingCharacters(in: .whitespaces)
            return .tool(name: name?.isEmpty == false ? name : nil)
        case "output":
            // The buffer was flushed into an entry by a tool call that has
            // since returned; the last words written are still the best
            // preview until the next stage starts.
            let text = last.text ?? ""
            return text.isEmpty ? .working : .replying(snippet: snippet(text))
        default:
            return .working
        }
    }

    /// The tail of a reply on one line. Only the last 240 characters are
    /// touched, so a long reply is not copied on every token.
    static func snippet(_ text: String) -> String {
        String(text.suffix(240))
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }
}
