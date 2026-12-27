import { createHash } from "node:crypto";
import { classify } from "./classify.js";
import type { InventorySnapshot } from "./inventory.js";
import type { ApiResult } from "./api.js";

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
  functionName?: string;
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
    functionName: s.fcFunctionName ?? null,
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

export type Target = {
  appId: string;
  initialId: string | null;
  count: number;
  defaultId: string | null;
  workId: string | null;
  multi: boolean;
  mode: string;
  phase: "shadow" | "active" | null;
  cutover: number;
  revision: string;
  code: string;
  lifecycle: string;
  branch: string | null;
  generation: number;
  bindingRevision: number;
  current: unknown;
  deployed: unknown;
  historicalId: string;
  recovery: string;
  servingId: string;
  attemptId: string;
  configValid: boolean;
  bindings: object[];
  deployments: object[];
  targetRevision: string;
};
export type Proof = {
  native?: {
    initialId: string;
    code: string;
    sourceRevision: string;
    targetRevision: string;
    businessOperation: string;
  };
  entry: string;
  access: string;
  tasks: string;
  observedAt: string;
  mutations: number;
};
export type Snapshot = InventorySnapshot & { target: Target; api: ApiResult; proof: Proof };
export type Check = {
  appId: string;
  status: "PASS" | "PASS_WITH_WARNINGS" | "FAILED" | "BLOCKED" | "SKIPPED" | "UNPROCESSED";
  reasonCodes: string[];
  changedFields: string[];
};
export const digestPattern = /^[a-f0-9]{64}$/;
export function fresh(iso: string) {
  const age = Date.now() - Date.parse(iso);
  return typeof iso === "string" && age >= 0 && age <= 300000 && new Date(iso).toISOString() === iso;
}

// Sort only sets. Keep duplicates, tuple positions, lifecycle history and release order.
const sets = new Set([
  "resources",
  "permissions",
  "versions",
  "credentialRefs",
  "members",
  "access",
  "delegates",
  "effective",
  "vars",
  "grants",
  "intended",
  "actual",
  "bindings",
  "deployments",
  "orphans",
]);
export function digest(value: unknown) {
  const text = JSON.stringify(value, (k, v) => {
    if (Array.isArray(v) && sets.has(k)) return v.map((item) => digest(item)).sort();
    if (v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((key) => [key, v[key]]),
      );
    return v;
  });
  return createHash("sha256")
    .update(text ?? "undefined")
    .digest("hex");
}

// Only these static names may occur in reports. Store field fingerprints instead
// of endpoint names, grant subjects, cloud IDs, repository data or request paths.
export function fingerprint(s: Snapshot) {
  const api = s.api && "appIds" in s.api ? s.api : null;
  const fields = {
    identity: [s.deployment, s.appId, s.teamId, s.orgId, s.profile, s.target?.mode, s.audit?.functionName],
    sourceRevision: s.sourceRevision,
    status: [s.status, s.provision],
    resources: s.resources,
    runtime: s.runtime,
    historical: s.historical,
    latestAttempt: s.latestAttempt,
    current: s.current,
    repository: [s.repository, s.audit?.repository],
    grants: s.grants,
    access: {
      creator: s.audit?.creator,
      access: s.audit?.access,
      members: s.audit?.members,
      delegates: s.audit?.delegates,
      effective: s.audit?.effective,
    },
    vars: s.audit?.vars,
    history: s.audit?.history,
    entry: s.proof?.entry,
    ...(s.target?.mode === "environment_code" ? { native: s.proof?.native } : {}),
    permissions: s.proof?.access,
    tasks: s.proof?.tasks,
    edges: api && [api.appIds, api.gateways, api.edges],
  };
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, digest({ [k]: v })]));
}

function discrepancies(expected: object, actual: object) {
  return Object.keys(expected).filter((k) => digest({ [k]: expected[k] }) !== digest({ [k]: actual[k] }));
}

