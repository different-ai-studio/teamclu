import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { jwtVerify, SignJWT } from 'jose';
import {
  createDeploymentReceiptHandoff, qaCallerCredentialSha256, type ProviderCheckedDeployment,
} from '../../src/lib/app-api/deployment-receipt-handoff.js';
import type { IsolatedDeploymentReceiptScope } from '../../src/lib/app-api/isolated-deployment-receipt-importer.js';
import { createQaAcceptanceManagement } from '../../src/lib/app-api/qa-acceptance-management.js';
import { assertQaTargetReadiness } from '../../src/lib/app-api/qa-deployment-receipt-probe.js';
import {
  runQaDeploymentReceiptAcceptance, type QaHandoffAcceptanceOptions,
} from '../../src/lib/app-api/qa-handoff-acceptance.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';

const uuid = (value: number) => '00000000-0000-4000-8000-' + value.toString().padStart(12, '0');
const A = '2599f935-4f70-4090-9a2a-71fa42362699';
const B = '3bfbd199-a447-4f56-888a-b5b838211225';
const sharedEnvironmentId = '0f2f0e5b-119d-4507-bc38-d73374e95f30';
const teamId = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
const path = '/internal/api/v1/stage-one-qa';
const handoffPath = '/internal/app-api/stage-one/deployment-receipt-handoff';
const ed = generateKeyPairSync('ed25519');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const useLoopbackSockets = process.env.STAGE_ONE_QA_HANDOFF_LOOPBACK === '1';

async function listen(t: TestContext, app: Hono) {
  return new Promise<string>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' },
      address => resolve('http://127.0.0.1:' + address.port));
    server.once('error', reject);
    t.after(() => {
      server.close();
      if ('closeAllConnections' in server) server.closeAllConnections();
    });
  });
}

