import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { matchSelectedEdge } from '../../src/lib/app-api/b1-serving-runtime.js';
import { type ServingEvidence, sealedRelease } from '../../src/lib/app-api/b1-evidence.js';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { sealV2 } from '../../src/lib/provisioning/environment-secrets.js';
import { scopedObserverFixture } from '../app-api/scoped-observer-fixture.js';

const teamId = randomUUID(), appA = randomUUID(), appB = randomUUID();
const digest = 'sha256:' + 'd'.repeat(64), gitSha = 'a'.repeat(40);

function edge(callerEnvironment: 'test' | 'prod') {
  const { attempt: a, env } = scopedObserverFixture();
  const { gatewayEnvironmentId } = a;
  const targetEnvironment = callerEnvironment === 'test' ? 'prod' : 'test';
  Object.assign(a, { teamId, callerAppId: appA, targetAppId: appB, method: 'GET', deploymentsReady: true,
    upstreamOrigin: 'https://' + targetEnvironment + '.cn-hangzhou-vpc.fcapp.run' });
  a.caller = { ...a.caller, teamId, appId: appA };
  a.target = { ...a.target, teamId, appId: appB };
  const kind = callerCredentialKind(gatewayEnvironmentId, appA);
  Object.assign(a.callerSecret, { app_id: appA, kind, ciphertext: sealV2({
    appId: appA, appEnvironmentId: a.callerAppEnvironmentId, kind,
  }, a.callerSecret.id!, randomBytes(32).toString('base64url'), env) });

  function endpoint(side: 'caller' | 'target') {
    const identity = a[side];
    const { appId, appEnvironmentId } = identity;
    const id = a[`${side}DeploymentId`], generation = a[`${side}Generation`];
    const functionId = randomUUID(), operationId = randomUUID(), releaseId = randomUUID();
    const revision = JSON.stringify([1, appId, appEnvironmentId, '1', '12', id]);
    a[`${side}Revision`] = revision;
    a[`${side}Generation`] = '12';
    a[`${side}Artifact`] = [generation, digest, 'business-version', gitSha];
    const source = { appId, appEnvironmentId, bindingRevision: '1', commitSha: gitSha,
      treeSha: 'b'.repeat(40), repositoryId: 'gitea:local:1', branch: side === 'caller' ? callerEnvironment : targetEnvironment };
    const locator = 'oss://archive/app-releases/' + appId + '/' + id + '/' + 'c'.repeat(64) + '/code.zip';
    const manifestDigest = 'sha256:' + randomBytes(32).toString('hex');
    const facts = { teamId, scope: { appId, appEnvironmentId, gatewayEnvironmentId }, source,
      currentDeploymentId: id, latestAttemptId: randomUUID(), release: { id: releaseId, appId, manifestDigest },
      deployment: { id, generation, verifiedId: id, environmentId: appEnvironmentId, gitSha,
        artifactDigest: digest, releaseId, configRef: null } };
    const evidence: ServingEvidence = {
      facts, expected: structuredClone(facts), scopedBindings: [structuredClone(identity)],
      snapshot: { teamId, appId, appEnvironmentId, lifecycle: 'active', frozen: false,
        currentDeploymentId: id, bindingRevision: '1', generation: '12', revision },
      sealed: sealedRelease(releaseId, { source, configKeys: [], buildInputDigest: digest,
        declarationDigest: digest, migrationDigest: digest, artifact: { kind: 'zip', locator, digest,
        crc64: '457', versionId: 'oss-version', size: 12 } }, manifestDigest, null,
        'env-deployments/' + appEnvironmentId + '/' + id + '/code.zip', null),
      receipt: { appEnvironmentId, attemptId: id, releaseId, artifactDigest: digest, artifactLocator: locator,
        status: 'succeeded', configRef: null, manifestDigest },
      binding: { teamId, appId, appEnvironmentId, state: 'serving', initial: false, deploymentId: id,
        snapshotRevision: revision, artifact: [...a[`${side}Artifact`]], region: 'cn-hangzhou', profile: null,
        upstreamOrigin: side === 'target' ? a.upstreamOrigin : 'https://caller.cn-hangzhou-vpc.fcapp.run',
        target: { appId, originEnvironmentId: appEnvironmentId, slug: 'demo', fcFunctionName: 'tc-' + appEnvironmentId },
        receipt: { functionId, deployMarker: 'a'.repeat(32), artifactKind: 'fc-zip-checksum', artifactIdentity: '457' },
        callers: side === 'caller' ? [{ binding: structuredClone(identity), secret: structuredClone(a.callerSecret), targets: [a.gatewayHost] }] : [],
        providers: side === 'target' ? [{ binding: structuredClone(identity), key: structuredClone(a.targetPublicKey) }] : [] },
    };
    const selection = { environmentId: appEnvironmentId, operationId, selectionGeneration: '11',
      deploymentId: id, deploymentGeneration: generation, releaseId, functionId, versionId: '3', bindingRevision: '1' };
    const committed = { phase: 'succeeded', status: 'serving', deploymentId: id, versionId: '3', environmentId: appEnvironmentId, functionId,
      bindingRevision: '1', result: { operationId, generation: '11', from: '4', to: '3',
        observedAt: new Date().toISOString(), servingDeploymentId: id } };
    return { evidence, committed, selection };
  }
  const caller = endpoint('caller'), target = endpoint('target');
  const { edgeId, requestId, gatewayGeneration, projectionGeneration, snapshotHash } = a;
  const ack = { edgeId, requestId, gatewayEnvironmentId, gatewayGeneration, projectionGeneration, snapshotHash,
    observedAt: new Date().toISOString(), probe: true, caller: structuredClone(caller.selection),
    target: structuredClone(target.selection) };
  const grant = { state: 'active', edgeId, teamId, gatewayEnvironmentId, routeId: a.routeId,
    method: a.method, path: a.path, bindingVersion: a.bindingVersion,
    callerAppId: appA, callerAppEnvironmentId: a.callerAppEnvironmentId,
    targetAppId: appB, targetAppEnvironmentId: a.targetAppEnvironmentId };
  return { grant, attempt: a, caller, target, ack, env };
}

