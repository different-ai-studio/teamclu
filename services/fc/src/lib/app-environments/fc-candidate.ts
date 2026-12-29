import type { EntryPlan, StableEntry } from "./fc-adopt.js";
import type { FunctionDeployEvidence } from "../app-platform/provider.js";
import { existingFcEntry, type ResourceTarget } from "./resources.js";
import { isDeepStrictEqual } from "node:util";
import type { FcVersions, VersionConfig } from "../app-platform/aliyun/versions.js";
import { releaseEvidenceAttempt, unknownRelease, type deploymentRelease } from "./deployment-release.js";
import { createFcEvidenceReader } from "./fc-evidence.js";
import type { FcTarget, VersionRef } from "./fc-state.js";
import type { EnvironmentOperations, OperationFence } from "./operations.js";

type Sealed = Pick<Awaited<ReturnType<ReturnType<typeof deploymentRelease>["seal"]>>,
  "manifest" | "releaseId" | "configRef" | "recovery">;
type Sources = {
  admin: Parameters<typeof createFcEvidenceReader>[0]["admin"];
  env: NodeJS.ProcessEnv;
  ops: Pick<EnvironmentOperations, "fcCandidate">;
  requestHash: string;
  release: Sealed;
  database: ResourceTarget["databasePin"];
};
type Candidate = Sources & {
  versions: Pick<FcVersions, "publish" | "readVersion">;
  desired: Record<string, string>;
  verify(ref: VersionRef): Promise<void>;
};

function check(value: unknown): asserts value {
  if (!value) throw unknownRelease();
}

export function createFcCandidate(s: Candidate) {
  return {
    async prepareCandidate(fence: OperationFence, target: FcTarget, releaseId: string): Promise<VersionRef> {
      const { release, requestHash, versions } = s;
      const { artifact } = release.manifest;
      const { attemptId } = fence;
      check(attemptId && target.appId === fence.appId && target.environmentId === fence.environmentId &&
        target.functionId && artifact.kind === "zip" && release.releaseId === releaseId &&
        /^[0-9a-f]{64}$/.test(requestHash));
      const input = { target, releaseId, requestHash, artifact };
      // M2 returns reserved ONLY for the insert winner. A pending row after
      // timeout cannot distinguish lost replies from unissued writes.
      const reservation = await s.ops.fcCandidate(fence, "reserve", input);
      if (reservation.state === "candidate") {
        check(typeof reservation.versionId === "string" && /^[1-9]\d*$/.test(reservation.versionId));
        return { target, versionId: reservation.versionId };
      }
      check(reservation.state === "reserved");
      const ref = await versions.publish(target, fence.operationId, artifact.crc64);
      check(isDeepStrictEqual(ref.target, target) && typeof ref.versionId === "string" && /^[1-9]\d*$/.test(ref.versionId));
      const bound = { ...input, versionId: ref.versionId };
      await s.ops.fcCandidate(fence, "bound", bound);
      await s.verify(ref);
      const reader = createFcEvidenceReader({
        admin: s.admin, env: s.env, readVersion: versions.readVersion,
        readAttempt: async () => releaseEvidenceAttempt(ref, attemptId, release, s.desired, s.database),
      });
      const evidence = await reader.captureEvidence(target, attemptId);
      check(evidence.runtimeConfigMac === evidence.desiredConfigMac);
      await s.ops.fcCandidate(fence, "candidate", { ...bound, evidence });
      return ref;
    },
  };
}

type DeploymentSources = Sources & {
  resources: ResourceTarget;
  fence: OperationFence;
  plan: Pick<EntryPlan, "endpoint" | "triggerId" | "login" | "routingDigest" | "minInstances"> &
    { from: string | null; servingDeploymentId: string | null };
  entry: Pick<StableEntry, "verify" | "inspect">;
  versions(expected: VersionConfig): Pick<FcVersions, "publish" | "readVersion" | "readStable">;
  checkFence(): Promise<void>;
};

/** Construct only from an approved M2 claim. Keep the effective configuration
 * request-local for the entry verifier. It may contain database credentials. */
export function candidateDeployment(s: DeploymentSources) {
  const { resources: r, fence, release, entry, plan } = s;
  const { appId, environmentId, account: accountId, region, functionName } = r;
  const { artifact } = release.manifest;
  const first = plan?.from === null;
  check(plan && artifact.kind === "zip" && release.manifest.source.repositoryId.startsWith("gitea:") &&
    fence.attemptId && fence.token && String(r.generation) === fence.generation &&
    r.deploymentAttemptId === fence.attemptId && appId === fence.appId && environmentId === fence.environmentId &&
    (first ? !r.functionId && !r.currentDeploymentId && plan.servingDeploymentId === null &&
      plan.triggerId === null && plan.endpoint === null && !r.bindings.some(b => b.purpose === "trigger") :
      typeof plan.from === "string" && /^[1-9]\d*$/.test(plan.from) &&
      existingFcEntry(r, plan.servingDeploymentId, plan.endpoint).triggerId === plan.triggerId));
  const physical = release.recovery ?? artifact;
  let expected: VersionConfig;
  let versions: ReturnType<DeploymentSources["versions"]>;
  function targetFor(functionId: string): FcTarget {
    return { appId, environmentId, accountId, region, functionName, functionId };
  }
  async function detached(target: FcTarget, provider: typeof versions) {
    const { trigger, stable } = await entry.inspect(target);
    const alias = await provider.readStable(target);
    check(first ? trigger === null && stable === null && alias === null :
      trigger?.qualifier === "stable" && trigger.triggerId === plan.triggerId &&
      trigger.endpoint === plan.endpoint && alias?.primary === plan.from && alias.weighted.length === 0);
  }
  function entryPlan({ target, versionId }: VersionRef): EntryPlan {
    check(expected && artifact.kind === "zip" && isDeepStrictEqual(target, targetFor(target.functionId)));
    const { login, routingDigest, minInstances, triggerId, endpoint } = plan;
    return { login, routingDigest, minInstances, triggerId, endpoint, target, mode: first ? "first" : "stable",
      versionId, config: expected, checksum: artifact.crc64 };
  }
  return {
    entryPlan,
    physicalArchive: { versionId: physical.versionId, size: physical.size },
    async beforeWrite(config: VersionConfig) {
      check(!expected && config.environmentVariables?.TEAMCLU_DEPLOY_MARKER &&
        !Object.keys(config.environmentVariables).some(k => k.startsWith("TEAMCLU_INTERNAL_API_")));
      const provider = s.versions(config);
      if (!first) await detached(targetFor(r.functionId), provider);
      await s.checkFence();
      expected = config;
      versions = provider;
    },
    async complete(proof: FunctionDeployEvidence, desired: Record<string, string>) {
      check(expected && proof.functionId && (first || proof.functionId === r.functionId) &&
        proof.artifactKind === "fc-zip-checksum" && proof.artifactIdentity === artifact.crc64 &&
        proof.deployMarker === expected.environmentVariables.TEAMCLU_DEPLOY_MARKER);
      const target = targetFor(proof.functionId);
      await detached(target, versions);
      const verify = (ref: VersionRef) => entry.verify(entryPlan(ref), ref.versionId);
      return createFcCandidate({ ...s, versions, desired, verify }).prepareCandidate(fence, target, release.releaseId);
    },
  };
}
