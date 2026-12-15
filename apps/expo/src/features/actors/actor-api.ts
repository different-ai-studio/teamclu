import { cloudApiBaseUrl, createCloudApiClient } from "../../lib/cloud-api/client";
import type { Actor, ActorType } from "./actor-types";

/**
 * Cloud-only actors provider. Mirrors the iOS CloudAPIActorRepository: the team
 * directory (GET /v1/teams/:id/actors) is the single source for actor rows.
 *
 * NOTE — the directory does NOT carry `ownerMemberId` (it lives on the agents
 * table, not the actor_directory view). Like iOS, owner-gating moves to
 * GET /v1/agents/:id/permission (see agent-access-api). Daemon routing uses the
 * agent's actor id (== actorId) directly — there is no separate device id.
 */

// FC mapDirectoryActor camelCase shape.
type CloudActor = {
  id: string;
  teamId?: string | null;
  kind?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  teamRole?: string | null;
  agentTypes?: string[] | null;
  agentKind?: string | null;
  defaultAgentType?: string | null;
  defaultWorkspaceId?: string | null;
  visibility?: string | null;
  lastActiveAt?: string | null;
  memberStatus?: string | null;
  agentStatus?: string | null;
  email?: string | null;
  phone?: string | null;
  createdAt?: string | null;
};

/** One client's last reported version (`GET /v1/actors/:id` `clientVersions[]`). */
export type ActorClientVersion = {
  /** "daemon" for an agent's amuxd; also "ios", "desktop", … for members. */
  clientType: string;
  version: string;
  deviceId: string;
  build: string | null;
  lastReportedAt: string | null;
};

type CloudClientVersion = {
  clientType?: string | null;
  version?: string | null;
  deviceId?: string | null;
  build?: string | null;
  lastReportedAt?: string | null;
};

function toClientVersion(row: CloudClientVersion): ActorClientVersion | null {
  const version = row.version?.trim();
  if (!row.clientType || !version) return null;
  return {
    clientType: row.clientType,
    version,
    deviceId: row.deviceId ?? "",
    build: row.build ?? null,
    lastReportedAt: row.lastReportedAt ?? null,
  };
}

export type ActorInviteResult = {
  token: string;
  deeplink: string;
  expiresAt: string;
};

function toActorType(value: string | null | undefined): ActorType {
  switch (value) {
    case "agent":
      return "agent";
    case "external":
      return "external";
    case "member":
    default:
      return "member";
  }
}

function toActor(row: CloudActor): Actor {
  const agentTypes = row.agentTypes ?? [];
  const defaultAgentType = row.defaultAgentType ?? null;
  return {
    actorId: row.id,
    teamId: row.teamId ?? "",
    actorType: toActorType(row.kind),
    displayName: row.displayName?.trim() || "Unnamed",
    role: row.teamRole ?? null,
    lastActiveAt: row.lastActiveAt ?? null,
    avatarUrl: row.avatarUrl ?? null,
    agentTypes,
    defaultAgentType,
    defaultWorkspaceId: row.defaultWorkspaceId ?? null,
    // Not exposed by the directory view — sourced on demand via agent-access.
    ownerMemberId: null,
    visibility:
      row.visibility === "personal" ? "personal" : row.visibility === "team" ? "team" : null,
    agentKind: row.agentKind ?? defaultAgentType ?? agentTypes[0] ?? null,
    memberStatus: row.memberStatus ?? null,
    agentStatus: row.agentStatus ?? null,
    email: row.email ?? null,
    phone: row.phone ?? null,
    createdAt: row.createdAt ?? null,
  };
}

function buildInviteDeeplink(token: string): string {
  return `teamclu://invite/${token}`;
}

