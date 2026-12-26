import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { jwtVerify, SignJWT } from 'jose';
import type { DeploymentReceiptHandoff } from '../../src/lib/app-api/deployment-receipt-handoff.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { assertQaTargetReadiness, verifyQaTargetReadiness } from '../../src/lib/app-api/qa-deployment-receipt-probe.js';

const A = '2599f935-4f70-4090-9a2a-71fa42362699';
const B = '3bfbd199-a447-4f56-888a-b5b838211225';
const teamId = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
const environmentId = '00000000-0000-4000-8000-000000000901';
const origin = 'https://qa-b-vpc-example.cn-hangzhou-vpc.fcapp.run';
const time = 1798260000000;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyId = B + '-v1';
const { thumbprint } = validatePublicKeyMetadata({
  environmentId, teamId, appId: B, keyId, revision: 1,
  publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
});
const receipt: DeploymentReceiptHandoff = {
  version: 1, environmentId, sharedEnvironmentId: '0f2f0e5b-119d-4507-bc38-d73374e95f30',
  runId: '00000000-0000-4000-8000-000000000902', teamId, expiresAt: new Date(time + 120_000).toISOString(),
  appId: B, attemptId: '00000000-0000-4000-8000-000000000903', operationId: '00000000-0000-4000-8000-000000000904',
  functionName: 'qa-b', appRevision: 'a'.repeat(40), buildRevision: 'a'.repeat(40), fcEndpoint: origin,
  evidence: { functionId: 'fixture-fc-id', deployMarker: 'a'.repeat(32), artifactKind: 'fc-zip-checksum', artifactIdentity: '9184' },
  caller: null, signingKey: { keyId, revision: 1, thumbprint },
};

async function nativeToken(appId = B) {
  return new SignJWT({ appId, originHost: new URL(origin).hostname })
    .setProtectedHeader({ alg: 'HS256' }).setIssuedAt(time / 1000).setExpirationTime(time / 1000 + 60)
    .sign(Buffer.alloc(32, 7));
}

function fixture(expectedNativeToken: string, { invalidProviderResponse = false } = {}) {
  const observed: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(input, origin + '/internal/api/v1/stage-one-qa');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    const provider = headers.get('X-Teamclu-Origin-Authorization');
    const internal = headers.get('X-TeamClu-Origin-Token');
    assert.equal(headers.get('Authorization'), null);
    if (!provider) {
      observed.push('missing native');
      assert.ok(internal && internal !== 'invalid.jwt.value');
      return Response.json({ errorMessage: invalidProviderResponse ? 'unrelated error' : 'the jwt token is missing' },
        { status: 400, headers: { 'x-fc-request-id': 'fixture-provider-request' } });
    }
    assert.equal(provider, 'Bearer ' + expectedNativeToken);
    if (!internal || internal === 'invalid.jwt.value') {
      observed.push(internal ? 'invalid app' : 'missing app');
      return Response.json({ ok: false }, { status: 401 });
    }
    observed.push('valid issuer');
    const verified = await jwtVerify(internal, publicKey, {
      algorithms: ['RS256'], audience: B, issuer: 'teamclu-app-internal-kong', currentDate: new Date(time),
    });
    assert.equal(verified.payload.consumername, A);
    assert.equal(verified.protectedHeader.kid, keyId);
    return Response.json({ ok: true, callerAppId: A, targetAppId: B, publicKeyThumbprint: thumbprint, basicCredentialsAbsent: true });
  };
  return { fetcher, observed };
}

test('the B readiness witness binds signed RS256 and both denial layers to the exact receipt', async () => {
  const token = await nativeToken();
  const { fetcher, observed } = fixture(token);
  const proof = await verifyQaTargetReadiness(receipt, { bSigningPrivateKey: privateKey, nativeOriginToken: token, fetcher, now: () => time });
  assert.deepEqual(observed, ['valid issuer', 'missing app', 'invalid app', 'missing native']);
  assert.match(assertQaTargetReadiness(proof, receipt, () => time), /^[0-9a-f]{64}$/);
  assert.throws(() => assertQaTargetReadiness({}, receipt, () => time));
  assert.throws(() => assertQaTargetReadiness(proof, { ...receipt, evidence: { ...receipt.evidence, deployMarker: 'b'.repeat(32) } }, () => time));
  assert.throws(() => assertQaTargetReadiness(proof, receipt, () => time + 60_000));
});

test('foreign scope and a generic native 400 cannot produce an operator readiness witness', async () => {
  const token = await nativeToken();
  const { fetcher, observed } = fixture(token, { invalidProviderResponse: true });
  const verify = (value: DeploymentReceiptHandoff, native: string = token) => verifyQaTargetReadiness(value, {
    bSigningPrivateKey: privateKey, nativeOriginToken: native, fetcher, now: () => time,
  });
  await assert.rejects(verify({ ...receipt, fcEndpoint: 'https://example.com' }), /QA target readiness probe failed/);
  await assert.rejects(verify(receipt, await nativeToken(A)), /QA target readiness probe failed/);
  assert.deepEqual(observed, []);
  await assert.rejects(verify(receipt), /QA target readiness probe failed/);
  assert.deepEqual(observed, ['valid issuer', 'missing app', 'invalid app', 'missing native']);
});
