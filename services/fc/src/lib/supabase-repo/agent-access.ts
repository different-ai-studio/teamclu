// Team agent use policies over the access RPCs. The rules and the judgment
// live in SQL (20261220100000_team_agent_access_by_member_and_role.sql);
// these helpers call them and translate what they raise.
import type { AgentAccessLevel, AgentAccessPolicy } from "../agent-access-policy.js";
import { ApiError } from "../http-utils.js";

// PostgREST answers P0002 and 55000 with 500 and 22023 with a bare 400, so the
// codes the access RPCs raise are mapped here rather than by status.
export function mapAgentAccessRpcError(error: any): unknown {
  const message = typeof error?.message === "string" && error.message ? error.message : undefined;
  switch (error?.code) {
    case "P0002":
      return new ApiError(404, "not_found", message ?? "agent not found", { cause: error });
    case "42501":
      return new ApiError(403, "forbidden", message ?? "only the agent owner or its managers can do this", { cause: error });
    case "22023":
      return new ApiError(400, "validation_failed", message ?? "invalid access policy", { cause: error });
    case "55000":
      return new ApiError(409, "conflict", message ?? "a personal agent cannot be restricted", { cause: error });
    default:
      return error;
  }
}

function level(value: unknown): AgentAccessLevel {
  return value === "admin" ? "admin" : "prompt";
}

export function mapAgentAccessPolicy(data: any): AgentAccessPolicy {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row.agentId !== "string") {
    throw new ApiError(502, "upstream_unavailable", "access policy RPC returned no policy");
  }
  return {
    agentId: row.agentId,
    visibility: row.visibility === "team" ? "team" : "personal",
    mode: row.mode === "restricted" ? "restricted" : "everyone",
    owner: {
      actorId: String(row.owner?.actorId ?? ""),
      displayName: row.owner?.displayName ?? null,
    },
    members: (Array.isArray(row.members) ? row.members : []).map((m: any) => ({
      actorId: String(m.actorId),
      displayName: m.displayName ?? null,
      level: level(m.level),
    })),
    roles: (Array.isArray(row.roles) ? row.roles : []).map((r: any) => ({
      roleId: String(r.roleId),
      code: String(r.code ?? ""),
      name: String(r.name ?? ""),
      status: String(r.status ?? "active"),
      level: level(r.level),
    })),
    canEdit: row.canEdit === true,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Throws 403 `agent_not_permitted` when `actorId` may not use one of the team
 * agents among `candidateIds`. Ids that are not team agents of the actor's
 * team are ignored by the RPC, so callers pass every id they were given. A
 * missing actor (App identity) is not judged.
 */
export async function assertAgentsPermitted(
  client: any,
  actorId: string | null | undefined,
  candidateIds: unknown[],
): Promise<void> {
  if (!isNonEmptyString(actorId)) return;
  const ids = [...new Set(candidateIds.filter(isNonEmptyString))].filter((id) => id !== actorId);
  if (ids.length === 0) return;
  const { data, error } = await client.rpc("agents_not_permitted", {
    p_actor_id: actorId,
    p_agent_ids: ids,
  });
  if (error) throw mapAgentAccessRpcError(error);
  const denied = (Array.isArray(data) ? data : []).filter(isNonEmptyString);
  if (denied.length === 0) return;
  throw await agentNotPermittedError(client, denied);
}

// The names come from actor_directory, which still lists restricted agents:
// the sender saw the agent there, so naming it reveals nothing new.
async function agentNotPermittedError(client: any, agentIds: string[]): Promise<ApiError> {
  const names = new Map<string, string>();
  const { data } = await client.from("actor_directory").select("id, display_name").in("id", agentIds);
  for (const row of Array.isArray(data) ? data : []) {
    if (isNonEmptyString(row?.id) && isNonEmptyString(row?.display_name)) names.set(row.id, row.display_name);
  }
  const agentNames = agentIds.map((id) => names.get(id) ?? id);
  return new ApiError(
    403,
    "agent_not_permitted",
    `You don't have permission to use ${agentNames.join(", ")}`,
    { details: { agentIds, agentNames } },
  );
}
