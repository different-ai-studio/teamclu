import { isHostedRepositoryId } from "../app-platform/deps.js";
import { ApiError } from "../http-utils.js";
import type { EntryPlan, StableEntry } from "./fc-adopt.js";
import type { FunctionDeployEvidence } from "../app-platform/provider.js";
import { existingFcEntry, type ResourceTarget } from "./resources.js";
import { isDeepStrictEqual } from "node:util";
import type { FcVersions, VersionConfig } from "../app-platform/aliyun/versions.js";
import { releaseEvidenceAttempt, unknownRelease, type deploymentRelease } from "./deployment-release.js";
import { createFcEvidenceReader, compareEvidence, type FcEvidence } from "./fc-evidence.js";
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
  check(plan && artifact.kind === "zip" && isHostedRepositoryId(release.manifest.source.repositoryId) &&
    fence.attemptId && fence.token && String(r.generation) === fence.generation &&
    r.deploymentAttemptId === fence.attemptId && appId === fence.appId && environmentId === fence.environmentId &&
    (first ? !r.functionId && !r.currentDeploymentId && plan.servingDeploymentId === null &&
      plan.triggerId === null && plan.endpoint === null && !r.bindings.some(b => b.purpose === "trigger") :
      typeof plan.from === "string" && /^[1-9]\d*$/.test(plan.from) &&
      existingFcEntry(r, plan.servingDeploymentId, plan.endpoint).triggerId === plan.triggerId));
  const physical = release.recovery ?? artifact;
  let ownsLatest = false;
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
    // Separate from publish reservation: first create has no function ID yet.
    // A duplicate must never rerun migrations, rewrite LATEST, or release the
    // original operation on conflict or when this transaction loses its reply.
    async beginLatest(): Promise<VersionRef | null> {
      check(artifact.kind === "zip" && /^[0-9a-f]{64}$/.test(s.requestHash));
      const target = targetFor(r.functionId);
      let result;
      try {
        result = await s.ops.fcCandidate(fence, "latest", {
          target, releaseId: release.releaseId, requestHash: s.requestHash, artifact,
        });
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 409)
          throw new ApiError(409, "fc_candidate_conflict", "Deployment request changed or busy");
        throw unknownRelease();
      }
      if (result.state === "write") {
        ownsLatest = true;
        return null;
      }
      check(result.state === "candidate" && typeof result.versionId === "string" &&
        /^[1-9]\d*$/.test(result.versionId) && typeof result.target?.functionId === "string" &&
        result.target.functionId && (first || result.target.functionId === r.functionId) &&
        isDeepStrictEqual(result.target, targetFor(result.target.functionId)));
      return { target: result.target, versionId: result.versionId };
    },
    async beforeWrite(config: VersionConfig) {
      check(ownsLatest && !expected && config.environmentVariables?.TEAMCLU_DEPLOY_MARKER &&
        !Object.keys(config.environmentVariables).some(k => k.startsWith("TEAMCLU_INTERNAL_API_")));
      const provider = s.versions(config);
      if (!first) await detached(targetFor(r.functionId), provider);
      await s.checkFence();
      check(ownsLatest);
      ownsLatest = false;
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

// The deployment's desired MAC was captured before switching. Recompute the
// observed MAC against that immutable value. M2 separately fences config_ref.
export async function verifyRecoveredCandidate(s: Pick<Sources, "admin" | "env" | "database">,
  ref: VersionRef, attemptId: string, checksum: string, saved: FcEvidence | null, provider: FcVersions) {
  check(saved && saved.attemptId === attemptId && saved.versionId === ref.versionId &&
    isDeepStrictEqual(saved.target, ref.target) && provider.readServing);
  const body = await provider.readServing(ref);
  const desired = body.environmentVariables;
  check(desired && /^[a-f0-9]{32}$/.test(desired.TEAMCLU_DEPLOY_MARKER) &&
    (body.state == null || body.state === "Active") && (body.lastUpdateStatus == null || body.lastUpdateStatus === "Successful") &&
    !body.customContainerConfig && body.codeChecksum === checksum);
  const reader = createFcEvidenceReader({
    admin: s.admin, env: s.env, readVersion: async () => body,
    readAttempt: async () => ({ ...ref, attemptId, checksum, desired, artifactDigest: saved.artifactDigest,
      configRef: saved.configRef, database: s.database ?? null }),
  });
  check(!compareEvidence(saved, await reader.captureEvidence(ref.target, attemptId)).length);
  return body;
}
