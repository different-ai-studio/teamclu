import type { ZipArtifact } from "./archive-evidence.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ReleaseArchiveDriver } from "../app-platform/provider.js";
import { ApiError } from "../http-utils.js";
import { parseAppDeployDeclaration, parseDeployedImage, isContainerKind } from "../provisioning/app-deploy.js";
import { parseAppMigrations } from "../provisioning/app-migrations.js";
import {
  appImageReference,
  environmentImageTag,
  resolveEnvironmentImage,
  type AppsRegistryConfig,
} from "../provisioning/apps-registry.js";
import type { AppTarget, ReleaseManifest, SourcePin } from "../repository-contract.js";
import { uuid } from "./inventory.js";
import type { OperationFence } from "./operations.js";
import { validateSource } from "./releases.js";
import type { ResourceTarget } from "./resources.js";

export type BuildProof = {
  commitSha: string;
  treeSha: string;
  buildInputDigest: string;
  artifactDigest: string;
  declarationDigest: string;
  migrationDigest: string;
};

type Receipt = {
  attemptId: string;
  sourcePin: SourcePin;
  buildProof: BuildProof;
  declaration: unknown;
  migrations?: unknown;
  image?: unknown;
};

type Context = {
  /** These are the operation snapshot and verified resources, never request fields. */
  sourcePin: SourcePin;
  resources: Pick<
    ResourceTarget,
    | "appId"
    | "environmentId"
    | "generation"
    | "deploymentAttemptId"
    | "account"
    | "artifactBucket"
    | "artifactKey"
    | "functionNamingMode"
    | "region"
  >;
  resolveBuildSource: (target: AppTarget) => Promise<SourcePin>;
  assertFence: (fence: OperationFence) => Promise<unknown>;
  releaseArchives?: ReleaseArchiveDriver;
  registry?: AppsRegistryConfig;
  /** Trusted issuer enforcing a single repository:tag, never a repository-wide push login. */
  mintImageUpload?: (reference: string) => Promise<{
    reference: string;
    username: string;
    password: string;
    expiresAt: number;
  }>;
};

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new ApiError(409, "artifact_conflict", "Build evidence does not match the deployment");
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

function hash(value: unknown) {
  return "sha256:" + createHash("sha256").update(canonical(value)).digest("hex");
}

export function checkBuildProof(receipt: Pick<Receipt, "buildProof" | "declaration" | "image" | "migrations">,
  sourcePin: SourcePin, zip: boolean) {
  const proof = receipt.buildProof;
  const fields = ["buildInputDigest", "artifactDigest", "declarationDigest", "migrationDigest"] as const;
  requireEvidence(
    proof &&
      Object.keys(proof).length === 6 &&
      proof.commitSha === sourcePin.commitSha &&
      proof.treeSha === sourcePin.treeSha &&
      fields.every((k) => typeof proof[k] === "string" && /^sha256:[a-f0-9]{64}$/.test(proof[k])),
  );
  const declaration = parseAppDeployDeclaration(receipt.declaration);
  const image = parseDeployedImage(receipt.image, declaration);
  requireEvidence(
    zip !== isContainerKind(declaration.build.kind) &&
      proof.declarationDigest === hash(receipt.declaration) &&
      proof.migrationDigest === hash(parseAppMigrations(receipt.migrations)),
  );
  return { proof, image };
}

async function provider<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Provider errors can contain the signed URL or registry credentials.
    throw new ApiError(503, "artifact_unverified", "Could not verify immutable artifact storage");
  }
}

export function environmentArtifacts(context: Context) {
  const { sourcePin, resources: r, releaseArchives, registry } = context;
  const { appId, environmentId, deploymentAttemptId: attemptId, artifactKey } = r;
  const target = { appId, appEnvironmentId: environmentId };
  const zip = artifactKey !== null;
  function storage() {
    if (!releaseArchives || releaseArchives.bucket !== r.artifactBucket || releaseArchives.region !== r.region)
      throw Error();
    return releaseArchives;
  }

  async function check(fence: OperationFence) {
    requireEvidence(
      uuid.test(appId) &&
        uuid.test(environmentId) &&
        uuid.test(attemptId) &&
        fence.appId === appId &&
        fence.environmentId === environmentId &&
        fence.attemptId === attemptId &&
        fence.token &&
        fence.operationId &&
        fence.generation === String(r.generation),
    );
    validateSource(sourcePin, appId, environmentId);
    if (zip) {
      const prefix =
        r.functionNamingMode === "environment_code"
          ? "env-deployments/" + environmentId + "/"
          : "apps/" + appId + "/deploys/";
      requireEvidence(artifactKey === prefix + attemptId + "/code.zip");
    } else {
      requireEvidence(registry);
    }
    requireEvidence(isDeepStrictEqual(sourcePin, await context.resolveBuildSource(target)));
    await context.assertFence(fence);
  }

  return {
    async prepareArtifact(fence: OperationFence) {
      await check(fence);
      if (!zip) {
        const tag = environmentImageTag(environmentId, attemptId);
        const reference = appImageReference(registry, appId, tag);
        const image = await provider(async () => {
          if (!context.mintImageUpload) throw Error();
          const grant = await context.mintImageUpload(reference);
          const ttl = grant.expiresAt - Date.now();
          if (
            grant.reference !== reference ||
            !Number.isSafeInteger(grant.expiresAt) ||
            ttl <= 0 ||
            ttl > 900_000 ||
            typeof grant.username !== "string" ||
            !grant.username ||
            typeof grant.password !== "string" ||
            !grant.password ||
            grant.password === registry.push.password ||
            grant.password === registry.pull?.password
          )
            throw Error();
          return { reference, registry: registry.host, username: grant.username, password: grant.password };
        });
        await check(fence);
        return { attemptId, sourcePin, image };
      }
      const presignedPut = await provider(() => storage().prepare(r.account, artifactKey));
      await check(fence);
      return { attemptId, sourcePin, ossObjectName: artifactKey, presignedPut };
    },

    async resolveArchive(fence: OperationFence, artifact: ZipArtifact) {
      await check(fence);
      const physical = await provider(() => storage().resolve({
        account: r.account, appId, attemptId, artifact, beforeWrite: () => check(fence),
      }));
      await check(fence);
      return physical;
    },

    async verifyArtifact(fence: OperationFence, receipt: Receipt, pinned?: ZipArtifact | null): Promise<ReleaseManifest["artifact"]> {
      requireEvidence(receipt?.attemptId === attemptId && isDeepStrictEqual(receipt.sourcePin, sourcePin));
      const { proof, image } = checkBuildProof(receipt, sourcePin, zip);
      await check(fence);
      const artifact = zip
        ? pinned ?? await provider(() =>
            storage().seal({
              account: r.account, key: artifactKey, appId, attemptId,
              expectedDigest: proof.artifactDigest, beforeWrite: () => check(fence),
            }),
          )
        : await provider(() => resolveEnvironmentImage(registry, appId, environmentId, attemptId, image));
      requireEvidence(artifact.digest === proof.artifactDigest);
      await check(fence);
      return artifact;
    },
  };
}