async function fixture(t: TestContext, fault?: 'changed-receipt' | 'mixed-scope' | 'wrong-ledger' | 'wrong-target-proof' | 'redirect' | 'upstream-404') {
  const trace: string[] = [];
  const callerPassword = Buffer.alloc(32, 1).toString('base64url');
  const handoffBearer = Buffer.alloc(32, 2).toString('base64url');
  const targetOriginTokenBearer = Buffer.alloc(32, 3).toString('base64url');
  const managementBearer = 'fixture-manager-bearer';
  const memberBearer = 'fixture-member-bearer';
  const environmentId = uuid(101), runId = uuid(102), routeId = uuid(103), managerUserId = uuid(104);
  const memberUserId = uuid(110);
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const keyId = B + '-v1';
  const { thumbprint } = validatePublicKeyMetadata({
    environmentId, teamId, appId: B, keyId, revision: 1,
    publicKeyPem: rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  });
  const caller = { appId: A, attemptId: uuid(105), fcEndpoint: 'https://a.cn-hangzhou-vpc.fcapp.run',
    credentialId: uuid(107), credentialSha256: qaCallerCredentialSha256(callerPassword) };
  const target = { appId: B, attemptId: uuid(106), fcEndpoint: 'https://b.cn-hangzhou-vpc.fcapp.run', keyThumbprint: thumbprint };
  const signedScope = { runId, environmentId, sharedEnvironmentId, teamId, expiresAt, caller, target };
  const scope: IsolatedDeploymentReceiptScope = { ...signedScope, callerOperationId: uuid(108), targetOperationId: uuid(109) };
  const handoff = createDeploymentReceiptHandoff(signedScope);
  const deployment = {
    teamId, appRevision: 'a'.repeat(40), buildRevision: 'a'.repeat(40),
    evidence: { functionId: 'fixture-provider-function', deployMarker: 'b'.repeat(32), artifactKind: 'fc-zip-checksum', artifactIdentity: '4321' },
  } as const;
  const depA: ProviderCheckedDeployment = {
    ...deployment, appId: A, operationId: scope.callerOperationId, attemptId: caller.attemptId, functionName: 'qa-a',
    fcEndpoint: caller.fcEndpoint, caller: { id: caller.credentialId, revision: 1, credentialSha256: caller.credentialSha256 },
    signingKey: null,
  };
  const depB: ProviderCheckedDeployment = {
    ...deployment, appId: B, operationId: scope.targetOperationId, attemptId: target.attemptId, functionName: 'qa-b',
    fcEndpoint: target.fcEndpoint, caller: null, signingKey: { keyId, revision: 1, thumbprint },
  };
  const envelope = (dep: ProviderCheckedDeployment) => handoff.sign(dep, ed.privateKey);
  const targetSuccess = { ok: true, callerAppId: A, targetAppId: B, publicKeyThumbprint: thumbprint, basicCredentialsAbsent: true };
  const now = Math.floor(Date.now() / 1000);
  const native = await new SignJWT({ appId: B, originHost: new URL(target.fcEndpoint).hostname })
    .setProtectedHeader({ alg: 'HS256' }).setIssuedAt(now).setExpirationTime(now + 60).sign(Buffer.alloc(32, 7));
  const nativeHeader = 'Bearer ' + native;
  let reads = 0;
  const trustedHandoffOrigin = 'https://trusted-handoff.fixture.test';
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.signal?.aborted, false);
    const headers = new Headers(init?.headers);
    if (url === trustedHandoffOrigin + handoffPath) {
      assert.equal(init?.method, 'GET');
      assert.equal(headers.get('authorization'), 'Bearer ' + handoffBearer);
      assert.equal(init?.body, undefined);
      trace.push('read pair');
      reads++;
      if (fault === 'redirect') return Response.redirect('https://redirect.fixture.test/', 302);
      const second = fault === 'mixed-scope' ? { ...depB, operationId: uuid(998) }
        : fault === 'changed-receipt' && reads === 2 ? { ...depB, evidence: { ...depB.evidence, deployMarker: 'c'.repeat(32) } }
        : depB;
      return Response.json({ receipts: [envelope(second), envelope(depA)] });
    }
    if (url === trustedHandoffOrigin + handoffPath + '/target-origin-token') {
      assert.equal(init?.method, 'POST');
      assert.equal(headers.get('authorization'), 'Bearer ' + targetOriginTokenBearer);
      assert.equal(init?.body, undefined);
      trace.push('mint native B');
      return Response.json({ token: native });
    }
    if (url === target.fcEndpoint + path) {
      assert.equal(init?.method, 'GET');
      assert.equal(headers.get('authorization'), null);
      const signed = headers.get('x-teamclu-origin-token');
      if (!headers.has('x-teamclu-origin-authorization')) {
        trace.push('B denies missing native');
        return Response.json({ errorMessage: 'jwt token is missing' }, { status: 400, headers: { 'x-fc-request-id': 'fixture-fc-request' } });
      }
      assert.equal(headers.get('x-teamclu-origin-authorization'), nativeHeader);
      if (!signed || signed === 'invalid.jwt.value') {
        trace.push(signed ? 'B denies invalid app JWT' : 'B denies missing app JWT');
        return Response.json({ ok: false }, { status: 401 });
      }
      const validated = await jwtVerify(signed, rsa.publicKey, { audience: B, algorithms: ['RS256'], issuer: 'teamclu-app-internal-kong' });
      assert.equal(validated.payload.consumername, A);
      trace.push('B verifies RS256');
      return Response.json(targetSuccess);
    }
    assert.equal(new URL(String(url)).origin, options.managementOrigin);
    return useLoopbackSockets ? fetch(url, init) : management.request(String(url), init);
  };

  let version = 0, gatewayGeneration = 0;
  const mutations = new Map<string, { version: number; desiredGeneration: number; enabled: boolean }>();
  const management = createQaAcceptanceManagement({
    environmentId, routeId, managerUserId, memberUserId, cutoff: expiresAt,
    fetcher: async (_url, init) => {
      const authorization = new Headers(init?.headers).get('Authorization');
      if (authorization === 'Bearer ' + memberBearer) {
        trace.push('member authenticates');
        return Response.json({ items: [{ userId: memberUserId, isCurrent: true }] });
      }
      assert.equal(authorization, 'Bearer ' + managementBearer);
      return Response.json({ items: [{ userId: managerUserId, isCurrent: true }] });
    },
    createRpc: () => async (name, args) => {
      if (name === 'app_api_stage_one_list_routes') {
        assert.equal(version, 0);
        assert.equal(args.p_caller_user_id, managerUserId);
        trace.push('manager reads empty routes');
        return [];
      }
      if (args.p_caller_user_id === memberUserId) {
        throw Object.assign(Error('fixture member unauthorized'), { code: 'PT403' });
      }
      assert.equal(name, 'app_api_stage_one_put_route');
      assert.equal(args.p_caller_user_id, managerUserId);
      assert.deepEqual(args.p_app_allowlist, [A, B]);
      const input = args.p_input as { enabled: boolean; callerAppIds: string[]; method: string; path: string };
      const expectedVersion = Number(args.p_expected_version);
      assert.deepEqual(input, { enabled: expectedVersion === 0, callerAppIds: expectedVersion === 0 ? [A] : [], method: 'GET', path });
      const key = String(args.p_idempotency_key);
      assert.equal(key, 'stage-one-qa-' + runId + '-' + (expectedVersion + 1));
      const previous = mutations.get(key);
      if (!previous) {
        assert.equal(expectedVersion, version);
        mutations.set(key, { version: ++version, desiredGeneration: version + 6, enabled: input.enabled });
      }
      trace.push((input.enabled ? 'G1 PUT' : 'G2 PUT') + (previous ? ' replay' : ''));
      return { id: routeId, targetAppId: B, ...input, ...mutations.get(key), appliedGeneration: null,
        state: 'pending', riskCodes: ['publication_pending'], errorCode: null };
    },
  });

  const gatewayHost = 'isolated-kong.fixture.test';
  const kong = new Hono();
  const correctAuth = 'Basic ' + Buffer.from(`app-${caller.credentialId}:${callerPassword}`).toString('base64');
  const noRoute = { message: 'no Route matched with those values' };
  kong.post(path, c => {
    assert.equal(c.req.header('authorization'), correctAuth);
    assert.equal(c.req.header('x-teamclu-origin-authorization'), nativeHeader);
    trace.push('Kong wrong method 404');
    return c.json(noRoute, 404);
  });
  kong.get(path + '/other', c => {
    assert.equal(c.req.header('authorization'), correctAuth);
    assert.equal(c.req.header('x-teamclu-origin-authorization'), nativeHeader);
    trace.push('Kong wrong path 404');
    return c.json(noRoute, 404);
  });
  kong.get(path, c => {
    assert.equal(c.req.raw.method, 'GET');
    assert.equal(c.req.header('host'), gatewayHost);
    assert.equal(c.req.header('x-teamclu-origin-authorization'), nativeHeader);
    assert.equal(c.req.header('x-teamclu-origin-token'), undefined);
    const auth = c.req.header('authorization');
    if (gatewayGeneration !== 7) {
      assert.equal(auth, correctAuth);
      trace.push(gatewayGeneration === 0 ? 'Kong baseline 404' : 'Kong G2 404');
      if (fault === 'upstream-404' && gatewayGeneration === 8) return c.json(noRoute, 404, { 'x-fc-request-id': 'from-upstream' });
      return c.json(noRoute, 404);
    }
    if (auth !== correctAuth) {
      trace.push(auth ? 'Kong wrong A 401' : 'Kong no A 401');
      return c.json({ message: 'Unauthorized' }, 401);
    }
    trace.push('Kong G1 200');
    return c.json(fault === 'wrong-target-proof' ? { ...targetSuccess, publicKeyThumbprint: 'foreign' } : targetSuccess);
  });

  const options: QaHandoffAcceptanceOptions = {
    scope, handoffPublicKey: ed.publicKey, trustedHandoffOrigin, handoffBearer, targetOriginTokenBearer,
    targetSigningPrivateKey: rsa.privateKey,
    managementOrigin: useLoopbackSockets ? await listen(t, management) : 'http://127.0.0.1:9000', managementBearer, memberBearer,
    kongOrigin: useLoopbackSockets ? await listen(t, kong) : 'http://127.0.0.1:8000', gatewayHost, callerPassword, routeId,
    isolatedDatabaseUrl: 'postgresql://teamclu_stage_one_qa_receipts:dev-fixture-password-does-not-leave@127.0.0.1:5432/teamclu_stage_one_qa_' + environmentId.replaceAll('-', ''),
    isolatedEncryptionKey: Buffer.alloc(32, 4).toString('base64'),
    worker: {
      async start(scope, signal) {
        assert.equal(signal.aborted, false);
        assert.deepEqual(scope, { environmentId, runId, cutoff: expiresAt, callerAppId: A, targetAppId: B,
          method: 'GET', path, generations: [7, 8] });
        assert.equal(version, 1);
        trace.push('start one-shot worker');
      },
      async waitForRelease(scope, generation, signal) {
        assert.equal(signal.aborted, false);
        assert.equal(scope.environmentId, environmentId);
        assert.equal(generation, version + 6);
        trace.push('native release ' + generation);
        gatewayGeneration = generation;
        return { environmentId, generation, publisherInstance: runId, jobId: uuid(generation),
          targetAppId: fault === 'wrong-ledger' ? A : B, snapshotHash: String(generation).repeat(64),
          acknowledgedAt: new Date().toISOString() };
      },
      async waitForExit() {
        trace.push('worker exits');
        return { code: 0, signal: null };
      },
      async stop() {
        trace.push('worker cleanup');
      },
    },
  };
  const run = () => runQaDeploymentReceiptAcceptance(options, {
    fetcher,
    gatewayRequest: useLoopbackSockets ? undefined : async (origin, headers, signal, check) => {
      assert.equal(origin.origin, options.kongOrigin);
      assert.equal(signal.aborted, false);
      const response = await kong.request(new URL(check === 'wrong-path' ? path + '/other' : path, origin), {
        method: check === 'wrong-method' ? 'POST' : 'GET', headers,
      });
      return { status: response.status, body: await response.json(),
        upstreamObserved: response.headers.has('x-fc-request-id') || response.headers.has('x-kong-upstream-latency') };
    },
    openImporter: async ({ checkTargetReadiness, dsn, publicKey }) => {
      assert.equal(dsn, options.isolatedDatabaseUrl);
      const accepted = new Set();
      return {
        async importReceipt(envelope) {
          const receipt = handoff.verify(envelope, publicKey);
          trace.push(receipt.appId === A ? 'import A' : 'import B');
          accepted.add(receipt.appId);
          return receipt;
        },
        async confirmTargetReadiness(envelope) {
          const receipt = handoff.verify(envelope, publicKey);
          assert.deepEqual(accepted, new Set([A, B]));
          const checked = await checkTargetReadiness!(receipt);
          assert.deepEqual(handoff.verify(checked.currentReceipt, publicKey), receipt);
          assertQaTargetReadiness(checked.proof, receipt);
          trace.push('ack B');
          return receipt;
        },
        async close() {
          trace.push('importer cleanup');
        },
      };
    },
  });
  return { trace, run, mutations };
}

