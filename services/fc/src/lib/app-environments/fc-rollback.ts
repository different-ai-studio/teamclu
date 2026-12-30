import { isDeepStrictEqual } from "node:util";
import { lifecycleRpc } from "../app-lifecycle.js";
import { ApiError } from "../http-utils.js";
import { usesPrivateFcOrigin } from "../apps-origin-auth.js";
import type { AppTarget, EnvironmentRollbackConfirmation, EnvironmentRollbackPreview,
  EnvironmentRollbackRepository, ReleaseManifest } from "../repository-contract.js";
import type { FcVersions } from "../app-platform/aliyun/versions.js";
import { isBindingRevision } from "./access.js";
import { compareEvidence, FcConfigChanged, sameRuntimeVariables, type FcEvidence } from "./fc-evidence.js";
import { finalizeRequestHash } from "./fence.js";
import { sameExecutionConfig, type EntryPlan, type Evidence, type StableEntry } from "./fc-adopt.js";
import { aliasCheckpoints, createFcSwitch, type SwitchReceipt } from "./fc-switch.js";
import { createFcReconciler } from "./fc-reconcile.js";
import { uuid } from "./inventory.js";
import { environmentOperations, type OperationFence } from "./operations.js";
import { environmentUnavailable } from "./resolve.js";

type Deployment = {
  generation: string; target: Evidence["target"]; versionId: string; servingVersionId: string; targetDeploymentId: string;
  servingDeploymentId: string; status: string; source: string; evidence: FcEvidence; entry: Evidence; artifactDigest: string;
};
type Snapshot = {
  generation: string; bindingRevision: string; servingId: string; blocked: string | null;
  fence: OperationFence | null; replay: boolean; receipt?: SwitchReceipt; cancelled?: boolean;
  failed?: boolean; reserved?: boolean; rejectionDigest?: string | null;
  selected: Deployment; live: Deployment; manifests: Record<string, ReleaseManifest>;
  variables: unknown[]; app: Record<string, any>;
};
type Resolved = {
  entry: StableEntry; versions: FcVersions; plan: EntryPlan; liveConfig: EntryPlan["config"];
  desired: Record<string, string>;
  capture(row: Deployment): Promise<FcEvidence>;
};
type Service = {
  getCurrentUser(): Promise<any>;
  serviceRoleClient(purpose: string): Promise<any>;
  resolve(snapshot: Snapshot, admin: any, target: AppTarget): Promise<Resolved>;
};

function stale(): never {
  throw new ApiError(409, "rollback_preview_stale", "Review the deployment again or ask an Agent to assist");
}
function unknown(): never {
  throw new ApiError(409, "provider_outcome_unknown", "Retry only the same rollback request");
}
function check(ok: unknown): asserts ok {
  if (!ok) stale();
}

