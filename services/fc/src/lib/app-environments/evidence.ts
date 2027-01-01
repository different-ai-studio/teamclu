import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Snapshot, Resource } from "./classify.js";
import { type EvidenceReader, type InventorySnapshot, type Cursor, uuid } from "./inventory.js";
import { readCatalog, scanOrphans, placement, type Placement } from "./cloud-evidence.js";
import { auditRows, type RelatedRows } from "./audit.js";
import { readInventoryRepository } from "../app-platform/deps.js";
import type { RepositoryEvidence } from "./repository-evidence.js";

type Deployment = Snapshot["deployment"];
type Auth = "none" | "platform";
export type Receipt = {
  operation?: string;
  markerHash?: string;
  attempt: string;
  functionId: string;
  artifact: string;
  kind: string;
  revision: string | null;
};
export type Source = Cursor &
  RelatedRows & {
    revision: string;
    orgId: string;
    profile: string | null;
    status: string | null;
    provision: string;
    auth: Auth;
    priorAuth?: Auth;
    credentials: string[];
    variables: string | null;
    deployed?: string;
    policy?: string;

    receipts?: Receipt[];
    attempt?: string;
    grants: Snapshot["grants"];
    operations: Snapshot["operations"];
    cron: { id: string; enabled: boolean }[];
    region?: string;
    slug?: string;
    appCode?: string;
    codeDomain?: boolean;
    functionNamingMode?: "legacy" | "app_code" | "environment_code";
    environmentId?: string;
    environmentCode?: string;
    endpoint?: string;
    fcFunctionName?: string;
    customDomain?: string;
    verifiedAt?: string;
    runtime?: string;
    bucket?: string;
    type?: string;
    deployedType?: string;
    git?: string;
    artifact?: string;
    hosted?: boolean;
    remote?: string;
  };
type Adapters = {
  platform(id: string): Promise<Source>;
  placement(s: Source): Placement;
  cloud(
    s: Source,
    p: Placement,
    receipt?: Receipt,
  ): Promise<{ resources: Resource[]; runtime: Snapshot["runtime"] }>;
  storage(s: Source, p: Placement): Promise<Resource[]>;
  catalog(s: Source, p: Placement): Promise<Resource[]>;
  repository(s: Source): Promise<RepositoryEvidence>;
} & Pick<EvidenceReader, "page" | "orphans" | "count" | "orphanProof">;

function adapters(deployment: Deployment): Adapters {
  // Provisioned separately from the workload's credentials and new-app placement.
  const pins = JSON.parse(process.env.APP_INVENTORY_PINS || "{}")[deployment];
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!pins || !url || pins.platform !== url || !key || !pins.profiles?.default) throw Error();
  if (deployment !== "prod" && (pins.orphanProof ||
    Object.values<Placement>(pins.profiles).some(p => p.legacyBindings))) throw Error();
  // Each inventory pass creates a reader. Every sealed observation must
  // actually be checked in the selected profile before the pass may finish.
  const remaining = new Set<string>();
  for (const profile of Object.values<Placement>(pins.profiles)) {
    if (profile.legacyBindings === undefined) continue;
    const entries = Object.entries(profile.legacyBindings);
    if (!entries.length || !pins.orphanProof) throw Error("inventory_configuration_required");
    for (const [id, hash] of entries) {
      if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(hash) || remaining.has(id))
        throw Error("inventory_configuration_required");
      remaining.add(id);
    }
  }
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).schema("amux");
  return {
    async count() {
      const { count, error } = await client.from("apps").select("id", { count: "exact", head: true });
      if (error || count === null) throw Error("inventory_count_failed");
      return count;
    },
    async page(after) {
      let query = client
        .from("app_links")
        .select("teamId:team_id,appId:app_id")
        .order("team_id")
        .order("app_id")
        .limit(100);
      if (after)
        query = query.or(
          "team_id.gt." +
            after.teamId +
            ",and(team_id.eq." +
            after.teamId +
            ",app_id.gt." +
            after.appId +
            ")",
        );
      const { data, error } = await query;
      if (error || !data) throw Error("inventory_page_failed");
      return data;
    },
    async platform(id) {
      const { data, error } = await client.rpc("app_environment_inventory", { p_app_id: id });
      if (error || !data) throw Error("inventory_source_unavailable");
      if (data.functionNamingMode === "environment_code") {
        const target = await client.rpc("app_environment_audit", { p_app_id: id });
        if (
          target.error ||
          target.data?.appId !== id ||
          target.data.mode !== "environment_code" ||
          !uuid.test(target.data.initialId) ||
          target.data.revision !== "creation-v1"
        )
          throw Error();
        return { ...data, environmentId: target.data.initialId, environmentCode: target.data.code };
      }
      return data;
    },
    placement: (s) => placement(pins, s.profile),
    async cloud(s, p, receipt) {
      const result = await p.driver.compute({ ...s, tenantId: s.teamId }, receipt);
      const id = createHash("sha256").update(s.appId).digest("hex");
      if (p.legacyBindings?.[id] && result.runtime.state === "serving" && result.runtime.adopted)
        remaining.delete(id);
      return result;
    },
    storage: (s, p) => p.driver.storage(s),
    catalog: readCatalog,
    repository: readInventoryRepository,
    orphanProof: pins.orphanProof,
    orphans(known) {
      if (remaining.size) throw Error("inventory_legacy_binding_missing");
      return scanOrphans(pins, known);
    },
  };
}

