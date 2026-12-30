import { randomUUID } from "node:crypto";
import type { FcVersions } from "../app-platform/aliyun/versions.js";
import { AliasWriteOutcomeUnknownError } from "../app-platform/provider.js";
import { isDeepStrictEqual } from "node:util";
import { createFcAdoption, type EntryPlan, type Evidence, type Step } from "./fc-adopt.js";
import { type FcTarget, type SwitchIntent } from "./fc-state.js";
import { type EnvironmentOperations, type OperationFence } from "./operations.js";
import { unknownRelease } from "./deployment-release.js";

export type SwitchReceipt = SwitchIntent & {
  generation: string;
  observedAt: string;
  servingDeploymentId: string;
};

type Adapter = Omit<Parameters<typeof createFcAdoption>[0], "checkpoint">;
type Dependencies = Adapter & {
  aliasDispatch?(fence: OperationFence, step: "prepare" | "rejected", digest: string): Promise<void>;
  dispatched?(fence: OperationFence): Promise<void>;
  step(fence: OperationFence, step: Step | "finish", input: {entry?: Evidence; from: string | null; to?: string}): Promise<any>;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw unknownRelease();
}

/** Use the same checkpoints for deployment and rollback. The version's
 * publisher may differ; the Alias always belongs to the current operation. */
export function aliasCheckpoints(ops: Pick<EnvironmentOperations, "fcReconcile">, requestHash: string) {
  return {
    async aliasDispatch(f: OperationFence, action: "prepare" | "rejected", digest: string) {
      const saved = await ops.fcReconcile(f, action, requestHash, digest);
      check(saved?.operationId === f.operationId && saved.markerDigest === digest &&
        saved.rejected === (action === "rejected"));
    },
    async dispatched(f: OperationFence) {
      const ack = await ops.fcReconcile(f, "dispatched", requestHash);
      check(ack?.operationId === f.operationId && ack.dispatched === true);
    },
  };
}

export function createFcSwitch({ versions, entry, load, step, dispatched, aliasDispatch }: Dependencies) {
  async function execute(fence: OperationFence, target: FcTarget, intent: SwitchIntent): Promise<SwitchReceipt> {
    const plan = await load(fence, target);
    check(fence.appId === target.appId && fence.environmentId === target.environmentId &&
      isDeepStrictEqual(target, plan.target) && (intent.operationId === fence.operationId &&
        intent.to === plan.versionId && plan.mode === (intent.from === null ? "first" : "stable")));
    const from = intent.from;
    let verified: Evidence | undefined;
    async function checkpoint(f: OperationFence, name: Step, evidence: Evidence) {
      await step(f, name, { from, entry: evidence });
      if (name === "verified") verified = evidence;
    }
    const adoption = createFcAdoption({ versions, entry, load, checkpoint });
    const to = intent.to;
    if (from !== null) {
      const before = await entry.inspect(target);
      const alias = await versions.readStable(target);
      check(from !== to && /^[1-9]\d*$/.test(to) && alias?.primary === from && alias.weighted.length === 0 &&
        before.trigger?.qualifier === "stable" && before.trigger.endpoint === plan.endpoint &&
        before.trigger.triggerId === plan.triggerId && (before.stable ?? 0) === plan.minInstances);
      await entry.verify(plan, to);
      check(isDeepStrictEqual(plan, await load(fence, target)));
      const { mode, checksum, minInstances, endpoint, triggerId, login, routingDigest } = plan;
      await checkpoint(fence, "alias", { mode, target, versionId: to, checksum, minInstances, endpoint,
        triggerId, login, routingDigest, policyDigest: before.trigger.policyDigest });
      let ambiguous = false;
      let proof: { operationId: string; digest: string } | undefined;
      try {
        await versions.switchStable(target, intent, aliasDispatch && (async (action, digest) => {
          await aliasDispatch(fence, action, digest);
          if (action === "prepare") proof = { operationId: fence.operationId, digest };
        }));
      } catch (error) {
        if (!(error instanceof AliasWriteOutcomeUnknownError)) throw error;
        ambiguous = true;
      }
      check(!aliasDispatch || proof);
      await dispatched?.(fence);
      if (ambiguous || proof) {
        // A lost write response can be reconciled by reads, never by retrying the write.
        const current = await versions.readStable(target, proof);
        check(current?.primary === to && current.weighted.length === 0);
      }
    }
    // First publication creates the alias and trigger. A subsequent publication
    // only verifies the existing trigger, numeric version and alias here.
    await adoption.ensureStableEntry(fence, { target, versionId: to });
    check(verified?.versionId === to && verified.triggerId && verified.endpoint);
    const result = await step(fence, "finish", { from, to, entry: verified });
    check(result?.operationId === fence.operationId && result.generation === fence.generation &&
      result.from === from && result.to === to && Number.isFinite(Date.parse(result.observedAt)) &&
      result.servingDeploymentId && (!fence.attemptId || result.servingDeploymentId === fence.attemptId));
    return result;
  }
  return {
    switchAndCommit: (f: OperationFence, intent: SwitchIntent, target: FcTarget) => execute(f, target, intent),
  };
}

