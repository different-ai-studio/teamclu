import type { SessionMessage } from "./session-types";

/**
 * What an agent that is still producing output is doing right now, for the
 * one-line row the feed shows in its place. Port of iOS `ActiveStreamPhase`.
 * The row never grows: when two agents answer at once, two of these stack,
 * and the full trace stays on the process page. Only the stage and a tool's
 * name surface, never thinking text or a tool's arguments.
 */
export type ActiveStreamPhase =
  | { kind: "pending" }
  | { kind: "thinking" }
  | { kind: "tool"; name: string | null }
  | { kind: "replying"; snippet: string }
  | { kind: "working" };

/** The tail of a reply on one line; only the last 240 characters are touched. */
export function replySnippet(text: string): string {
  return text.slice(-240).replace(/\s+/g, " ").trim();
}

function toolName(message: SessionMessage): string | null {
  const metadata =
    message.metadata && typeof message.metadata === "object"
      ? (message.metadata as Record<string, unknown>)
      : {};
  for (const key of ["tool_name", "toolName"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function activeStreamPhase(
  liveText: string,
  runtimeEvents: readonly SessionMessage[],
): ActiveStreamPhase {
  const snippet = replySnippet(liveText);
  if (snippet) return { kind: "replying", snippet };
  const last = runtimeEvents[runtimeEvents.length - 1];
  if (!last) return { kind: "pending" };
  switch (last.kind.trim().toLowerCase()) {
    case "agent_thinking":
      return { kind: "thinking" };
    case "agent_tool_call":
      return { kind: "tool", name: toolName(last) };
    default:
      return { kind: "working" };
  }
}
