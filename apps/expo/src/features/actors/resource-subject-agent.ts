import AsyncStorage from "@react-native-async-storage/async-storage";

import type { ConnectedAgent } from "./connected-agent-types";

/**
 * Whose installs the drawer's 技能 / MCP pages show. Skills and MCP servers are
 * installed per agent, so — like the desktop's agent dropdown above those
 * lists, and the iOS `ResourceSubjectAgent` — the page picks an agent first.
 * Listing them for the caller's own member actor always read 已安装 0.
 */

const STORAGE_KEY = "teamclu.teamResources.subjectAgentId.v1";

/** Agents whose installs the caller can manage: owned, or with admin access. */
export function manageableAgents(agents: ReadonlyArray<ConnectedAgent>): ConnectedAgent[] {
  return agents.filter((agent) => agent.isOwner || agent.permissionLevel === "admin");
}

/** The last pick if still manageable, else the default agent, else the first one. */
export function pickSubjectAgent(
  agents: ReadonlyArray<ConnectedAgent>,
  stored: string | null,
  preferred: string | null,
): string | null {
  const manageable = manageableAgents(agents);
  const ids = new Set(manageable.map((agent) => agent.agentId));
  for (const candidate of [stored, preferred]) {
    if (candidate && ids.has(candidate)) return candidate;
  }
  return manageable[0]?.agentId ?? null;
}

let cached: string | null | undefined;

export async function loadStoredSubjectAgentId(): Promise<string | null> {
  if (cached !== undefined) return cached;
  try {
    cached = await AsyncStorage.getItem(STORAGE_KEY);
  } catch {
    cached = null;
  }
  return cached;
}

export async function saveStoredSubjectAgentId(agentId: string): Promise<void> {
  cached = agentId;
  try {
    await AsyncStorage.setItem(STORAGE_KEY, agentId);
  } catch {
    // Best-effort: the pick still holds for this launch.
  }
}
