// app-env-design: docs/verification/2026-12-27-application-environments-p0.md §§2–4
// and docs/superpowers/specs/2026-12-24-application-environments-design.md §4.1.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Config = {
  auth: "none" | "platform";
  policyRevision?: string;
  variablesRevision: string | null;
  credentialRefs?: readonly string[];
};

/** Full physical IDs and metadata only. Never include signed URLs, variable values or credentials. */
export type Resource = {
  kind: "function" | "trigger" | "domain" | "endpoint" | "log" | "image" | "artifact"
    | "storage" | "database" | "schema" | "role" | "cron" | "repository";
  id: string;
  account?: string;
  region?: string;
  version?: string;
  prefix?: string;
  login?: boolean;
  permissions?: readonly string[];
};

export type Snapshot = {
  deployment: "dev" | "prod";
  appId: string;
  orgId: string;
  sourceRevision: string;
  profile: string | null;
  resources: readonly Resource[];
  status: "live" | "deploy_error" | "uninstalled" | null;
  provision: "ready" | "error" | "repo_created" | "pending";
  /** Last successful deployment, retained even after uninstall. */
  historical: {
    id: string;
    revision: { kind: "git" | "sha256"; value: string } | null;
    config: Config | null;
    recovery: "verified" | "retained_instance" | "missing";
  } | null;
  /** Verified entry point and deployment identity, independent of allocated names. */
  runtime: { state: "serving"; id: string } | { state: "absent" | "unknown" };
  latestAttempt: { id: string; result: "failed" | "success" | "pending" } | null;
  current: Config;
  repository:
    | { state: "verified"; defaultBranch: string | null; heads: Readonly<Record<string, string>> }
    | { state: "empty" | "local" | "unreadable" };
  /** Only outstanding operations and unresolved read barriers. */
  operations: readonly ("initialize" | "deploy" | "uninstall" | "delete" | "copy" | "lease"
    | "callback" | "publish" | "revision_changed" | "unknown")[];
  conflicts: readonly ("ownership" | "profile" | "auth" | "authorization" | "runtime" | "evidence")[];
  /** Intent and actual permissions can historically differ. Unexpected drift is a conflict. */
  grants: readonly {
    gatewayId: string;
    mappingsReady: boolean;
    intended: readonly string[];
    actual: readonly string[];
  }[];
};

export type Decision = {
  group: string;
  disposition: "ready" | "wait" | "block";
  servingId: string | null;
  attemptId: string | null;
  branch: string | null;
  warnings: string[];
};

function groupFor(s: Snapshot): string {
  switch (s.status) {
    case "live":
      if (!s.historical?.revision?.value.trim()) return "unversioned";
      return s.historical.revision.kind === "git" ? "G1" : "G2";
    case "deploy_error": return s.historical ? "G3" : "first_failed";
    case "uninstalled": return "G4";
    case null:
      if (s.provision !== "ready") return "G7";
      return s.resources.some(resource => resource.kind === "schema") ? "G5" : "G6";
    default: return "unsupported";
  }
}

function verifiedBranch(repo: Snapshot["repository"]): string | null {
  if (repo.state !== "verified") return null;
  for (const name of ["main", repo.defaultBranch]) {
    if (name && Object.hasOwn(repo.heads, name) && repo.heads[name]?.trim()) return name;
  }
  return null;
}

/** Ready permits shadow registration only. Replacement still requires recovery evidence. */
export function classify(s: Snapshot): Decision {
  const { historical, runtime, latestAttempt } = s;
  const group = groupFor(s);
  const branch = verifiedBranch(s.repository);
  const warnings: string[] = [...s.conflicts];
  const expectsService = s.status === "live" || group === "G3";
  const servingId = expectsService && runtime.state === "serving" && runtime.id === historical?.id
    ? runtime.id : null;

  if (!UUID_RE.test(s.orgId) || !UUID_RE.test(s.appId) || !s.sourceRevision?.trim() ||
      (historical && !historical.id?.trim()) || (latestAttempt && !latestAttempt.id?.trim()) ||
      group === "unsupported") {
    warnings.push("invalid_identity_or_status");
  }
  const contradictoryAttempt =
    (s.status === "deploy_error" && latestAttempt?.result === "success") ||
    (s.status === "live" && latestAttempt?.result === "failed") ||
    (latestAttempt?.result === "failed" && latestAttempt.id === historical?.id) ||
    (latestAttempt?.result === "success" && latestAttempt.id !== historical?.id);
  if ((runtime.state === "serving" && !servingId) ||
      (expectsService && (!historical?.id || runtime.state === "absent")) ||
      (s.status === null && historical) ||
      contradictoryAttempt) {
    warnings.push("runtime_conflict");
  }
  if (s.status === "deploy_error" && !latestAttempt) warnings.push("missing_attempt");
  const blocked = warnings.length > 0;

  warnings.push(...s.operations);
  if (runtime.state === "unknown") warnings.push("runtime_unknown");
  if (s.provision === "pending") warnings.push("initializing");
  if (latestAttempt?.result === "pending") warnings.push("attempt_pending");
  if (s.grants.some(grant => !grant.mappingsReady)) warnings.push("mapping_pending");
  const disposition = blocked ? "block" : warnings.length ? "wait" : "ready";

  if (!branch) warnings.push("branch_unverified");
  if (group === "G3") warnings.push("update_failed");
  if (group === "G7") warnings.push("initialization_incomplete");
  if (group === "unversioned") warnings.push("missing_revision");
  if (historical) {
    if (historical.recovery !== "verified") warnings.push("not_rebuildable");
    if (historical.recovery === "missing") warnings.push("replacement_blocked");
    const prior = historical.config;
    if (!prior) warnings.push("missing_deployment_config");
    else {
      if (prior.auth !== s.current.auth || prior.policyRevision !== s.current.policyRevision) warnings.push("auth_changed");
      if (prior.variablesRevision !== s.current.variablesRevision) warnings.push("variables_changed");
    }
  }
  return { group, disposition, servingId, attemptId: latestAttempt?.id ?? null, branch, warnings };
}