type BaselinePolicy = Pick<EntryPlan, "login" | "routingDigest" | "minInstances">;
type BaselineInput = {
  initialBaseline?: boolean;
  fence: OperationFence;
  bound: Pick<EntryPlan, "target" | "triggerId" | "endpoint">;
  policy: BaselinePolicy;
  deploymentId: string;
  entry: Adapter["entry"];
  versions(expected?: EntryPlan["config"]): Adapter["versions"] & Pick<FcVersions, "readLatestBaseline">;
  checkpoint(fence: OperationFence, step: Step, input: { publisherId: string; entry: Evidence }): Promise<any>;
};

/** Pin the old bytes under the pending B1 deploy, before any LATEST update.
 * The baseline and candidate have different publisher markers, but share a
 * single operation. Only the sanitized entry can leave this process. */
export async function protectLatest({ initialBaseline, fence, bound, policy, deploymentId, entry, versions, checkpoint }: BaselineInput) {
  const { target } = bound;
  check(fence.appId === target.appId && fence.environmentId === target.environmentId &&
    fence.attemptId && fence.token && deploymentId && deploymentId !== fence.attemptId);
  const latest = await versions().readLatestBaseline?.(target, initialBaseline);
  check(latest && /^[0-9]{1,20}$/.test(latest.checksum));
  const plan: EntryPlan = { ...bound, ...policy, mode: "adopt", versionId: null,
    checksum: latest.checksum, config: latest.config };
  const publisherId = randomUUID();
  let claimed;
  const provider = versions(plan.config);
  const adoption = createFcAdoption({
    initialBaseline, entry, versions: {
      readStable: (t, proof) => provider.readStable(t, proof),
      switchStable: (t, intent) => provider.switchStable(t, intent),
      publish: (t, _, crc) => provider.publish(t, publisherId, crc),
    },
    load: async () => plan,
    async checkpoint(f, step, evidence) {
      const result = await checkpoint(f, step, { publisherId, entry: evidence });
      if (step === "verified") claimed = result;
      else check(result?.phase === step);
    },
  });
  const ref = await adoption.adoptStable(fence, target);
  const candidate = claimed?.fcCandidate;
  check(candidate && isDeepStrictEqual(candidate, { ...policy, from: ref.versionId,
    servingDeploymentId: deploymentId, triggerId: bound.triggerId, endpoint: bound.endpoint }));
  return claimed;
}

/** Trusted projection of the latest succeeded switch joined to the serving
 * version, operation and original deployment. Never project a pending intent. */
export type ServingSelection = {
  environmentId: string;
  operationId: string;
  selectionGeneration: string;
  deploymentId: string;
  deploymentGeneration: string;
  releaseId: string;
  functionId: string;
  versionId: string;
  bindingRevision: string;
};