function targetChanges(s: Snapshot, initialId: string) {
  const t = s.target,
    d = classify(s),
    h = s.historical,
    failed = s.latestAttempt?.result === "failed";
  const functionName = s.audit.functionName;
  const bindings: object[] = s.resources.map(
    ({ kind, id, account, region, prefix, version, login, permissions }) => {
      const dns = kind === "endpoint" || kind === "domain";
      const scheme = dns ? "dns" : kind === "storage" || kind === "artifact" ? "oss" : kind;
      return {
        kind,
        id,
        account: kind === "cron" ? "platform" : account,
        region: region ?? "",
        prefix: dns ? "" : (prefix ?? ""),
        locator: scheme + ":" + id,
        profile: s.profile,
        manager: "legacy",
        exclusive: kind !== "image",
        generation: 0,
        hasCredential: false,
        evidence: {
          version,
          login,
          permissions,
          functionName: kind === "function" && functionName ? functionName : undefined,
        },
      };
    },
  );
  // Task 8 reserves the address even after uninstall. This is separate
  // from the provider identity and never establishes a serving deployment.
  const owner = s.resources.find((r) => ["function", "storage", "log"].includes(r.kind));
  if (functionName && owner)
    bindings.push({
      kind: "function_address",
      account: owner.account,
      region: owner.region,
      id: functionName,
      locator: "function_address:" + functionName,
      profile: s.profile,
      manager: "platform",
      exclusive: true,
      prefix: "",
      generation: 0,
      hasCredential: false,
      evidence: null,
    });
  const deployments = [];
  if (h)
    deployments.push({
      id: h.id,
      status: "succeeded",
      git: h.revision?.kind === "git" ? h.revision.value : null,
      artifact: h.revision?.kind === "sha256" ? h.revision.value : null,
      recoverable: h.recovery === "verified",
      generation: 0,
      verified: true,
      scoped: true,
    });
  if (failed)
    deployments.push({
      id: d.attemptId,
      status: "failed",
      git: null,
      artifact: null,
      recoverable: false,
      generation: 0,
      verified: false,
      scoped: true,
    });
  const changes = discrepancies(
    {
      appId: s.appId,
      initialId,
      count: 1,
      defaultId: initialId,
      workId: initialId,
      multi: false,
      lifecycle: "active",
      branch: d.branch,
      revision: s.sourceRevision,
      current: s.current,
      deployed: h?.config ?? null,
      historicalId: h?.id ?? null,
      recovery: h?.recovery ?? null,
      servingId: d.servingId,
      attemptId: d.attemptId,
      bindingRevision: 0,
      configValid: true,
      bindings,
      deployments,
    },
    t,
  );
  if (
    !uuid.test(initialId) ||
    !/^e-[0-9a-hjkmnp-tv-z]{12}$/.test(t.code) ||
    !Number.isSafeInteger(t.cutover) ||
    t.generation !== t.cutover ||
    !((t.phase === "shadow" && t.cutover === 0) || (t.phase === "active" && t.cutover > 0))
  )
    changes.push("mapping");
  return changes;
}

export function check(
  s: Snapshot,
  status: Check["status"],
  reason: string,
  changedFields: string[] = [],
): Check {
  return { appId: uuid.test(s?.appId) ? s.appId : "unknown", status, reasonCodes: [reason], changedFields };
}

export type Baseline = ReturnType<typeof fingerprint>;
export function reconcile(before: Baseline, s: Snapshot, initialId?: string, requireStaged = true): Check {
  const t = s.target,
    p = s.proof,
    api = s.api;
  if (
    !t ||
    !digestPattern.test(t.targetRevision) ||
    t.appId !== s.appId ||
    !["legacy", "app_code", "environment_code"].includes(t.mode)
  )
    return check(s, "FAILED", "invalid_target");
  if (s.audit?.failures?.length) return check(s, "FAILED", "probe_failed");
  if (p?.mutations > 0) return check(s, "FAILED", "external_mutation");
  if (
    !s.audit ||
    ![
      s.audit.access,
      s.audit.effective,
      s.audit.members,
      s.audit.delegates,
      s.audit.vars,
      s.audit.history,
      s.audit.failures,
      s.resources,
      s.operations,
      s.conflicts,
      s.grants,
      s.current?.credentialRefs,
    ].every(Array.isArray) ||
    !s.runtime ||
    !s.repository ||
    !s.current ||
    !uuid.test(s.teamId) ||
    !digestPattern.test(s.sourceRevision) ||
    !p ||
    p.mutations !== 0 ||
    !fresh(p.observedAt) ||
    ![p.entry, p.access, p.tasks].every((x) => digestPattern.test(x))
  )
    return check(s, "BLOCKED", "evidence_missing");
  if (!api || api.state === "block" || !("appIds" in api) || api.appId !== s.appId)
    return check(s, "BLOCKED", "api_unverified");
  const decision = classify(s);
  if (decision.disposition !== "ready") return check(s, "BLOCKED", "source_unready");
  const changes = before ? discrepancies(fingerprint(s), before) : [];
  if (t.mode === "environment_code") {
    const n = p.native;
    if (
      !n ||
      typeof n.businessOperation !== "string" ||
      !digestPattern.test(n.businessOperation) ||
      !uuid.test(n.initialId) ||
      n.initialId !== t.initialId ||
      n.code !== t.code ||
      !/^e-[0-9a-hjkmnp-tv-z]{12}$/.test(t.code) ||
      n.sourceRevision !== s.sourceRevision ||
      n.targetRevision !== t.targetRevision ||
      (initialId !== undefined && initialId !== t.initialId) ||
      t.count !== 1 ||
      t.multi !== false ||
      t.revision !== "creation-v1" ||
      t.phase !== "active" ||
      t.lifecycle !== "active" ||
      t.defaultId !== t.initialId ||
      t.workId !== t.initialId ||
      t.cutover !== 0 ||
      !Number.isSafeInteger(t.generation) ||
      t.generation < 0
    )
      return check(s, "FAILED", "native_unverified");
  } else if (initialId !== undefined) changes.push(...targetChanges(s, initialId));
  if (changes.length) return check(s, "FAILED", "drift", changes);
  if (requireStaged && (api.state !== "ready" || !fresh(api.observedAt) || !api.staged))
    return check(s, "BLOCKED", "api_unstaged");
  return {
    appId: s.appId,
    status: decision.warnings.length ? "PASS_WITH_WARNINGS" : "PASS",
    reasonCodes: decision.warnings,
    changedFields: [],
  };
}

export function compare(before: Snapshot, after: Snapshot, initialId: string): Check {
  if (!before || !after || before === after || !uuid.test(initialId))
    return check(after, "FAILED", "invalid_comparison");
  const baseline = reconcile(null, before, undefined, false);
  if (!baseline.status.startsWith("PASS")) return baseline;
  return reconcile(fingerprint(before), after, initialId);
}