export type ActorsApi = {
  listActors: (teamId: string) => Promise<Actor[]>;
  listActorSessionIds: (actorId: string) => Promise<string[]>;
  /**
   * The versions the actor's clients last reported (`GET /v1/actors/:id`
   * `clientVersions`). An agent's daemons are the `clientType: "daemon"` rows.
   */
  getActorClientVersions: (actorId: string) => Promise<ActorClientVersion[]>;
  removeActor: (actorId: string) => Promise<void>;
  updateAgentDefaults: (
    agentId: string,
    patch: { defaultWorkspaceId?: string | null; defaultAgentType?: string | null },
  ) => Promise<void>;
  updateCurrentActorProfile: (
    actorId: string,
    patch: { displayName: string; avatarUrl: string | null },
  ) => Promise<void>;
  /**
   * Set or clear (null) an agent's avatar — `PATCH /v1/agents/:id` with only
   * `avatarUrl`. The server allows the agent's owner or a team owner/admin.
   */
  updateOwnedAgentAvatar: (agentId: string, avatarUrl: string | null) => Promise<void>;
  createReinvite: (input: {
    teamId: string;
    actor: Actor;
    ttlSeconds?: number;
  }) => Promise<ActorInviteResult>;
  createInvite: (input: {
    teamId: string;
    kind: "member" | "agent";
    displayName: string;
    teamRole?: string | null;
    agentKind?: string | null;
    ttlSeconds?: number;
  }) => Promise<ActorInviteResult>;
  /**
   * Moves the team out of the shared default org into its own.
   *
   * Member invites are refused with 403 `upgrade_required` while a team is
   * still in the public org — it is solo-only. `POST /v1/account/upgrade` is
   * the way out, and iOS folds the form into the invite sheet rather than
   * sending the user somewhere else.
   */
  upgradeAccount: (input: {
    teamId: string;
    orgName: string;
    contact?: string | null;
  }) => Promise<void>;
  /** The caller's own default agent (`members.default_agent_id`). */
  getMemberDefaultAgent: (teamId: string) => Promise<string | null>;
  setMemberDefaultAgent: (teamId: string, agentId: string | null) => Promise<string | null>;
  /** The team-wide default agent (`teams.default_agent_id`); owner/admin writable. */
  getTeamDefaultAgent: (teamId: string) => Promise<string | null>;
  setTeamDefaultAgent: (teamId: string, agentId: string | null) => Promise<string | null>;
  /** The member default if set, else the team default — what New Session picks. */
  getEffectiveDefaultAgent: (teamId: string) => Promise<string | null>;
};