function revision(s: Source): Snapshot["historical"]["revision"] {
  const ref = s.artifact || s.git;
  if (/^sha256:[a-f0-9]{64}$/.test(ref)) return { kind: "sha256", value: ref };
  if (/^[a-f0-9]{40}$/.test(ref)) return { kind: "git", value: ref };
  return null;
}

function assemble(s: Source, deployment: Deployment, p?: Placement) {
  const operations = [...s.operations],
    conflicts: Snapshot["conflicts"][number][] = [];
  const resources: Resource[] = s.cron.map((c) => ({
    kind: "cron",
    id: c.id,
    version: c.enabled ? "enabled" : "disabled",
  }));
  if (s.history.some((row) => row.archive && !uuid.test(row.archive))) conflicts.push("evidence");
  const pending = ["awaiting_build", "building", "deploying", "uninstalling"].includes(s.status);
  const status = pending || s.status === "not_deployed" ? null : (s.status as Snapshot["status"]);
  if (pending && !operations.length) operations.push("unknown");
  const provision = s.provision === "seeding" ? "pending" : (s.provision as Snapshot["provision"]);
  if (!["ready", "pending", "error", "repo_created"].includes(provision)) conflicts.push("evidence");
  if (!["none", "platform"].includes(s.auth) || (s.priorAuth && !["none", "platform"].includes(s.priorAuth)))
    conflicts.push("auth");
  if (!p || (s.region && p.region !== s.region)) conflicts.push("profile");
  const last = s.history.filter((h) => h.kind === "deploy").at(-1);
  // finish_app_lifecycle also runs on deployment failure. Only an independently
  // matched receipt may establish what is serving after an unsuccessful update.
  const rev = revision(s);
  const pinned = p?.history?.[s.appId];
  // A contradictory receipt is never equivalent to missing evidence.
  const current = last ? s.receipts?.filter((r) => r.operation === last.id) ?? [] : [];
  if (current.length > 1) conflicts.push("runtime");
  const recorded = current[0];
  if (recorded && pinned && (
    recorded.attempt !== pinned.attempt || recorded.functionId !== pinned.functionId ||
    recorded.revision !== pinned.revision || recorded.artifact !== pinned.artifact ||
    recorded.kind !== pinned.kind || (pinned.operation && pinned.operation !== recorded.operation) ||
    (pinned.markerHash && recorded.markerHash && pinned.markerHash !== recorded.markerHash)
  )) conflicts.push("runtime");
  const receipt = recorded ? { ...recorded, markerHash: recorded.markerHash ?? pinned?.markerHash } : pinned;
  if (receipt && (receipt.revision !== (rev?.value ?? null) || !uuid.test(receipt.attempt)))
    conflicts.push("runtime");
  const hadService =
    status === "live" ||
    status === "uninstalled" ||
    (status === "deploy_error" && !!(s.endpoint || s.deployed || s.priorAuth || receipt));
  const archive = uuid.test(last?.archive) ? last.archive : null;
  const id = receipt?.attempt || (status === "live" || status === "uninstalled" ? archive || last?.id : null);
  if (hadService && !uuid.test(id) && !(status === "live" && !receipt && !id)) conflicts.push("evidence");
  if (s.artifact && !rev) conflicts.push("evidence");
  const failed = archive || s.attempt || last?.id;
  // env_deployed_at is a watermark, not the revision of an env row. Keep
  // a later draft pending without inventing its previous variable values.
  const priorVariables =
    s.deployed && (!s.variables || Date.parse(s.variables) <= Date.parse(s.deployed))
      ? s.variables
      : (s.deployed ?? null);
  const priorConfig = s.priorAuth ? { auth: s.priorAuth, variablesRevision: priorVariables } : null;
  const snapshot: InventorySnapshot & { teamId: string; audit: ReturnType<typeof auditRows> } = {
    audit: auditRows(s),
    appId: s.appId,
    teamId: s.teamId,
    orgId: s.orgId,
    deployment,
    sourceRevision: s.revision,
    profile: s.profile,
    provision,
    status,
    resources,
    operations,
    conflicts,
    grants: s.grants,
    repository: { state: "unreadable" },
    current: {
      auth: s.auth,
      variablesRevision: s.variables,
      policyRevision: s.policy,
      credentialRefs: s.credentials,
    },
    runtime: { state: "unknown" },
    historical:
      hadService && id
        ? {
            id,
            revision: rev,
            recovery: "missing",
            config: priorConfig,
          }
        : null,
    latestAttempt:
      status === "deploy_error" && failed
        ? { id: failed, result: "failed" }
        : status === "live" && id
          ? { id, result: "success" }
          : null,
  };
  return { snapshot, receipt, operations, conflicts, resources, priorConfig };
}

