import { isInternalApiVariable } from '../app-api/internal-variables.js';
import { isDeepStrictEqual } from "node:util";
import type { FcVersions, VersionConfig } from "../app-platform/aliyun/versions.js";
import type { FcTarget, VersionRef } from "./fc-state.js";
import type { OperationFence } from "./operations.js";

export type EntryPlan = {
  mode: "adopt" | "first" | "stable";
  target: FcTarget;
  versionId: string | null;
  config: VersionConfig;
  checksum: string;
  minInstances: 0 | 1;
  endpoint: string | null;
  triggerId: string | null;
  login: "platform" | "none";
  /** Digest of gateway domains, paths, login scope, audience and rules. */
  routingDigest: string;
};
type Trigger = { endpoint: string; triggerId: string; qualifier: "stable" | "LATEST"; policyDigest: string };
export interface StableEntry {
  inspect(target: FcTarget): Promise<{ trigger: Trigger | null; latest: number; stable: number | null }>;
  verify(plan: EntryPlan, versionId: string): Promise<void>;
  scale(target: FcTarget, min: number): Promise<void>;
  attach(target: FcTarget, create: boolean): Promise<void>;
}
export type Step = "publish" | "alias" | "scale" | "create" | "update" | "verified";
export type Evidence = Omit<EntryPlan, "config"> & { policyDigest: string | null };
type Dependencies = {
  initialBaseline?: boolean;
  entry: StableEntry;
  versions: Pick<FcVersions, "readStable" | "switchStable" | "publish">;
  /** Read under the original operation fence. Server-side admission only. */
  load(fence: OperationFence, target: FcTarget): Promise<EntryPlan>;
  /** M2 must reject duplicate write reservations, including after a crash.
   * Never release an unresolved operation on an exception from this module. */
  checkpoint(fence: OperationFence, step: Step, evidence: Evidence): Promise<void>;
};

function check(value: unknown): asserts value {
  if (!value) throw Error("fc_entry_unverified");
}

// Normalize SDK model prototypes and equivalent optional fields identically
// for individual version verification and cross-version rollback checks.
export function normalizedVersionConfig(v: VersionConfig): Required<VersionConfig> {
  return structuredClone({
    runtime: v.runtime, handler: v.handler, environmentVariables: v.environmentVariables,
    internetAccess: v.internetAccess, role: v.role ?? "", layers: v.layers ?? [],
    cpu: v.cpu, memorySize: v.memorySize, timeout: v.timeout, diskSize: v.diskSize,
    vpcConfig: v.vpcConfig ?? null, logConfig: v.logConfig ?? null, customRuntimeConfig: v.customRuntimeConfig ?? null,
  });
}

export function sameExecutionConfig(selected: VersionConfig, live: VersionConfig) {
  // T3 independently authenticates every variable except TEAMCLU_DEPLOY_MARKER
  // against the fresh desired environment for each numeric version.
  const execution = (v: VersionConfig) => normalizedVersionConfig({ ...v, environmentVariables: undefined });
  return isDeepStrictEqual(execution(selected), execution(live));
}

/** Rollback must validate the numeric version before any Alias write. */
export function assertFcVersionConfig(config: VersionConfig, target: FcTarget, initialBaseline = false) {
  check(config?.runtime && config.runtime !== "custom-container" && config.handler &&
    config.memorySize > 0 && config.cpu > 0 && config.timeout > 0 && config.diskSize > 0 &&
    typeof config.internetAccess === "boolean" &&
    config.environmentVariables?.TEAMCLU_APP_ID === target.appId &&
    // Pre-B1 deployments omitted this key. Never patch the observed bytes or
    // accept a conflicting marker, even when adopting the initial environment.
    (config.environmentVariables.TEAMCLU_APP_ENVIRONMENT_ID === target.environmentId ||
      (initialBaseline && !Object.hasOwn(config.environmentVariables, "TEAMCLU_APP_ENVIRONMENT_ID"))) &&
    typeof config.environmentVariables.TEAMCLU_DEPLOY_MARKER === "string" &&
    config.environmentVariables.TEAMCLU_DEPLOY_MARKER.trim() &&
    Object.entries(config.environmentVariables).every(([key, value]) =>
      !isInternalApiVariable(key) && typeof value === "string"));
}