export function createActorsApi(args: {
  getAccessToken: () => Promise<string | null>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): ActorsApi {
  const client = createCloudApiClient({
    baseUrl: args.baseUrl ?? cloudApiBaseUrl(),
    getAccessToken: args.getAccessToken,
    fetchImpl: args.fetchImpl,
  });

  return {
    async listActors(teamId) {
      if (!teamId) return [];
      const result = await client.get<{ items: CloudActor[] }>(
        `/v1/teams/${encodeURIComponent(teamId)}/actors?limit=500`,
      );
      return (result.items ?? []).map(toActor);
    },

    async listActorSessionIds(actorId) {
      if (!actorId) return [];
      const result = await client.get<{ items: string[] }>(
        `/v1/actors/${encodeURIComponent(actorId)}/sessions`,
      );
      return result.items ?? [];
    },

    async getActorClientVersions(actorId) {
      if (!actorId) return [];
      const row = await client.get<{ clientVersions?: CloudClientVersion[] | null }>(
        `/v1/actors/${encodeURIComponent(actorId)}`,
      );
      return (row?.clientVersions ?? [])
        .map(toClientVersion)
        .filter((v): v is ActorClientVersion => v !== null);
    },

    async removeActor(actorId) {
      await client.del(`/v1/actors/${encodeURIComponent(actorId)}`);
    },

    async updateAgentDefaults(agentId, patch) {
      await client.patch(`/v1/agents/${encodeURIComponent(agentId)}/defaults`, {
        defaultWorkspaceId: patch.defaultWorkspaceId ?? null,
        defaultAgentType: patch.defaultAgentType ?? null,
        agentKind: null,
      });
    },

    async updateCurrentActorProfile(actorId, patch) {
      await client.patch(`/v1/actors/${encodeURIComponent(actorId)}/profile`, {
        displayName: patch.displayName,
        avatarUrl: patch.avatarUrl,
      });
    },

    async updateOwnedAgentAvatar(agentId, avatarUrl) {
      // The key is always sent: a missing avatarUrl means "leave it alone".
      await client.patch(`/v1/agents/${encodeURIComponent(agentId)}`, { avatarUrl });
    },

    async createReinvite({ teamId, actor, ttlSeconds = 60 * 60 * 24 * 7 }) {
      const kind = actor.actorType === "agent" ? "agent" : "member";
      const row = await client.post<{ token?: string; deeplink?: string; expiresAt?: string }>(
        `/v1/teams/${encodeURIComponent(teamId)}/invites`,
        {
          kind,
          displayName: actor.displayName,
          teamRole: kind === "member" ? actor.role ?? "member" : null,
          agentKind: kind === "agent" ? "daemon" : null,
          ttlSeconds,
          targetActorId: actor.actorId,
        },
      );
      if (!row?.token) throw new Error("Invite created but token was missing.");
      return {
        token: row.token,
        deeplink: row.deeplink || buildInviteDeeplink(row.token),
        expiresAt: row.expiresAt ?? "",
      };
    },

    async upgradeAccount({ teamId, orgName, contact }) {
      await client.post("/v1/account/upgrade", {
        teamId,
        orgName: orgName.trim(),
        contact: contact?.trim() || null,
      });
    },

    async createInvite({
      teamId,
      kind,
      displayName,
      teamRole = null,
      agentKind = null,
      ttlSeconds = 60 * 60 * 24 * 7,
    }) {
      const row = await client.post<{ token?: string; deeplink?: string; expiresAt?: string }>(
        `/v1/teams/${encodeURIComponent(teamId)}/invites`,
        {
          kind,
          displayName,
          teamRole: kind === "member" ? teamRole : null,
          agentKind: kind === "agent" ? agentKind : null,
          ttlSeconds,
          targetActorId: null,
        },
      );
      if (!row?.token) throw new Error("Invite created but token was missing.");
      return {
        token: row.token,
        deeplink: row.deeplink || buildInviteDeeplink(row.token),
        expiresAt: row.expiresAt ?? "",
      };
    },

    async getMemberDefaultAgent(teamId) {
      if (!teamId) return null;
      const row = await client.get<{ defaultAgentId?: string | null }>(
        `/v1/teams/${encodeURIComponent(teamId)}/members/me/default-agent`,
      );
      return row?.defaultAgentId ?? null;
    },

    async setMemberDefaultAgent(teamId, agentId) {
      // FC echoes the new value; mirror updateAgentDefaults and return what we sent.
      await client.put(`/v1/teams/${encodeURIComponent(teamId)}/members/me/default-agent`, {
        agentId,
      });
      return agentId;
    },

    async getTeamDefaultAgent(teamId) {
      if (!teamId) return null;
      const row = await client.get<{ defaultAgentId?: string | null }>(
        `/v1/teams/${encodeURIComponent(teamId)}/default-agent`,
      );
      return row?.defaultAgentId ?? null;
    },

    async setTeamDefaultAgent(teamId, agentId) {
      await client.put(`/v1/teams/${encodeURIComponent(teamId)}/default-agent`, { agentId });
      return agentId;
    },

    async getEffectiveDefaultAgent(teamId) {
      if (!teamId) return null;
      const row = await client.get<{ defaultAgentId?: string | null }>(
        `/v1/teams/${encodeURIComponent(teamId)}/members/me/effective-default-agent`,
      );
      return row?.defaultAgentId ?? null;
    },
  };
}
