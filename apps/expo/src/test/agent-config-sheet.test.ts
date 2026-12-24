import { describe, expect, it } from "vitest";
import {
  AGENT_TYPE_ORDER,
  canConfirmSelection,
  initialModelId,
  initialWorkspaceId,
  workspacePathLabel,
} from "../features/sessions/components/agent-config-helpers";

describe("AgentConfigSheet helpers", () => {
  it("initialWorkspaceId returns the first workspace's id", () => {
    expect(initialWorkspaceId([{ id: "w1" }, { id: "w2" }])).toBe("w1");
  });
  it("initialWorkspaceId returns empty string for empty list", () => {
    expect(initialWorkspaceId([])).toBe("");
  });
  it("canConfirmSelection requires a non-empty workspace id", () => {
    expect(canConfirmSelection("w1")).toBe(true);
    expect(canConfirmSelection("")).toBe(false);
  });
  it("AGENT_TYPE_ORDER lists pi first, then the legacy backends", () => {
    expect(AGENT_TYPE_ORDER).toEqual(["pi", "claude", "opencode", "codex"]);
  });
  it("workspacePathLabel shows the full path, not the folder name", () => {
    expect(workspacePathLabel({ id: "w1", name: "app", path: "/Users/a/work/app" })).toBe(
      "/Users/a/work/app",
    );
    expect(workspacePathLabel({ id: "w1", name: "app", path: "  " })).toBe("app");
    expect(workspacePathLabel({ id: "w1", path: null })).toBe("w1");
  });
  it("initialModelId keeps a preference only while the catalog offers it", () => {
    const models = [{ id: "m1" }, { id: "m2" }];
    expect(initialModelId("m2", models)).toBe("m2");
    expect(initialModelId("gone", models)).toBeNull();
    expect(initialModelId(null, models)).toBeNull();
  });
});
