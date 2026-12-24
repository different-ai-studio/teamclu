// Request and response shapes of GET/PUT /v1/agents/{id}/access-policy
// (docs/specs/2026-12-18-team-agent-access-by-member-and-role-design.md §6).
import { ApiError } from "./http-utils.js";

export type AgentAccessLevel = "prompt" | "admin";

export interface AgentAccessPolicy {
  agentId: string;
  visibility: "personal" | "team";
  mode: "everyone" | "restricted";
  owner: { actorId: string; displayName: string | null };
  members: Array<{ actorId: string; displayName: string | null; level: AgentAccessLevel }>;
  roles: Array<{ roleId: string; code: string; name: string; status: string; level: AgentAccessLevel }>;
  canEdit: boolean;
}

export interface AgentAccessPolicyUpdate {
  mode: "everyone" | "restricted";
  members: Array<{ actorId: string; level: AgentAccessLevel }>;
  roles: Array<{ roleId: string; level: AgentAccessLevel }>;
}

const LEVELS = new Set(["prompt", "admin"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Shape only. Whether each member is in the team and each role is usable is
// for the database to say (400 from set_agent_access_policy).
export function validateAgentAccessPolicyUpdate(body: any): AgentAccessPolicyUpdate {
  if (!body || typeof body !== "object") {
    throw new ApiError(400, "validation_failed", "body is required");
  }
  if (body.mode !== "everyone" && body.mode !== "restricted") {
    throw new ApiError(400, "validation_failed", "mode must be everyone or restricted");
  }
  const members = body.members ?? [];
  const roles = body.roles ?? [];
  if (!Array.isArray(members) || !Array.isArray(roles)) {
    throw new ApiError(400, "validation_failed", "members and roles must be arrays");
  }
  for (const m of members) {
    if (!m || typeof m !== "object" || !isNonEmptyString(m.actorId) || !LEVELS.has(m.level)) {
      throw new ApiError(400, "validation_failed", "each member needs an actorId and a level of prompt or admin");
    }
  }
  for (const r of roles) {
    if (!r || typeof r !== "object" || !isNonEmptyString(r.roleId) || !LEVELS.has(r.level)) {
      throw new ApiError(400, "validation_failed", "each role needs a roleId and a level of prompt or admin");
    }
  }
  return {
    mode: body.mode,
    members: members.map((m: any) => ({ actorId: m.actorId, level: m.level })),
    roles: roles.map((r: any) => ({ roleId: r.roleId, level: r.level })),
  };
}
