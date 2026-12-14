import { beforeEach, describe, expect, it } from "vitest";
import { useEngagedAgentStore } from "@/stores/engaged-agent-store";
import {
  loadRememberedEngagedAgent,
  rememberedAgentOnRoster,
  rememberEngagedAgent,
} from "@/lib/session/remember-engaged-agent";

const roster = [
  { isAgent: false, actorId: "human-1", displayName: "阿姚" },
  { isAgent: true, actorId: "agent-zhou", displayName: "小舟" },
  { isAgent: true, actorId: "agent-bei", displayName: "北北" },
];

beforeEach(() => {
  localStorage.clear();
});

describe("rememberEngagedAgent", () => {
  it("keeps the last agent the user addressed", () => {
    rememberEngagedAgent("s1", { id: "agent-zhou", displayName: "小舟" });
    rememberEngagedAgent("s1", { id: "agent-bei", displayName: "北北" });
    expect(loadRememberedEngagedAgent("s1")?.id).toBe("agent-bei");
  });

  it("does not remember a solo auto-pill, and does not forget on an empty write", () => {
    rememberEngagedAgent("s1", { id: "agent-zhou", displayName: "小舟" });
    rememberEngagedAgent("s1", { id: "agent-bei", displayName: "北北", auto: true });
    rememberEngagedAgent("s1", null);
    expect(loadRememberedEngagedAgent("s1")?.id).toBe("agent-zhou");
  });

  it("restores only an agent still in the roster, using the roster name", () => {
    rememberEngagedAgent("s1", { id: "agent-zhou", displayName: "旧名字" });
    expect(rememberedAgentOnRoster("s1", roster)).toEqual({
      id: "agent-zhou",
      displayName: "小舟",
    });
    rememberEngagedAgent("s2", { id: "gone", displayName: "不在了" });
    expect(rememberedAgentOnRoster("s2", roster)).toBeNull();
  });
});

describe("useEngagedAgentStore persistence", () => {
  it("writes the addressed agent and keeps it after the pill is removed", () => {
    const store = useEngagedAgentStore.getState();
    store.addAgent("s-persist", { id: "agent-zhou", displayName: "小舟" });
    expect(loadRememberedEngagedAgent("s-persist")?.id).toBe("agent-zhou");
    store.removeAgent("s-persist", "agent-zhou");
    expect(useEngagedAgentStore.getState().get("s-persist")).toBeNull();
    expect(loadRememberedEngagedAgent("s-persist")?.id).toBe("agent-zhou");
  });

  it("does not let a solo auto-pill replace the remembered agent", () => {
    const store = useEngagedAgentStore.getState();
    store.setAgents("s-auto", [{ id: "agent-zhou", displayName: "小舟" }]);
    store.setAgents("s-auto", [{ id: "agent-bei", displayName: "北北", auto: true }]);
    expect(loadRememberedEngagedAgent("s-auto")?.id).toBe("agent-zhou");
  });
});