test('verified A/B receipts gate the normal loopback PUTs, bounded native releases and same-A gateway probes', async t => {
  const { run, trace, mutations } = await fixture(t);
  const result = await run();
  assert.equal(result.grant.generation, 7);
  assert.equal(result.revoke.generation, 8);
  assert.equal(result.proxyWithdrawalChecksAt.length, 3);
  for (const value of [result.memberDeniedAt, result.managerGrantAt, result.grant.acknowledgedAt, result.proxyAllowedAt,
    result.managerDisableAt, result.revoke.acknowledgedAt, ...result.proxyWithdrawalChecksAt]) {
    assert.equal(new Date(value).toISOString(), value);
  }
  assert.equal(mutations.size, 2);
  assert.deepEqual(trace, [
    'read pair', 'import A', 'import B', 'mint native B', 'B verifies RS256', 'B denies missing app JWT',
    'B denies invalid app JWT', 'B denies missing native', 'read pair', 'ack B', 'mint native B', 'Kong baseline 404',
    'manager reads empty routes', 'member authenticates', 'manager reads empty routes',
    'G1 PUT', 'G1 PUT replay', 'start one-shot worker', 'native release 7', 'mint native B', 'Kong G1 200',
    'Kong no A 401', 'Kong wrong A 401', 'Kong wrong method 404', 'Kong wrong path 404',
    'G2 PUT', 'G2 PUT replay', 'native release 8', 'mint native B',
    'Kong G2 404', 'Kong G2 404', 'Kong G2 404', 'Kong G2 404', 'worker exits', 'worker cleanup', 'importer cleanup',
  ]);
});

