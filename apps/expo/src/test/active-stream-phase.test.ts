import { describe, expect, it } from "vitest";

import { activeStreamPhase } from "../features/sessions/active-stream-phase";
import type { SessionMessage } from "../features/sessions/session-types";

const event = (kind: string, metadata: Record<string, unknown> = {}, content = "") =>
  ({ kind, metadata, content }) as unknown as SessionMessage;

describe("activeStreamPhase", () => {
  it("is pending before anything comes back", () => {
    expect(activeStreamPhase("", [])).toEqual({ kind: "pending" });
  });

  it("names the stage, not the thinking text", () => {
    expect(activeStreamPhase("", [event("agent_thinking", {}, "secret plan")])).toEqual({
      kind: "thinking",
    });
  });

  it("shows a running tool's name", () => {
    expect(activeStreamPhase("", [event("agent_tool_call", { tool_name: " bash " })])).toEqual({
      kind: "tool",
      name: "bash",
    });
  });

  it("is between steps once the tool has returned", () => {
    expect(
      activeStreamPhase("", [event("agent_tool_call", { tool_name: "bash" }), event("agent_tool_result")]),
    ).toEqual({ kind: "working" });
  });

  it("prefers the live reply, folded onto one line and cut to its tail", () => {
    expect(activeStreamPhase("First\n\n  second", [event("agent_tool_call")])).toEqual({
      kind: "replying",
      snippet: "First second",
    });
    const long = activeStreamPhase(`${"a".repeat(500)}END`, []);
    expect(long.kind === "replying" && long.snippet.length).toBe(240);
  });
});
