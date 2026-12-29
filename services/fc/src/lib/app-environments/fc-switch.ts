import { AliasWriteOutcomeUnknownError } from "../app-platform/provider.js";
import { resolveAppPlatform } from "../app-platform/index.js";
import { infraEnv } from "../app-platform/infra.js";
import { isHostedRepositoryId } from "../app-platform/deps.js";
import { fcGatewayPolicy } from "../apps-vanity.js";
import { readAppsOriginAuthConfig, usesPrivateFcOrigin } from "../apps-origin-auth.js";
import { existingFcEntry, resourceTarget } from "./resources.js";
import { runtimeEntry } from "./runtime-auth.js";
import { isDeepStrictEqual } from "node:util";
import { createFcAdoption, type EntryPlan, type Evidence, type Step } from "./fc-adopt.js";
import { fcEnabled, type FcTarget, type SwitchIntent } from "./fc-state.js";
import { environmentOperations, type EnvironmentOperations, type OperationFence } from "./operations.js";
import { unknownRelease } from "./deployment-release.js";
import { finalizeRequestHash } from "./fence.js";
import { environmentUnavailable } from "./resolve.js";

type Scope = Pick<OperationFence, "appId" | "environmentId">;
export { fcEnabled };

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
  async function execute(fence: OperationFence, target: FcTarget, intent: SwitchIntent | null): Promise<SwitchReceipt> {
    const plan = await load(fence, target);
    check(fence.appId === target.appId && fence.environmentId === target.environmentId &&
      isDeepStrictEqual(target, plan.target) && (intent ? intent.operationId === fence.operationId &&
        intent.to === plan.versionId && plan.mode === (intent.from === null ? "first" : "stable") : plan.mode === "adopt"));
    const from = intent?.from ?? null;
    let verified: Evidence | undefined;
    async function checkpoint(f: OperationFence, name: Step, evidence: Evidence) {
      await step(f, name, { from, entry: evidence });
      if (name === "verified") verified = evidence;
    }
    const adoption = createFcAdoption({ versions, entry, load, checkpoint });
    let to: string;
    if (!intent) {
      to = (await adoption.adoptStable(fence, target)).versionId;
    } else {
      to = intent.to;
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
    }
    check(verified?.versionId === to && verified.triggerId && verified.endpoint);
    const result = await step(fence, "finish", { from, to, entry: verified });
    check(result?.operationId === fence.operationId && result.generation === fence.generation &&
      result.from === from && result.to === to && Number.isFinite(Date.parse(result.observedAt)) &&
      result.servingDeploymentId && (!fence.attemptId || result.servingDeploymentId === fence.attemptId));
    return result;
  }
  return {
    switchAndCommit: (f: OperationFence, intent: SwitchIntent, target: FcTarget) => execute(f, target, intent),
    adoptAndCommit: (f: OperationFence, target: FcTarget) => execute(f, target, null),
  };
}

export type FcBaseline = {
  target: FcTarget; generation: string; triggerId: string; endpoint: string;
  bindingRevision: string;
  deploymentId: string; releaseId: string; repositoryId: string; checksum: string; config: EntryPlan["config"];
};

type AdoptionService = {
  admin: Parameters<typeof environmentOperations>[0];
  userId: string;
  /** Trusted deployment evidence only. Never infer this config from LATEST. */
  expected(scope: Scope, deploymentId: string): Promise<FcBaseline>;
};

/** Internal operator service. No public request can supply the target, plan,
 * credentials or provider identity. Missing historical proof blocks adoption. */
export async function adoptFcEntry(service: AdoptionService, scope: Scope, key: string, env = process.env) {
  const { appId, environmentId } = scope;
  if (!key?.trim() || !usesPrivateFcOrigin(env) || !fcEnabled(scope, "adopt", env) ||
      !env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS?.split(",").some(id => id.trim() === appId)) environmentUnavailable();
  const site = { appId, environmentId, mode: "active" as const };
  const ops = environmentOperations(service.admin, service.userId, site, { enabledKinds: ["adopt"] });
  async function snapshot(originalGeneration?: string) {
    const { projection } = await ops.read({});
    const r = await resourceTarget(site, null, service.admin, env);
    const row = await runtimeEntry(service.admin, appId, environmentId);
    if (!row?.multi || !r.currentDeploymentId || projection.fc_status !== "live" ||
        projection.fc_endpoint !== row.fc_endpoint || projection.runtime === "container" ||
        !["data_app", "static_web"].includes(projection.deployed_type)) environmentUnavailable();
    const bound = existingFcEntry(r, r.currentDeploymentId, row.fc_endpoint);
    const evidence = await service.expected(site, r.currentDeploymentId);
    if (evidence.deploymentId !== r.currentDeploymentId || !isHostedRepositoryId(evidence.repositoryId) ||
        evidence.generation !== (originalGeneration ?? String(r.generation)) ||
        !isDeepStrictEqual(evidence.target, bound.target) || evidence.triggerId !== bound.triggerId ||
        evidence.endpoint !== bound.endpoint ||
        !/^[0-9]{1,20}$/.test(evidence.checksum)) environmentUnavailable();
    const infra = infraEnv(r.infraProfile, env);
    const origin = { appId, slug: row.slug, appCode: row.app_code, functionNamingMode: r.functionNamingMode,
      environmentCode: r.environmentCode, ...(r.initial === false && { originEnvironmentId: environmentId }) };
    const plan: EntryPlan = {
      ...bound,
      ...fcGatewayPolicy({ ...origin, id: appId, environmentId, initialEnvironmentId: row.initial_environment_id,
        usesAppCodeDomain: row.uses_app_code_domain, orgId: row.org_id, authMode: row.auth_mode, authScope: row.auth_scope,
        authAudience: row.auth_audience, authRules: row.auth_rules, customDomain: row.custom_domain,
        customDomainVerifiedAt: row.custom_domain_verified_at }, infra),
      checksum: evidence.checksum, config: evidence.config, mode: "adopt", versionId: null,
      minInstances: projection.start_spec?.alwaysOn === true ? 1 : 0,
    };
    return { plan, r, infra, origin, bindingRevision: evidence.bindingRevision };
  }
  const { plan, r, infra, origin, bindingRevision } = await snapshot();
  const compute = resolveAppPlatform(r.infraProfile).platform?.compute;
  const entry = compute?.ops({ originAuth: readAppsOriginAuthConfig(infra) }).stableEntry?.(origin);
  const versions = compute?.fcVersions?.(plan.config);
  if (!entry || !versions) environmentUnavailable();
  const adapter = { entry, versions, async load(f: OperationFence) {
    const fresh = await snapshot(String(r.generation));
    check(fresh.r.currentDeploymentId === r.currentDeploymentId && String(fresh.r.generation) === f.generation &&
      isDeepStrictEqual(plan, fresh.plan) && fcEnabled(site, "adopt", env));
    return fresh.plan;
  } };
  await createFcAdoption({ ...adapter, checkpoint: async () => environmentUnavailable() }).preflightAdoption(plan);
  const generation = String(r.generation);
  const requestHash = finalizeRequestHash({ generation, bindingRevision, key, target: plan.target, checksum: plan.checksum,
    routingDigest: plan.routingDigest, triggerId: plan.triggerId });
  const fence = await ops.beginFcOperation(plan.target, "adopt", requestHash, generation, bindingRevision);
  const receipt = await createFcSwitch({
    ...adapter,
    step: (f, step, input) => ops.fcSwitch(f, step, { ...input, requestHash }),
  }).adoptAndCommit(fence, plan.target);
  check(receipt.servingDeploymentId === r.currentDeploymentId);
  return receipt;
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