test('a changed signed B readback after the probe prevents readiness ACK and the first PUT', async t => {
  const { run, trace, mutations } = await fixture(t, 'changed-receipt');
  await assert.rejects(run(), /B provider readiness and fresh receipt acknowledgment/);
  assert.equal(mutations.size, 0);
  assert.equal(trace.at(-1), 'importer cleanup');
  assert.equal(trace.includes('ack B'), false);
});

for (const fault of ['mixed-scope', 'redirect'] as const) test(`a ${fault} handoff is rejected before import`, async t => {
  const { run, trace } = await fixture(t, fault);
  await assert.rejects(run(), /trusted A\/B receipt verification/);
  assert.deepEqual(trace, ['read pair']);
});

for (const [fault, stage] of [['wrong-ledger', /G1 scoped native release/], ['wrong-target-proof', /G1 Kong allow and deny checks/]] as const) {
  test(`a ${fault} release check fails and stops the disposable worker`, async t => {
    const { run, trace, mutations } = await fixture(t, fault);
    await assert.rejects(run(), stage);
    assert.equal(mutations.size, 1);
    assert.deepEqual(trace.slice(-2), ['worker cleanup', 'importer cleanup']);
  });
}

test('an upstream 404 cannot qualify as a Kong withdrawal', async t => {
  const { run, trace, mutations } = await fixture(t, 'upstream-404');
  await assert.rejects(run(), /G2 Kong route withdrawal/);
  assert.equal(mutations.size, 2);
  assert.equal(trace.includes('worker exits'), false);
});
