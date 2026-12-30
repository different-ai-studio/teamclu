import { isDeepStrictEqual } from "node:util";
import { validArchiveSource, type ZipArtifact } from "./archive-evidence.js";
import { resolveAppPlatform } from "../app-platform/index.js";
import { ApiError } from "../http-utils.js";
import { resolveAppsRegistry } from "../provisioning/apps-registry.js";
import type { AppTarget, SourcePin } from "../repository-contract.js";
import { parseAppMigrations } from "../provisioning/app-migrations.js";
import { canonical, environmentArtifacts, type BuildProof } from "./artifact-proof.js";
import { uuid } from "./inventory.js";
import type { EnvironmentOperations, OperationFence } from "./operations.js";
import type { VersionRef } from "./fc-state.js";
import type { EvidenceAttempt } from "./fc-evidence.js";
import type { ReleaseManifest } from "../repository-contract.js";
import { normalizeRelease, validateSource } from "./releases.js";
import type { ResourceTarget } from "./resources.js";

export type DeploySource = { deploymentKind?: "pilot"; revision?: string; gitCommitSha?: string; sourcePin?: SourcePin; attemptId?: string };
type Resolve = (target: AppTarget) => Promise<SourcePin>;

export function unknownRelease() {
  return Object.assign(new ApiError(409, "deploy_outcome_unknown", "Check the original deployment attempt before retrying"),
    { providerOutcomeUnknown: true });
}

export function requireSource(input: DeploySource, appId: string, environmentId: string, expected: SourcePin) {
  const pin = input.sourcePin;
  if (!pin) throw new ApiError(409, "revision_mismatch", "A pinned build source is required");
  validateSource(pin, appId, environmentId);
  if (pin.commitSha !== input.revision || pin.commitSha !== input.gitCommitSha ||
      !isDeepStrictEqual(pin, expected)) {
    throw new ApiError(409, "revision_mismatch", "Build source changed");
  }
  return expected;
}

export function deploymentRelease(resources: ResourceTarget, ops: EnvironmentOperations,
  snapshot: {sourcePin: SourcePin; configRevision: string | null}, resolveBuildSource: Resolve) {
  const { appId, environmentId, infraProfile } = resources;
  const artifacts = environmentArtifacts({
    resources, sourcePin: snapshot.sourcePin, resolveBuildSource,
    assertFence: fence => ops.transition("assert", fence),
    releaseArchives: resolveAppPlatform(infraProfile).platform?.objectStore.releaseArchives,
    registry: resolveAppsRegistry().config,
    // No scoped image issuer is installed. Never use the legacy push login here.
  });
  return {
    prepare: artifacts.prepareArtifact,
    async seal(fence: OperationFence, input: DeploySource & {
      declaration?: unknown; migrations?: unknown; image?: unknown; buildProof?: BuildProof;
    }) {
      if (!input.sourcePin || !input.buildProof || !input.attemptId) {
        throw new ApiError(409, "artifact_conflict", "Missing deployment evidence");
      }
      const artifact = await artifacts.verifyArtifact(fence, {
        attemptId: input.attemptId, sourcePin: input.sourcePin, buildProof: input.buildProof,
        declaration: input.declaration, migrations: input.migrations, image: input.image,
      }, resources.artifactKey === null ? null : await ops.releaseArchiveBinding(fence));
      const bucket = resources.artifactBucket;
      const target = { appId, attemptId: input.attemptId };
      function archiveKey(value: ZipArtifact, original: ZipArtifact) {
        const key = value.locator.slice(("oss://" + bucket + "/").length);
        if (!validArchiveSource(bucket, key, value, target) || value.digest !== original.digest ||
            value.crc64 !== original.crc64 || value.size !== original.size ||
            (value.locator === original.locator) !== (value.versionId === original.versionId)) {
          throw new ApiError(409, "artifact_conflict", "Invalid sealed archive evidence");
        }
        return key;
      }
      if (artifact.kind === "zip") archiveKey(artifact, artifact);
      const {buildInputDigest, declarationDigest, migrationDigest} = input.buildProof;
      const {items} = await ops.rpc("list");
      const manifest = { source: snapshot.sourcePin, artifact, buildInputDigest, declarationDigest,
        migrationDigest, configKeys: items.map(({key}: {key: string}) => key) };
      const {releaseId} = await ops.sealRelease(fence, manifest, snapshot.configRevision,
        artifact.kind === "zip" ? {
          declaration: canonical(input.declaration), migrations: canonical(parseAppMigrations(input.migrations)),
        } : undefined);
      const archiveEvidence = artifact.kind === "zip" ? artifact : undefined;
      let ossObjectName: string | undefined;
      let recovery: ZipArtifact | null = null;
      if (archiveEvidence) {
        const physical = await artifacts.resolveArchive(fence, archiveEvidence);
        ossObjectName = archiveKey(physical, archiveEvidence);
        if (physical.locator !== archiveEvidence.locator) recovery = physical;
        if (physical.locator !== archiveEvidence.locator &&
            !isDeepStrictEqual(await ops.releaseArchiveBinding(fence, physical), archiveEvidence)) {
          throw new ApiError(409, "artifact_conflict", "Recovery did not match the sealed release");
        }
      }
      return { releaseId, manifest, configRef: snapshot.configRevision, recovery, archiveEvidence, ossBucketName: archiveEvidence ? bucket : undefined, ossObjectName,
        image: artifact.kind === "container" ? artifact.locator : undefined };
    },
  };
}

export function verifiedReceipt(status: any, environmentId: string, attemptId: string,
  digest: string, releaseId?: string) {
  const receipt = status?.deploymentReceipt;
  if (status?.state !== "succeeded" || status.attemptId !== attemptId || receipt?.status !== "live" ||
      receipt.appEnvironmentId !== environmentId || receipt.attemptId !== attemptId ||
      !uuid.test(receipt.releaseId) || (releaseId && releaseId !== receipt.releaseId) ||
      !/^sha256:[a-f0-9]{64}$/.test(digest) || digest !== receipt.artifactDigest) throw unknownRelease();
  return { status: "live", appEnvironmentId: environmentId, attemptId, releaseId: receipt.releaseId, artifactDigest: digest };
}

/** Use the original sealed ZIP even when this deployment recovered it under
 * another object key or reuses a Release from an earlier attempt. */
export function releaseEvidenceAttempt(ref: VersionRef, attemptId: string,
  release: { manifest: ReleaseManifest; configRef: string | null; promotionSourceId?: string },
  desired: EvidenceAttempt["desired"], database: EvidenceAttempt["database"]): EvidenceAttempt {
  // This manifest is loaded by a fenced FC claim (or its recorded deployment).
  // A promotion keeps the source pin. Runtime evidence still uses the target.
  const sourceId = release.promotionSourceId ?? ref.target.environmentId;
  if (!uuid.test(sourceId)) throw unknownRelease();
  const { artifact } = normalizeRelease(release.manifest, ref.target.appId, sourceId);
  if (artifact.kind !== "zip" || !uuid.test(attemptId)) throw unknownRelease();
  return { ...ref, attemptId, artifactDigest: artifact.digest, checksum: artifact.crc64,
    configRef: release.configRef, desired, database };
}
