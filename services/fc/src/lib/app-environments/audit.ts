import { uuid } from "./inventory.js";
import type { Source } from "./evidence.js";
import type { Lookup } from "./repository-evidence.js";

type Level = "read" | "write" | "admin";
type Access = [userId: string | null, orgId: string | null, level: Level, source: string, updated: string];
type Member = [actorId: string, userId: string | null, teamId: string];
type Delegate = [userId: string, principalId: string, agentId: string | null];
type Lifecycle = {
  id: string;
  kind: string;
  status: string;
  archive?: string;
  in_flight?: boolean;
  started_at?: string;
  updated_at?: string;
};
export type RelatedRows = {
  creator?: string;
  access?: Access[];
  members?: Member[];
  delegates?: Delegate[];
  vars?: string[];
  history: Lifecycle[];
};
export type Audit = {
  creator: string | null;
  access: Access[];
  members: Member[];
  delegates: Delegate[];
  vars: string[];
  history: Lifecycle[];
  effective: { userId: string; direct: Level | null; inherited: Level | null; delegated: boolean }[];
  repository: Lookup | "empty" | "local" | "verified" | "unreadable";
  failures: ("compute" | "storage" | "catalog" | "repository" | "profile")[];
};

// Mirrors caller_app_access (20261126100000). Keep org grants as source
// rows only. A principal need not itself be in the delegate's current org.
export function auditRows(s: Source): Audit {
  const { creator = null, access = [], members = [], delegates = [], vars = [] } = s;
  const rank = [null, "read", "write", "admin"] as const;
  const direct = new Map<string, number>(),
    via = new Map<string, number>();
  if (creator) direct.set(creator, 3);
  for (const [userId, , level] of access)
    if (userId) direct.set(userId, Math.max(direct.get(userId) ?? 0, rank.indexOf(level)));
  for (const [userId, principalId] of delegates)
    via.set(userId, Math.max(via.get(userId) ?? 0, direct.get(principalId) ?? 0));
  const effective: Audit["effective"] = [];
  for (const userId of new Set(members.map((m) => m[1]))) {
    const d = direct.get(userId) ?? 0,
      v = via.get(userId) ?? 0;
    if (userId && (d || v)) effective.push({ userId, direct: rank[d], inherited: rank[v], delegated: v > d });
  }
  return {
    creator,
    access: access.map(([user, org, level, source, updated]) => [user, org, level, source, updated]),
    members: members.map(([actor, user, team]) => [actor, user, team]),
    delegates: delegates.map(([user, principal, agent]) => [user, principal, agent]),
    vars: vars.filter((ref) => /^[0-9a-f]{64}$/.test(ref)),
    effective,
    history: s.history.map(({ id, kind, status, archive, in_flight, started_at, updated_at }) => ({
      id,
      kind,
      status,
      archive: uuid.test(archive) ? archive : null,
      in_flight,
      started_at,
      updated_at,
    })),
    failures: [],
    repository: "unreadable",
  };
}
