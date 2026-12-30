import { isInternalApiVariable } from './internal-variables.js';
import { isDeepStrictEqual } from 'node:util';
import type { ZipArtifact } from '../app-environments/archive-evidence.js';
import type { OperationFence } from '../app-environments/operations.js';
import { normalizeRelease } from '../app-environments/releases.js';
import type { ResourceTarget } from '../app-environments/resources.js';
import type { FunctionDeployEvidence } from '../app-platform/provider.js';
import type { ReleaseManifest } from '../repository-contract.js';
import { deploymentSource, sealedRelease, type OperationMaterial } from './b1-evidence.js';
import { buildScopedDeployment } from './deploy-receipt.js';
import { assertUuid } from './runtime-types.js';
import { ScopedWriteRejected } from './scoped-finalize.js';

type Client = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{data: unknown; error: unknown}> };
type Seal = { releaseId: string; manifest: ReleaseManifest; configRef: string | null; recovery: ZipArtifact | null };
type Enrollment = Pick<OperationMaterial, 'callers' | 'providers' | 'apigTargets' | 'originSecret'> & Pick<Seal, 'manifest' | 'configRef' | 'releaseId'> & {
  teamId: string; manifestDigest: string; identityDigest: string | null;
};

function reject(): never {
  throw new ScopedWriteRejected(409, 'app_runtime_identity_unverified', 'Scoped deployment could not be verified');
}

/** Called only after a successful B2 claim. The RPC verifies the claim, seal,
 * recovery audit and all approvals in one snapshot, including at dispatch. */
export async function prepareB1Deployment(db: Client, user: string, fence: OperationFence,
  requestHash: string, release: Seal, resources: ResourceTarget, allowLegacy: boolean) {
  const { appId, environmentId: appEnvironmentId, operationId, generation, attemptId } = fence;
  if (!attemptId || !fence.token || resources.appId !== appId || resources.environmentId !== appEnvironmentId ||
      resources.deploymentAttemptId !== attemptId || String(resources.generation) !== generation) reject();
  const { releaseId, configRef, recovery } = release;
  const expected = normalizeRelease(release.manifest, appId, appEnvironmentId);
  const { source, artifact } = expected;
  const { artifactKey } = resources;
  const p_fence = { appId, environmentId: appEnvironmentId, operationId, generation, attemptId, token: fence.token };
  const params = { p_user: user, p_fence, p_request_hash: requestHash,
    p_release: releaseId, p_recovery: recovery };
  async function read() {
    try {
      const { data, error } = await db.rpc('app_api_b1_deployment', params);
      const row = data as Enrollment;
      if (!error && row?.releaseId === releaseId && row.configRef === configRef &&
          typeof row.manifestDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(row.manifestDigest) &&
          isDeepStrictEqual(row.manifest, expected) && Array.isArray(row.callers) && Array.isArray(row.providers)) {
        assertUuid(row.teamId);
        // The RPC labels DNS callers separately so a pre-DNS worker rejects
        // their deployment instead of acknowledging a missing Host header.
        const material = structuredClone(row);
        for (const caller of material.callers) {
          if (caller.mode === 'apig-dns') {
            if (!caller.originHosts || !Object.keys(caller.originHosts).length) reject();
            caller.mode = 'apig';
          } else if (caller.originHosts !== undefined) reject();
        }
        return material;
      }
    } catch {
      // Do not leak secrets or backend exception text.
    }
    reject();
  }

  const first = await read();
  const { identityDigest, teamId, manifestDigest, callers, providers, apigTargets = [], originSecret } = first;
  if (!Array.isArray(apigTargets) || (!allowLegacy && (providers.length || callers.some(c => c.mode !== 'apig')))) reject();
  if (!callers.length && !providers.length && !apigTargets.length && !originSecret && identityDigest === null) return undefined;
  if (typeof identityDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(identityDigest) ||
      !(callers.length || providers.length || apigTargets.length || originSecret)) reject();
  const operation = { appId, appEnvironmentId, teamId, generation, operationId, attemptId,
    bindingRevision: source.bindingRevision };
  const target = { appId, appEnvironmentId, teamId, generation, attemptId, artifactKey,
    gitCommitSha: source.commitSha, revision: artifact.digest,
    image: artifact.kind === 'container' ? artifact.locator : null,
    ...(artifact.kind === 'zip' && { sealedArchive: { locator: artifact.locator, digest: artifact.digest } }),
  };
  const sealed = sealedRelease(releaseId, expected, manifestDigest, configRef, artifactKey, recovery);
  const receipt = { appEnvironmentId, attemptId, status: 'running', releaseId, manifestDigest, configRef,
    artifactDigest: artifact.digest, artifactLocator: artifact.locator };
  let initial = true;
  const scoped = await deploymentSource(operation, async () => {
    if (!initial && !isDeepStrictEqual(first, await read())) return null;
    initial = false;
    return { operation, target, source, sealed, receipt, callers, providers, apigTargets, originSecret };
  });
  return {
    source: scoped,
    gateway(evidence: FunctionDeployEvidence | undefined, variables: Record<string,string>, env = process.env) {
      if (!evidence || !variables || variables.TEAMCLU_DEPLOY_MARKER !== evidence.deployMarker ||
          (artifact.kind === 'zip' ? evidence.artifactKind !== 'fc-zip-checksum' || evidence.artifactIdentity !== artifact.crc64
            : evidence.artifactKind !== 'image-sha256' || 'sha256:' + evidence.artifactIdentity !== artifact.digest)) reject();
      const actual = Object.fromEntries(Object.entries(variables).filter(([name]) => isInternalApiVariable(name)));
      if (!isDeepStrictEqual(actual, buildScopedDeployment(target, callers, providers, env, apigTargets, originSecret))) reject();
      const { functionId, deployMarker, artifactKind, artifactIdentity } = evidence;
      return { identityDigest, releaseId, recovery, receipt: { functionId, deployMarker, artifactKind, artifactIdentity } };
    },
  };
}
