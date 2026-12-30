import { isDeepStrictEqual } from 'node:util';
import type { ServingSelection } from '../app-environments/fc-switch.js';
import { confirmScopedProjection, parseScopedManifest, type KongObservation, type ScopedAttempt } from './scoped-projection.js';
import { normalizeRelease } from '../app-environments/releases.js';
import type { ZipArtifact } from '../app-environments/archive-evidence.js';
import { infraEnv } from '../app-platform/infra.js';
import type { ReleaseManifest } from '../repository-contract.js';
import { matchesSelectedEndpoint, type SelectedEndpoint, sealedRelease, servingReader, type ServingEvidence } from './b1-evidence.js';
import { scopedCallerCredentials } from './caller-credentials.js';
import type { ServingFacts } from './b1-serving.js';
import type { ServiceRpc } from './runtime-types.js';
import { createScopedFcReadback, type ServingBinding } from './scoped-fc-readback.js';
import type { Scope } from './scoped-observer.js';
import { originTarget } from './scoped-origin-refresh.js';

type ServingRow = {
  originGatewayEnvironmentId?: string | null;
  usesAppCodeDomain?: boolean;
  apiServingEpoch?: string;
  snapshot: ServingEvidence['snapshot'];
  deployment: ServingFacts['deployment'];
  latestAttemptId: string | null;
  version: string | null;
  operation: {
    appId: string; appEnvironmentId: string; attemptId: string; generation: string;
    source: ServingFacts['source']; releaseId: string;
  };
  material: Pick<ServingBinding, 'callers' | 'providers' | 'teamId' | 'apigTargets' | 'originSecret'> & {
    manifest: ReleaseManifest; manifestDigest: string; configRef: string | null;
  };
  receipt: ServingBinding['receipt'];
  recovery: ZipArtifact | null;
  scopedBindings: ServingEvidence['scopedBindings'];
  upstreamOrigin: string;
  account: string;
  triggerId: string;
} & Omit<Parameters<typeof originTarget>[0], 'targetAppId' | 'targetAppEnvironmentId'>;

// Both reads around GetFunction go back to SQL. In particular, never populate
// the expected side from the pending gateway projection or latest_attempt_id.
export function b1ServingReader(rpc: ServiceRpc, env: NodeJS.ProcessEnv) {
  return servingReader(async (scope, signal) => {
    const { appId, appEnvironmentId, gatewayEnvironmentId } = scope;
    const row = await rpc('app_api_b1_serving', {
      p_app: appId, p_environment: appEnvironmentId, p_gateway: gatewayEnvironmentId,
    }) as ServingRow | null;
    signal.throwIfAborted();
    if (!row || typeof row.triggerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(row.triggerId) ||
        !/^[0-9]+$/.test(row.account) ||
        infraEnv(row.profile, env).ALIYUN_ACCOUNT_ID !== row.account) return null;
    const { deployment, snapshot, operation, material, latestAttemptId, scopedBindings, initial } = row;
    const { manifestDigest, configRef, callers, providers, teamId } = material;
    const { attemptId, releaseId, source } = operation;
    const manifest = normalizeRelease(material.manifest, appId, appEnvironmentId);
    const { artifact } = manifest;
    const stageKey = artifact.kind === 'zip'
      ? (initial ? 'apps/' + appId + '/deploys/' : 'env-deployments/' + appEnvironmentId + '/') + attemptId + '/code.zip'
      : null;
    const sealed = sealedRelease(releaseId, manifest, manifestDigest, configRef, stageKey, row.recovery);
    const release = { id: releaseId, appId: operation.appId, manifestDigest };
    const facts = { scope, teamId: snapshot.teamId, source, currentDeploymentId: snapshot.currentDeploymentId,
      latestAttemptId, deployment, release };
    const expected = {
      scope: { appId: operation.appId, appEnvironmentId: operation.appEnvironmentId, gatewayEnvironmentId },
      teamId, source: manifest.source, currentDeploymentId: attemptId, latestAttemptId: null, release,
      deployment: { id: attemptId, verifiedId: attemptId, environmentId: operation.appEnvironmentId,
        generation: operation.generation, gitSha: manifest.source.commitSha, artifactDigest: artifact.digest,
        configRef, releaseId },
    };
    const binding: ServingBinding = {
      state: 'serving', initial, triggerId: row.triggerId, teamId, appId, appEnvironmentId, deploymentId: attemptId,
      snapshotRevision: snapshot.revision, upstreamOrigin: row.upstreamOrigin, profile: row.profile,
      target: originTarget({ ...row, targetAppId: appId, targetAppEnvironmentId: appEnvironmentId }),
      artifact: [deployment.generation, deployment.artifactDigest, row.version, deployment.gitSha],
      region: 'cn-hangzhou', receipt: row.receipt, callers, providers,
      ...(material.originSecret && { originSecret: material.originSecret,
        originGatewayEnvironmentId: row.originGatewayEnvironmentId ?? undefined, usesAppCodeDomain: row.usesAppCodeDomain }),
      ...(material.apigTargets && { apigTargets: material.apigTargets }),
      ...(row.apiServingEpoch !== undefined && { apiServingEpoch: row.apiServingEpoch }),
    };
    return { facts, expected, snapshot, scopedBindings: scopedBindings === null && (material.apigTargets || material.originSecret) ? [] : scopedBindings, sealed, binding,
      receipt: { appEnvironmentId, attemptId, releaseId, artifactDigest: artifact.digest,
        artifactLocator: artifact.locator, status: 'succeeded', configRef, manifestDigest } };
  });
}

