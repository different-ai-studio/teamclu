import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  createDeploymentReceiptHandoff, qaCallerCredentialSha256,
  type DeploymentReceiptHandoffScope, type ProviderCheckedDeployment,
} from '../../src/lib/app-api/deployment-receipt-handoff.js';

const callerAppId = '2599f935-4f70-4090-9a2a-71fa42362699';
const targetAppId = '3bfbd199-a447-4f56-888a-b5b838211225';
const teamId = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
const sharedEnvironmentId = '0f2f0e5b-119d-4507-bc38-d73374e95f30';
const token = Buffer.alloc(32, 42).toString('base64url');
const authorization = `Bearer ${token}`;
const password = Buffer.alloc(32, 101).toString('base64url');
const credentialSha256 = createHash('sha256').update(password).digest('hex');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const expiresAt = '2026-12-26T12:12:00.000Z';
const now = () => Date.parse(expiresAt) - 1_000;
const scope: DeploymentReceiptHandoffScope = {
  runId: 'a0000000-0000-4000-8000-000000000001',
  environmentId: 'a0000000-0000-4000-8000-000000000002',
  sharedEnvironmentId,
  teamId,
  expiresAt,
  caller: {
    appId: callerAppId,
    attemptId: 'a0000000-0000-4000-8000-000000000003',
    credentialId: 'a0000000-0000-4000-8000-000000000004',
    credentialSha256,
    fcEndpoint: 'https://qa-caller.cn-hangzhou-vpc.fcapp.run',
  },
  target: {
    appId: targetAppId,
    attemptId: 'a0000000-0000-4000-8000-000000000005',
    fcEndpoint: 'https://qa-target.cn-hangzhou-vpc.fcapp.run',
    keyThumbprint: Buffer.alloc(32, 24).toString('base64url'),
  },
};
const revision = 'a'.repeat(40);
const caller: ProviderCheckedDeployment = {
  appId: callerAppId, teamId, attemptId: scope.caller.attemptId,
  operationId: 'a0000000-0000-4000-8000-000000000006',
  functionName: 'qa-caller', appRevision: revision, buildRevision: revision,
  fcEndpoint: scope.caller.fcEndpoint,
  evidence: { functionId: 'provider-caller', deployMarker: 'b'.repeat(32), artifactKind: 'fc-zip-checksum', artifactIdentity: '123' },
  caller: { id: scope.caller.credentialId, revision: 1, credentialSha256 },
  signingKey: null,
};
const target: ProviderCheckedDeployment = {
  ...caller, appId: targetAppId, attemptId: scope.target.attemptId,
  operationId: 'a0000000-0000-4000-8000-000000000007',
  functionName: 'qa-target', fcEndpoint: scope.target.fcEndpoint,
  evidence: { functionId: 'provider-target', deployMarker: 'c'.repeat(32), artifactKind: 'image-sha256', artifactIdentity: 'd'.repeat(64) },
  caller: null,
  signingKey: { keyId: `${targetAppId}-v1`, revision: 1, thumbprint: scope.target.keyThumbprint },
};

test('projects only isolated A/B evidence and accepts the same authenticated retry', () => {
  const handoff = createDeploymentReceiptHandoff(scope, token, now);
  for (const deployment of [caller, target]) {
    const signed = handoff.sign({
      ...deployment,
      evidence: { ...deployment.evidence, environmentVariables: { hidden: 'provider-secret' } },
      rawProviderResponse: { hidden: 'provider-secret' },
    } as ProviderCheckedDeployment, privateKey);
    assert.deepEqual(signed.receipt, {
      ...deployment, version: 1, runId: scope.runId, environmentId: scope.environmentId,
      sharedEnvironmentId, expiresAt,
    });
    assert.deepEqual(handoff.verify(JSON.parse(JSON.stringify(signed)), publicKey), signed.receipt);
    assert.deepEqual(handoff.verify(signed, publicKey), signed.receipt);
  }
  assert.equal(qaCallerCredentialSha256(password), credentialSha256);
  assert.throws(() => qaCallerCredentialSha256('noncanonical-secret'), /Invalid QA caller credential/);
});

test('rejects mismatched scope, alternate B origins, and surplus inbound data', () => {
  const handoff = createDeploymentReceiptHandoff(scope, token, now);
  const signed = handoff.sign(target, privateKey);
  const wire = signed.receipt;
  for (const modified of [
    { ...wire, version: 2 },
    { ...wire, runId: scope.environmentId },
    { ...wire, teamId: scope.runId },
    { ...wire, environmentId: sharedEnvironmentId },
    { ...wire, sharedEnvironmentId: scope.environmentId },
    { ...wire, expiresAt: '2026-12-26T12:11:59.000Z' },
    { ...wire, attemptId: caller.attemptId },
    { ...wire, appId: caller.appId },
    { ...wire, fcEndpoint: caller.fcEndpoint },
    { ...wire, evidence: { ...wire.evidence, deployMarker: 'raw-provider-config' } },
    { ...wire, evidence: { ...wire.evidence, environmentVariables: {} } },
    { ...wire, caller: caller.caller },
    { ...wire, signingKey: { ...target.signingKey, thumbprint: Buffer.alloc(32).toString('base64url') } },
    { ...wire, operatorPrivateKey: 'surplus' },
  ]) assert.throws(() => handoff.verify({ ...signed, receipt: modified }, publicKey), /Invalid deployment receipt handoff/);
  assert.throws(() => handoff.project({ ...caller, caller: { ...caller.caller!, credentialSha256: 'e'.repeat(64) } }),
    /Invalid deployment receipt handoff/);
});

