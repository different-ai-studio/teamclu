import { isDeepStrictEqual } from "node:util";
import { infraEnv } from "../app-platform/infra.js";
import { resolveAppPlatform } from "../app-platform/index.js";
import { ApiError } from "../http-utils.js";
import { resolveAppsRegistry } from "../provisioning/apps-registry.js";
import type { AppTarget, SourcePin } from "../repository-contract.js";
import { environmentArtifacts, type BuildProof } from "./artifact-proof.js";
import { uuid } from "./inventory.js";
import type { EnvironmentOperations, OperationFence } from "./operations.js";
import { validateSource } from "./releases.js";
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
      });
      let archive: { ossBucketName: string; ossObjectName: string } | undefined;
      if (artifact.kind === "zip") {
        const location = /^oss:\/\/([a-z0-9.-]+)\/(app-releases\/[^/]+\/[^/]+\/[a-f0-9]{64}\/code\.zip)$/.exec(artifact.locator);
        if (!location || location[1] === resources.artifactBucket ||
            location[1] !== infraEnv(infraProfile).APPS_RELEASE_OSS_BUCKET?.trim() ||
            !location[2].startsWith("app-releases/" + appId + "/" + input.attemptId + "/")) {
          throw new ApiError(409, "artifact_conflict", "Invalid sealed archive location");
        }
        archive = { ossBucketName: location[1], ossObjectName: location[2] };
      }
      const {buildInputDigest, declarationDigest, migrationDigest} = input.buildProof;
      const {items} = await ops.rpc("list");
      const manifest = { source: snapshot.sourcePin, artifact, buildInputDigest, declarationDigest,
        migrationDigest, configKeys: items.map(({key}: {key: string}) => key) };
      const {releaseId} = await ops.sealRelease(fence, manifest, snapshot.configRevision);
      return { releaseId, ossBucketName: archive?.ossBucketName, ossObjectName: archive?.ossObjectName,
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