export function createFcAdoption({ entry, versions, load, checkpoint, initialBaseline }: Dependencies) {
  async function preflight(plan: EntryPlan, target: FcTarget, candidate?: VersionRef) {
    const { mode, config, minInstances, login, routingDigest } = plan;
    const first = mode === "first", existing = mode === "stable";
    check(target.appId && target.environmentId && target.functionName && target.accountId &&
      Object.keys(target).length === 6 && isDeepStrictEqual(plan.target, target) && (first || existing || mode === "adopt") &&
      (login === "platform" || login === "none") && /^[a-f0-9]{64}$/.test(routingDigest) &&
      (minInstances === 0 || minInstances === 1));
    assertFcVersionConfig(config, target, mode === "adopt" && initialBaseline);
    check(first ? candidate && plan.endpoint === null && plan.triggerId === null : plan.endpoint && plan.triggerId);
    check(mode === "adopt" ? !candidate && plan.versionId === null :
      typeof plan.versionId === "string" && /^[1-9]\d*$/.test(plan.versionId) &&
      (!candidate || candidate.versionId === plan.versionId));

    const before = await entry.inspect(target);
    const original = before.trigger;
    check(first ? !original : original && original.endpoint === plan.endpoint && original.triggerId === plan.triggerId &&
      original.qualifier === (existing ? "stable" : "LATEST"));
    if (mode === "adopt") check(before.latest === minInstances);
    if (!existing) check(before.stable === null && await versions.readStable(target) === null);
    if (mode === "adopt") await entry.verify(plan, "LATEST");
    return before;
  }

  async function prepare(fence: OperationFence, target: FcTarget, candidate?: VersionRef): Promise<VersionRef> {
    check(fence?.appId === target.appId && fence.environmentId === target.environmentId &&
      fence.operationId && typeof fence.generation === "string" && /^[1-9]\d*$/.test(fence.generation));
    const plan = await load(fence, target);
    const before = await preflight(plan, target, candidate);
    const original = before.trigger;
    const { mode, minInstances, login, routingDigest } = plan;
    const first = mode === "first", existing = mode === "stable";
    let versionId = plan.versionId;
    async function record(step: Step, trigger = original) {
      check(isDeepStrictEqual(plan, await load(fence, target)));
      await checkpoint(fence, step, { mode, target, versionId, checksum: plan.checksum, minInstances,
        login, routingDigest, triggerId: trigger?.triggerId ?? null, endpoint: trigger?.endpoint ?? null,
        policyDigest: trigger?.policyDigest ?? null });
    }

    if (mode === "adopt") {
      await record("publish");
      const pinned = await versions.publish(target, fence.operationId, plan.checksum);
      check(isDeepStrictEqual(pinned.target, target));
      versionId = pinned.versionId;
    }
    check(typeof versionId === "string" && /^[1-9]\d*$/.test(versionId));
    await entry.verify(plan, versionId);
    async function verifyAlias() {
      const alias = await versions.readStable(target);
      check(alias?.primary === versionId && alias.weighted.length === 0);
    }
    if (!existing) {
      await record("alias");
      await versions.switchStable(target, { operationId: fence.operationId, from: null, to: versionId });
      await verifyAlias();
      if (minInstances) {
        await record("scale");
        await entry.scale(target, minInstances);
      }
      const ready = await entry.inspect(target);
      check((ready.stable ?? 0) === minInstances && ready.latest === before.latest &&
        isDeepStrictEqual(ready.trigger, original));
      if (!first) await entry.verify(plan, "LATEST");
      await verifyAlias();
      await record(first ? "create" : "update");
      await entry.attach(target, first);
    }
    const after = await entry.inspect(target);
    const t = after.trigger;
    check(t?.qualifier === "stable" && (after.stable ?? 0) === minInstances && after.latest === before.latest &&
      (first || isDeepStrictEqual(t, { ...original, qualifier: "stable" })));
    await verifyAlias();
    await record("verified", t);
    return { target, versionId };
  }
  return {
    async preflightAdoption(plan: EntryPlan): Promise<void> {
      check(plan.mode === "adopt");
      await preflight(plan, plan.target);
    },
    adoptStable: (fence: OperationFence, target: FcTarget) => prepare(fence, target),
    async ensureStableEntry(fence: OperationFence, ref: VersionRef): Promise<void> {
      await prepare(fence, ref.target, ref);
    },
  };
}