export function buildReader(deployment: Deployment, providers?: Adapters): EvidenceReader {
  let ops: Adapters;
  try {
    ops = providers ?? adapters(deployment);
  } catch {
    throw Error("inventory_configuration_required");
  }
  return {
    count: ops.count,
    page: ops.page,
    orphanProof: ops.orphanProof,
    orphans: ops.orphans,
    async read(appId) {
      if (!uuid.test(appId)) throw Error("inventory_invalid_id");
      const s = await ops.platform(appId);
      if (
        s.appId !== appId ||
        !uuid.test(s.teamId) ||
        !uuid.test(s.orgId) ||
        !/^[a-f0-9]{64}$/.test(s.revision)
      )
        throw Error("inventory_source_invalid");
      let p: Placement;
      try {
        p = ops.placement(s);
      } catch {
        /* do not fall back */
      }
      const { snapshot, receipt, operations, conflicts, resources, priorConfig } = assemble(s, deployment, p);
      if (s.functionNamingMode === "environment_code") {
        snapshot.native = { initialId: s.environmentId, code: s.environmentCode };
      }
      const { audit } = snapshot;
      if (!p || conflicts.includes("profile")) {
        audit.failures.push("profile");
        return snapshot;
      }
      const [cloud, storage, catalog, repo] = await Promise.allSettled([
        Promise.resolve().then(() => ops.cloud(s, p, receipt)),
        Promise.resolve().then(() => ops.storage(s, p)),
        Promise.resolve().then(() => ops.catalog(s, p)),
        Promise.resolve().then(() => ops.repository(s)),
      ]);
      if (cloud.status === "fulfilled") {
        if (cloud.value.runtime.state === "absent" && s.endpoint) conflicts.push("runtime");
        snapshot.runtime = cloud.value.runtime;
        resources.push(...cloud.value.resources);
        if (snapshot.runtime.state === "serving" && snapshot.runtime.adopted) {
          // A scoped observation is not the Git revision or the last release attempt.
          snapshot.historical = {
            id: snapshot.runtime.id,
            revision: null,
            config: priorConfig,
            recovery: "retained_instance",
          };
          snapshot.latestAttempt = null;
        }
        if (snapshot.historical && snapshot.runtime.state === "serving")
          snapshot.historical.recovery = "retained_instance";
      } else audit.failures.push("compute");
      if (storage.status === "fulfilled") resources.push(...storage.value);
      else audit.failures.push("storage");
      if (catalog.status === "fulfilled") resources.push(...catalog.value);
      else audit.failures.push("catalog");
      if (repo.status === "fulfilled") {
        snapshot.repository = repo.value;
        audit.repository = repo.value.reason ?? repo.value.state;
        if (
          repo.value.reason &&
          ["forbidden", "timeout", "server", "transport", "invalid_response"].includes(repo.value.reason)
        )
          audit.failures.push("repository");
      } else audit.failures.push("repository");
      if (audit.failures.length) conflicts.push("evidence");
      if (
        resources.some(
          (r) => r.kind !== "cron" && (r.account !== p.account || r.region !== p.region || !r.id),
        )
      )
        conflicts.push("ownership");
      const after = await ops.platform(appId);
      if (after.appId !== appId || after.revision !== s.revision) operations.push("revision_changed");
      return snapshot;
    },
  };
}