export function makeRollbackRepo(service: Service): EnvironmentRollbackRepository {
  async function run(scope: AppTarget, deploymentId: string, confirmation?: EnvironmentRollbackConfirmation) {
    const { appId, appEnvironmentId: environmentId } = scope;
    const site = { appId, environmentId, mode: "active" as const };
    const enabled = () => usesPrivateFcOrigin();
    const identity = await service.getCurrentUser();
    const userId = identity?.data?.user?.id;
    if (identity?.error || !userId) throw new ApiError(401, "unauthorized", "Verified user required");
    if (!enabled()) throw new ApiError(404, "not_found", "Rollback unavailable");
    const admin = await service.serviceRoleClient("verify environment rollback");
    const ops = environmentOperations(admin, userId, site);
    const requestHash = finalizeRequestHash({ userId, scope, deploymentId, confirmation });
    async function read(action = "read", proof?: { fence: OperationFence; markerDigest: string }): Promise<Snapshot> {
      check(enabled());
      try {
        return await lifecycleRpc(admin, "fc_rollback", {
          p_user: userId, p_app: appId, p_environment: environmentId, p_deployment: deploymentId,
          p_action: action, p_request: confirmation ? { ...confirmation, requestHash, ...proof } : null,
        });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (action === "begin") unknown();
        environmentUnavailable();
      }
    }
    function receipt(s: Snapshot) {
      const r = s.receipt, f = s.fence;
      check(confirmation && r && f && f.appId === appId && f.environmentId === environmentId &&
        uuid.test(r.operationId) && r.operationId === f.operationId && r.generation === f.generation &&
        isBindingRevision(r.generation) && BigInt(r.generation) === BigInt(confirmation.expectedGeneration) + 1n &&
        r.servingDeploymentId === deploymentId && r.to !== r.from && typeof r.observedAt === "string" &&
        Number.isFinite(Date.parse(r.observedAt)) && [r.from, r.to].every(v => typeof v === "string" && /^[1-9]\d*$/.test(v)));
      const { operationId, generation, from, to, observedAt, servingDeploymentId } = r;
      return { operationId, generation, from, to, observedAt, servingDeploymentId };
    }
    async function review(s: Snapshot, fence?: OperationFence | null, switched = false) {
      const { selected, live, servingId, bindingRevision, generation } = s;
      check(isBindingRevision(generation) && isBindingRevision(bindingRevision) && uuid.test(servingId));
      if (fence) check(confirmation && fence.appId === appId && fence.environmentId === environmentId &&
        uuid.test(fence.operationId) && isDeepStrictEqual(fence, s.fence) && fence.generation === generation &&
        fence.attemptId === null && fence.token === null && BigInt(generation) === BigInt(confirmation.expectedGeneration) + 1n);
      const expectedGeneration = fence ? confirmation!.expectedGeneration : generation;
      const reasons = new Set<string>();
      let resolved: Resolved | undefined;
      if (s.blocked) {
        reasons.add(["serving", "protected_environment", "busy", "config_changed", "version_unavailable"].includes(s.blocked)
          ? s.blocked : "missing_evidence");
      } else try {
        check(selected.status === "retained" && selected.targetDeploymentId === deploymentId &&
          live.status === "serving" && live.targetDeploymentId === servingId && selected.versionId !== live.versionId);
        for (const row of [selected, live]) {
          check(row.source === "deploy" && row.target.appId === appId && row.target.environmentId === environmentId &&
            row.servingDeploymentId === servingId && row.servingVersionId === live.versionId &&
            row.evidence.attemptId === row.targetDeploymentId && row.evidence.versionId === row.versionId &&
            row.artifactDigest === row.evidence.artifactDigest && row.entry.versionId === row.versionId &&
            [row.target, row.evidence.target, row.entry.target].every(t => isDeepStrictEqual(t, live.target)));
        }
        resolved = await service.resolve(s, admin, scope);
        const { plan, versions, entry, capture } = resolved;
        if (!sameExecutionConfig(plan.config, resolved.liveConfig) ||
            !sameRuntimeVariables(plan.target, plan.config.environmentVariables, resolved.desired) ||
            !sameRuntimeVariables(plan.target, resolved.liveConfig.environmentVariables, resolved.desired))
          reasons.add("config_changed");
        const observed = await entry.inspect(plan.target);
        check(isDeepStrictEqual(plan.target, selected.target) && plan.versionId === selected.versionId && plan.mode === "stable" &&
          observed.trigger?.qualifier === "stable" && observed.trigger.triggerId === plan.triggerId &&
          observed.trigger.endpoint === plan.endpoint && (observed.stable ?? 0) === plan.minInstances);
        for (const row of [selected, live]) {
          const e = row.entry;
          check(e.triggerId === plan.triggerId && e.endpoint === plan.endpoint && e.policyDigest === observed.trigger.policyDigest &&
            e.routingDigest === plan.routingDigest && e.login === plan.login && e.minInstances === plan.minInstances);
        }
        check(plan.checksum === selected.entry.checksum);
        const current = await capture(live), candidate = await capture(selected);
        for (const why of [...compareEvidence(live.evidence, current), ...compareEvidence(selected.evidence, candidate),
          ...compareEvidence(candidate, current)]) reasons.add(why);
        const alias = await versions.readStable(plan.target);
        if (alias?.primary !== (switched ? selected.versionId : live.versionId) || alias.weighted.length) reasons.add("alias_changed");
      } catch (error) { reasons.add(error instanceof FcConfigChanged ? "config_changed" : "missing_evidence"); }
      const reasonCodes = [...reasons];
      const preview: EnvironmentRollbackPreview = {
        allowed: !reasonCodes.length, reasonCodes, expectedGeneration, expectedServingId: servingId,
        previewDigest: finalizeRequestHash({ userId, scope, deploymentId, expectedGeneration, servingId, bindingRevision,
          selected: selected && { ...selected, generation: expectedGeneration },
          live: live && { ...live, generation: expectedGeneration }, reasonCodes }),
        ...(reasonCodes.length && { recommendation: "ask_agent" as const }),
      };
      if (confirmation) check(preview.allowed && resolved && confirmation.expectedGeneration === expectedGeneration &&
        confirmation.expectedServingId === servingId && confirmation.previewDigest === preview.previewDigest);
      return { preview, resolved };
    }

    function terminal(s: Snapshot): never {
      const f = s.fence;
      if (!confirmation || !f || f.appId !== appId || f.environmentId !== environmentId ||
          !uuid.test(f.operationId) || f.token !== null || f.attemptId !== null || !isBindingRevision(f.generation) ||
          BigInt(f.generation) !== BigInt(confirmation.expectedGeneration) + 1n ||
          (s.failed === true) === (s.cancelled === true)) unknown();
      throw new ApiError(409, s.failed ? "rollback_not_written" : "rollback_cancelled",
        "Rollback did not switch the alias. Review deployment history before starting another request.");
    }

    const first = await read();
    if (!first) environmentUnavailable();
    if (first.failed || first.cancelled) terminal(first);
    if (first.receipt) return receipt(first);
    if (!confirmation) return (await review(first)).preview;
    if (!first.replay) await review(first);
    const owned = first.replay ? first : await read("begin");
    if (!owned) unknown();
    if (owned.failed || owned.cancelled) terminal(owned);
    if (owned.receipt) return receipt(owned);
    const f = owned.fence;
    if (!f) stale();
    const { selected, live } = owned;
    // The database serializes cancellation with alias reservation. A lost
    // begin ACK never authorizes another worker to issue the provider write.
    async function settle(snapshot: Snapshot): Promise<never> {
      let result: Snapshot;
      try {
        if (snapshot.failed || snapshot.cancelled) result = snapshot;
        else if (snapshot.reserved === false) result = await read("cancel");
        else {
          const markerDigest = snapshot.rejectionDigest;
          if (!markerDigest || !/^[a-f0-9]{64}$/.test(markerDigest) || !f) unknown();
          // Read back the old stable target and its evidence before releasing
          // the fence. Even an explicit rejection alone is insufficient.
          await review(snapshot, f);
          result = await read("not_written", { fence: f, markerDigest });
        }
        if (!result || !isDeepStrictEqual(result.fence, f)) unknown();
      } catch { unknown(); }
      terminal(result);
    }
    if (owned.replay) {
      if (owned.reserved === false || owned.rejectionDigest) return settle(owned);
      // Never repeat a provider write. T7 requires both the original publisher
      // and the private Alias marker before it can complete a lost response.
      try {
        const { resolved } = await review(owned, f, true);
        const outcome = await createFcReconciler({
          ops, requestHash, versions: resolved!.versions, entry: resolved!.entry,
          authorize: async () => enabled(),
          async verify(intent) {
            check(intent.kind === "rollback" && intent.targetDeploymentId === deploymentId &&
              intent.from === live.versionId && intent.to === selected.versionId &&
              isDeepStrictEqual(intent.entry, { ...selected.entry, mode: "stable" }) &&
              isDeepStrictEqual(intent.evidence, selected.evidence));
            await review(await read(), f, true);
            return {};
          },
        }).reconcileFcOperation(f);
        if (outcome === "committed") return receipt(await read());
      } catch { /* keep the original operation locked */ }
      unknown();
    }
    let reserved = false;
    try {
      const { resolved } = await review(owned, f);
      const { entry, versions, plan } = resolved!;
      const result = await createFcSwitch({
        entry, versions, ...aliasCheckpoints(ops, requestHash),
        async load() {
          const fresh = await review(await read(), f, reserved);
          return fresh.resolved!.plan;
        },
        async step(fence, step, input) {
          check(enabled() && ["alias", "verified", "finish"].includes(step));
          const ack = await ops.fcSwitch(fence, step, { ...input, requestHash, targetDeploymentId: deploymentId, evidence: selected.evidence });
          if (step === "alias") reserved = true;
          if (step !== "finish") check(ack?.phase === step);
          return ack;
        },
      }).switchAndCommit(f, { operationId: f.operationId, from: live.versionId, to: selected.versionId }, plan.target);
      return receipt({ ...owned, receipt: result });
    } catch {
      let snapshot: Snapshot;
      try { snapshot = await read(); } catch { unknown(); }
      if (!snapshot || !isDeepStrictEqual(snapshot.fence, f)) unknown();
      if (snapshot.receipt) return receipt(snapshot);
      return settle(snapshot);
    }
  }
  return {
    previewEnvironmentRollback: (target, id) => run(target, id) as Promise<EnvironmentRollbackPreview>,
    rollbackEnvironmentDeployment: (target, id, input) => run(target, id, input) as Promise<SwitchReceipt>,
  };
}