test('rejects the wrong one-run receiver bearer and stops at the absolute cutoff', () => {
  let time = now();
  const handoff = createDeploymentReceiptHandoff(scope, token, () => time);
  const signed = handoff.sign(caller, privateKey);
  assert.equal(handoff.acceptsBearer(authorization), true);
  for (const unauthorized of [undefined, token, `Bearer ${token}=`, `Bearer ${password}`]) {
    assert.equal(handoff.acceptsBearer(unauthorized), false);
  }
  assert.equal(handoff.matchesAttempt(caller.appId, teamId, caller.attemptId), true);
  assert.equal(handoff.matchesAttempt(caller.appId, teamId, target.attemptId), false);
  time = Date.parse(expiresAt);
  assert.equal(handoff.isActive(), false);
  assert.equal(handoff.matchesAttempt(caller.appId, teamId, caller.attemptId), false);
  assert.equal(handoff.acceptsBearer(authorization), false);
  assert.throws(() => handoff.verify(signed, publicKey), /Invalid deployment receipt handoff/);
  assert.throws(() => handoff.project(caller), /Invalid deployment receipt handoff/);
});

test('requires the original same-team dev Apps and a distinct bounded isolated run', () => {
  for (const invalid of [
    { ...scope, teamId: scope.runId },
    { ...scope, environmentId: sharedEnvironmentId },
    { ...scope, runId: scope.environmentId },
    { ...scope, runId: scope.sharedEnvironmentId },
    { ...scope, sharedEnvironmentId: scope.runId },
    { ...scope, expiresAt: '2026-12-26T12:40:00.000Z' },
    { ...scope, extra: true },
    { ...scope, caller: { ...scope.caller, appId: scope.runId } },
    { ...scope, caller: { ...scope.caller, operatorSecret: 'surplus' } },
    { ...scope, target: { ...scope.target, attemptId: scope.caller.attemptId } },
    { ...scope, target: { ...scope.target, fcEndpoint: 'https://qa-target.cn-shanghai-vpc.fcapp.run' } },
    { ...scope, target: { ...scope.target, fcEndpoint: 'https://qa-target.cn-hangzhou-vpc.fcapp.run/?token=secret' } },
  ]) assert.throws(() => createDeploymentReceiptHandoff(invalid, token, now), /Invalid deployment receipt handoff/);
  for (const invalid of ['', password + '=', 'bearer', null, password])
    assert.throws(() => createDeploymentReceiptHandoff(scope, invalid, now), /Invalid deployment receipt handoff/);
});

test('verify authenticates portable receipts against the pinned run signer without the read bearer', () => {
  const otherPublicKey = generateKeyPairSync('ed25519').publicKey;
  const sender = createDeploymentReceiptHandoff(scope, token, now);
  const receiver = createDeploymentReceiptHandoff(scope, undefined, now);
  const signed = sender.sign(caller, privateKey);
  assert.deepEqual(sender.sign(caller, privateKey), signed);
  assert.equal(receiver.acceptsBearer(authorization), false);
  assert.deepEqual(receiver.verify(JSON.parse(JSON.stringify(signed)), publicKey), sender.project(caller));
  assert.throws(() => receiver.verify(signed, otherPublicKey), /Invalid deployment receipt handoff/);
  assert.throws(() => receiver.verify(signed.receipt, publicKey), /Invalid deployment receipt handoff/);
  assert.throws(() => receiver.verify({ ...signed, receipt: { ...signed.receipt, operationId: target.operationId } }, publicKey),
    /Invalid deployment receipt handoff/);
  assert.throws(() => receiver.verify({ ...signed, signature: signed.signature + '=' }, publicKey), /Invalid deployment receipt handoff/);
  const differentRun = createDeploymentReceiptHandoff({ ...scope, runId: 'a0000000-0000-4000-8000-000000000008' }, undefined, now);
  assert.throws(() => differentRun.verify(signed, publicKey), /Invalid deployment receipt handoff/);
  const differentTargetAttempt = createDeploymentReceiptHandoff({
    ...scope, target: { ...scope.target, attemptId: 'a0000000-0000-4000-8000-000000000009' },
  }, undefined, now);
  assert.throws(() => differentTargetAttempt.verify(signed, publicKey), /Invalid deployment receipt handoff/);
});

test('requires A readback to match its approved private Hangzhou origin', () => {
  const handoff = createDeploymentReceiptHandoff(scope, token, now);
  assert.throws(() => handoff.project({ ...caller, fcEndpoint: scope.target.fcEndpoint }),
    /Invalid deployment receipt handoff/);
});