test('A.Test → B.Prod and A.Prod → B.Test share bytes but never evidence', async () => {
  const x = edge('test'), sibling = edge('prod');
  assert.equal(await matchSelectedEdge(x), true);
  assert.equal(await matchSelectedEdge(sibling), true);
  assert.equal(await matchSelectedEdge({ ...x, caller: sibling.caller }), false);
  assert.equal(await matchSelectedEdge({ ...x, target: sibling.target }), false);
  assert.equal(await matchSelectedEdge({ ...x, ack: sibling.ack }), false);
  assert.equal(await matchSelectedEdge({ ...x, grant: sibling.grant }), false);
  x.grant.state = 'revoked';
  assert.equal(await matchSelectedEdge(x), false);
  assert.equal(await matchSelectedEdge(sibling), true);
});

test('rollback to identical version needs a new ACK even if the deployment and Kong hash match', async () => {
  const x = edge('test');
  assert.equal(await matchSelectedEdge({ ...x, ack: null }), false);
  x.ack.target.selectionGeneration = '7';
  x.ack.target.operationId = randomUUID();
  assert.equal(await matchSelectedEdge(x), false);
  x.ack.target = structuredClone(x.target.selection);
  assert.equal(await matchSelectedEdge(x), true);
  x.ack.gatewayGeneration = '4';
  assert.equal(await matchSelectedEdge(x), false);
});

test('a candidate, recreated function, stale binding or revoked identity cannot serve', async () => {
  for (const side of ['caller', 'target'] as const) {
    const x = edge('test');
    const endpoint = x[side];
    for (const change of [{ phase: 'verified' }, { status: 'candidate' }, { functionId: randomUUID() },
      { bindingRevision: '2' }, { deploymentId: randomUUID() }, { versionId: '5' }, { result: null }]) {
      assert.equal(await matchSelectedEdge({ ...x, [side]: { ...endpoint,
        committed: { ...endpoint.committed, ...change } } }), false);
    }
    endpoint.evidence.scopedBindings = [];
    assert.equal(await matchSelectedEdge(x), false);
  }
});

test('a matching ACK cannot override missing original evidence, a late operation or invalid credentials', async () => {
  const x = edge('test');
  x.target.selection.deploymentGeneration = x.target.selection.selectionGeneration;
  x.ack.target = structuredClone(x.target.selection);
  assert.equal(await matchSelectedEdge(x), false);
  const y = edge('test');
  y.caller.evidence.receipt.status = 'running';
  assert.equal(await matchSelectedEdge(y), false);
  const z = edge('test');
  z.attempt.callerSecret.revoked_at = new Date().toISOString();
  z.caller.evidence.binding.callers[0].secret = structuredClone(z.attempt.callerSecret);
  assert.equal(await matchSelectedEdge(z), false);
  const corrupt = edge('test');
  corrupt.attempt.callerSecret.ciphertext = 'invalid';
  corrupt.caller.evidence.binding.callers[0].secret = structuredClone(corrupt.attempt.callerSecret);
  assert.equal(await matchSelectedEdge(corrupt), false);
  const future = edge('test');
  future.target.selection.selectionGeneration = future.target.committed.result.generation = '13';
  future.ack.target = structuredClone(future.target.selection);
  assert.equal(await matchSelectedEdge(future), false);
});