export function createB1Readback(rpc: ServiceRpc, env: NodeJS.ProcessEnv, shutdown?: AbortSignal) {
  const read = createScopedFcReadback(b1ServingReader(rpc, env), env);
  return (scope: Scope) => read(scope, AbortSignal.any([AbortSignal.timeout(12000), ...(shutdown ? [shutdown] : [])]));
}

/** Local contract only. No publisher or invoke wiring. A trusted transaction
 * must read the current grant and both endpoints independently of the ACK.
 * The observer must pin both selections at publication, never at replay. */
export async function matchSelectedEdge(input: {
  env: Pick<NodeJS.ProcessEnv, 'APP_SECRETS_ENCRYPTION_KEY'>;
  grant: Pick<ScopedAttempt, 'edgeId' | 'teamId' | 'gatewayEnvironmentId' | 'routeId' | 'method' | 'path' |
    'bindingVersion' | 'callerAppId' | 'callerAppEnvironmentId' | 'targetAppId' | 'targetAppEnvironmentId'> & { state: string };
  attempt: ScopedAttempt;
  caller: SelectedEndpoint;
  target: SelectedEndpoint;
  ack: (KongObservation & { caller: ServingSelection; target: ServingSelection }) | null;
}): Promise<boolean> {
  try {
    const { grant, attempt, caller, target, ack } = structuredClone(input);
    const { edgeId, teamId, gatewayEnvironmentId, routeId, method, path, bindingVersion,
      callerAppId, callerAppEnvironmentId, targetAppId, targetAppEnvironmentId } = attempt;
    if (!isDeepStrictEqual(grant, { state: 'active', edgeId, teamId, gatewayEnvironmentId, routeId,
      method, path, bindingVersion, callerAppId, callerAppEnvironmentId, targetAppId, targetAppEnvironmentId })) return false;
    if (!ack || !isDeepStrictEqual(ack.caller, caller.selection) ||
        !isDeepStrictEqual(ack.target, target.selection)) return false;
    parseScopedManifest([attempt], attempt.gatewayEnvironmentId, attempt.gatewayGeneration);
    // Two copies of the same corrupt envelope do not prove a usable credential.
    scopedCallerCredentials(attempt.caller, attempt.callerSecret, {
      APP_SECRETS_ENCRYPTION_KEY: input.env.APP_SECRETS_ENCRYPTION_KEY,
    });
    return await matchesSelectedEndpoint(caller, attempt, 'caller') &&
      await matchesSelectedEndpoint(target, attempt, 'target') &&
      await confirmScopedProjection(attempt, ack);
  } catch {
    return false;
  }
}
