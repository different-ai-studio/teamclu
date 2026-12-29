import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createGuard } from '../../../../examples/internal-api/guard.mjs';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { buildScopedDeployment } from '../../src/lib/app-api/deploy-receipt.js';
import type { ScopedObserverDependencies } from '../../src/lib/app-api/scoped-observer.js';
import type { ScopedAttempt } from '../../src/lib/app-api/scoped-projection.js';
import { sealV2 } from '../../src/lib/provisioning/environment-secrets.js';

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const { e, n } = publicKey.export({ format: 'jwk' });
const thumbprint = createHash('sha256').update(JSON.stringify({ e, kty: 'RSA', n })).digest('base64url');

export function scopedObserverFixture() {
  const env = { APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const teamId = randomUUID(), gatewayEnvironmentId = randomUUID();
  const gatewayHost = 'e-' + randomUUID().replaceAll('-', '') + '.gateway.test';
  const upstreamOrigin = 'https://prod.cn-hangzhou-vpc.fcapp.run';
  const caller = { teamId, gatewayEnvironmentId, appId: randomUUID(), appEnvironmentId: randomUUID(),
    role: 'caller' as const, revision: 1, reservationId: randomUUID(), secretId: randomUUID() };
  const { appId, appEnvironmentId, secretId } = caller;
  const kind = callerCredentialKind(gatewayEnvironmentId, appId);
  const callerSecret = { id: secretId, app_id: appId, app_environment_id: appEnvironmentId, kind,
    credential_revision: 1, encryption_version: 2, revoked_at: null,
    ciphertext: sealV2({appId, appEnvironmentId, kind}, secretId, randomBytes(32).toString('base64url'), env) };
  const keyId = 'v2-' + randomUUID(), reservationId = randomUUID();
  const target = { teamId, gatewayEnvironmentId, appId: randomUUID(), appEnvironmentId: randomUUID(),
    role: 'provider' as const, revision: 1, reservationId, keyId, thumbprint };
  const targetPublicKey = { keyId, reservationId, thumbprint,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const callerDeploymentId = randomUUID(), targetDeploymentId = randomUUID();
  const callerRevision = JSON.stringify([1, appId, appEnvironmentId, '1', '8', callerDeploymentId]);
  const targetRevision = JSON.stringify([1, target.appId, target.appEnvironmentId, '1', '7', targetDeploymentId]);
  const callerDigest = 'sha256:' + 'c'.repeat(64), targetDigest = 'sha256:' + 'd'.repeat(64);
  const attempt: ScopedAttempt = {
    teamId, gatewayEnvironmentId, gatewayHost, upstreamOrigin, edgeId: randomUUID(), requestId: randomUUID(),
    routeId: randomUUID(), bindingVersion: '1', gatewayGeneration: '5', projectionGeneration: '3',
    snapshotHash: 'e'.repeat(64), caller, target, callerSecret, targetPublicKey, callerDeploymentId, targetDeploymentId,
    callerAppId: appId, callerAppEnvironmentId: appEnvironmentId, targetAppId: target.appId,
    targetAppEnvironmentId: target.appEnvironmentId, callerRevision, targetRevision, attemptId: targetDeploymentId,
    callerGeneration: '8', targetGeneration: '7', callerEpoch: '2', targetEpoch: '1',
    callerArtifact: ['8', callerDigest, null, null], targetArtifact: ['7', targetDigest, null, null],
    callerIdentity: [caller.reservationId, 1, 1, 'waiting_deploy'],
    providerIdentity: [reservationId, 1, 1, 'waiting_deploy', thumbprint],
    method: 'POST', path: '/internal/api/v1/items', deploymentsReady: false,
  };
  const callerLive = { teamId, appId, appEnvironmentId, deploymentId: callerDeploymentId,
    snapshotRevision: callerRevision, artifact: ['8', callerDigest, null, null],
    variables: buildScopedDeployment({ teamId, appId, appEnvironmentId, attemptId: callerDeploymentId,
      revision: callerDigest }, [{binding: caller, secret: callerSecret, targets: [gatewayHost]}], [], env) };
  const targetLive = { teamId, appId: target.appId, appEnvironmentId: target.appEnvironmentId,
    deploymentId: targetDeploymentId, snapshotRevision: targetRevision, upstreamOrigin,
    artifact: ['7', targetDigest, null, null], variables: buildScopedDeployment({ teamId, appId: target.appId,
      appEnvironmentId: target.appEnvironmentId, attemptId: targetDeploymentId, revision: targetDigest },
      [], [{binding: target, key: targetPublicKey}], env) };
  const guard = createGuard(targetLive.variables);
  const deps: ScopedObserverDependencies = {
    async readDeployment(scope) {
      return scope.appEnvironmentId === appEnvironmentId ? callerLive : targetLive;
    },
    async observeProvider({nonce}) {
      const body = { appId: target.appId, appEnvironmentId: target.appEnvironmentId, gatewayEnvironmentId,
        revision: targetDigest, nonce, thumbprint, attemptId: targetDeploymentId };
      return { attemptId: targetDeploymentId, keyId, pluginVersion: 2, mountedThumbprint: thumbprint,
        signedProbe: { ...body, keyId, reservationId, verified: true }, status: 401, body };
    },
    async isolatedProxy({method, path, headers}) {
      const {status, body} = guard({method, url: path, headers}, method, path);
      return { status, body, redirected: false };
    },
  };
  return { attempt, env, deps, callerLive, targetLive };
}
