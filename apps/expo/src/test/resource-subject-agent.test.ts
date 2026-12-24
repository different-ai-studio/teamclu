import { beforeEach, describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => memory.get(key) ?? null,
    setItem: async (key: string, value: string) => void memory.set(key, value),
  },
}));

import type { ConnectedAgent } from "../features/actors/connected-agent-types";

function agent(agentId: string, isOwner: boolean, permissionLevel: string): ConnectedAgent {
  return {
    agentId,
    displayName: agentId,
    agentTypes: ["pi"],
    defaultAgentType: "pi",
    permissionLevel,
    visibility: "team",
    isOwner,
    lastActiveAt: null,
  };
}

const agents = [agent("viewer", false, "prompt"), agent("admin", false, "admin"), agent("mine", true, "prompt")];

describe("resource subject agent", () => {
  beforeEach(() => {
    memory.clear();
    vi.resetModules();
  });

  it("only offers owned or admin agents, like the desktop dropdown", async () => {
    const { manageableAgents } = await import("../features/actors/resource-subject-agent");
    expect(manageableAgents(agents).map((a) => a.agentId)).toEqual(["admin", "mine"]);
  });

  it("prefers the stored pick, then the default agent, then the first manageable one", async () => {
    const { pickSubjectAgent } = await import("../features/actors/resource-subject-agent");
    expect(pickSubjectAgent(agents, "mine", "admin")).toBe("mine");
    expect(pickSubjectAgent(agents, "viewer", "mine")).toBe("mine");
    expect(pickSubjectAgent(agents, "gone", "viewer")).toBe("admin");
    expect(pickSubjectAgent([agents[0]!], null, null)).toBeNull();
  });

  it("remembers the pick", async () => {
    const mod = await import("../features/actors/resource-subject-agent");
    expect(await mod.loadStoredSubjectAgentId()).toBeNull();
    await mod.saveStoredSubjectAgentId("mine");
    vi.resetModules();
    const fresh = await import("../features/actors/resource-subject-agent");
    expect(await fresh.loadStoredSubjectAgentId()).toBe("mine");
  });
});
