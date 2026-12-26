import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { createAdaptorServer } from '@hono/node-server';
import { createApp, createDeploymentReceiptHandoffApp } from '../../src/app.js';
import { getFunctionForVerification, makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import { originJwks, ORIGIN_VERSION_CLAIM_MAPPING } from '../../src/lib/apps-origin-auth.js';
import {
  createDeploymentReceiptHandoff, qaCallerCredentialSha256, type DeploymentReceiptHandoffScope,
} from '../../src/lib/app-api/deployment-receipt-handoff.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { readDeploymentReceiptHandoffConfig } from '../../src/lib/routes/app-api-deployment-receipt-handoff.js';
import type { DeploymentReceiptHandoffSources } from '../../src/lib/supabase-repo/app-api-deployment-receipt-handoff.js';

const PATH = '/internal/app-api/stage-one/deployment-receipt-handoff';
const ORIGIN_PATH = `${PATH}/target-origin-token`;
const TARGET = '3bfbd199-a447-4f56-888a-b5b838211225';
const TEAM = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const signing = generateKeyPairSync('ed25519');
const targetKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
const secret = () => randomBytes(32).toString('base64url');

function fixture() {
  let now = NOW;
  const bearer = secret();
  const originBearer = secret();
  const qaPassword = secret();
  const sharedPassword = secret();
  const environmentId = randomUUID();
  const { thumbprint, jwks } = validatePublicKeyMetadata({
    teamId: TEAM, appId: TARGET, environmentId, keyId: `${TARGET}-v1`, revision: 1,
    publicKeyPem: targetKey.export({ format: 'pem', type: 'spki' }).toString(),
  });
  const scope: DeploymentReceiptHandoffScope = {
    runId: randomUUID(), environmentId, teamId: TEAM, sharedEnvironmentId: '0f2f0e5b-119d-4507-bc38-d73374e95f30',
    expiresAt: new Date(NOW + 120_000).toISOString(),
    caller: {
      appId: '2599f935-4f70-4090-9a2a-71fa42362699', attemptId: randomUUID(),
      credentialId: randomUUID(), credentialSha256: qaCallerCredentialSha256(qaPassword),
      fcEndpoint: 'https://qa-caller.cn-hangzhou-vpc.fcapp.run',
    },
    target: { appId: TARGET, attemptId: randomUUID(), fcEndpoint: 'https://qa-target.cn-hangzhou-vpc.fcapp.run', keyThumbprint: thumbprint },
  };
  const apps: Awaited<ReturnType<DeploymentReceiptHandoffSources['readApps']>> = [scope.caller, scope.target].map(role => ({
    id: role.appId, team_id: TEAM, slug: 'qa', app_code: null, function_naming_mode: 'legacy', infra_profile: 'default',
    runtime: 'zip', fc_region: 'cn-hangzhou', fc_function_name: `app-${role.appId}`, fc_endpoint: role.fcEndpoint,
    deploy_attempt_id: role.attemptId, deployed_revision: 'a'.repeat(40), updated_at: new Date(NOW).toISOString(),
  }));
  const receipts: Awaited<ReturnType<DeploymentReceiptHandoffSources['readReceipts']>> = apps.map(app => ({
    operation_id: randomUUID(), attempt_id: app.deploy_attempt_id, environment_id: scope.sharedEnvironmentId,
    app_id: app.id, team_id: app.team_id, app_revision: app.deployed_revision, build_revision: app.deployed_revision,
    function_name: app.fc_function_name, provider_function_id: `fc-${app.id}`, provider_deploy_marker: randomBytes(16).toString('hex'),
    artifact_kind: 'fc-zip-checksum', artifact_identity: '18446744073709551615',
    caller_id: app.id === scope.caller.appId ? randomUUID() : null,
    public_key_thumbprint: app.id === TARGET ? secret() : null,
  }));
  const provider = receipts.map((receipt, index) => ({
    functionName: receipt.function_name, functionId: receipt.provider_function_id, codeChecksum: receipt.artifact_identity,
    state: 'Active', lastUpdateStatus: 'Successful', runtime: 'custom.debian10',
    environmentVariables: {
      TEAMCLU_DEPLOY_MARKER: receipt.provider_deploy_marker,
      TEAMCLU_INTERNAL_API_DEPLOY_REVISION: receipt.app_revision,
      TEAMCLU_INTERNAL_API_BUILD_REVISION: receipt.build_revision,
      TEAMCLU_INTERNAL_API_PASSWORD: index === 0 ? sharedPassword : undefined,
      QA_INTERNAL_API_USERNAME: index === 0 ? `app-${scope.caller.credentialId}` : undefined,
      QA_INTERNAL_API_PASSWORD: index === 0 ? qaPassword : undefined,
      QA_INTERNAL_JWK: index === 1 ? JSON.stringify(jwks.keys[0]) : undefined,
      UNRELATED_SERVICE_SECRET: 'do-not-export-provider-configuration',
    },
  }));
  const env = {
    APP_API_GATEWAY_ENVIRONMENT_ID: scope.sharedEnvironmentId,
    APP_API_DEPLOYMENT_RECEIPT_HANDOFF_PORT: '9001',
    APP_API_DEPLOYMENT_RECEIPT_HANDOFF_SCOPE: JSON.stringify(scope),
    APP_API_DEPLOYMENT_RECEIPT_HANDOFF_BEARER: bearer,
    APP_API_DEPLOYMENT_RECEIPT_HANDOFF_SIGNING_KEY_PEM: signing.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    APP_API_DEPLOYMENT_RECEIPT_HANDOFF_ORIGIN_TOKEN_BEARER: originBearer,
  };
  const config = readDeploymentReceiptHandoffConfig(env, () => now)!;
  let factories = 0;
  let appReads = 0;
  const readFunctions: string[] = [];
  const mints: { appId: string; now: Date }[] = [];
  const sources: DeploymentReceiptHandoffSources = {
    async readApps() { appReads++; return structuredClone(apps); },
    async readReceipts() { return receipts; },
    async readFunction(app) { readFunctions.push(app.id); return provider.find(body => body.functionName === app.fc_function_name)!; },
    async readPrivateOrigin(app, _signal, auditEntrypoints) {
      return {
        endpoint: app.fc_endpoint,
        security: auditEntrypoints
          ? { status: 'protected', customDomainAuth: 'none', internetUrlDisabled: true, httpsOnly: true, driftFields: [] }
          : undefined,
        mintToken: async now => {
          mints.push({ appId: app.id, now });
          return 'simulated-trusted-native-token';
        },
      };
    },
  };
  const privateApp = createDeploymentReceiptHandoffApp(config, () => { factories++; return sources; });
  const auth = (token = bearer) => ({ authorization: `Bearer ${token}` });
  return {
    bearer, originBearer, env, config, scope, qaPassword, sharedPassword, apps, receipts, provider, sources, privateApp, auth,
    factories: () => factories, appReads: () => appReads, readFunctions, mints, setTime: (newTime: number) => { now = newTime; },
  };
}

test('normal Cloud API and unconfigured service expose no receipt handoff', async () => {
  assert.equal(readDeploymentReceiptHandoffConfig({}), null);
  const f = fixture();
  const original = createApp({ createRepository: () => ({}), createAuthRepository: () => ({}) });
  assert.equal((await original.request(PATH, { headers: f.auth() })).status, 404);
  assert.equal((await original.request(ORIGIN_PATH, { method: 'POST', headers: f.auth(f.originBearer) })).status, 404);
  assert.throws(() => readDeploymentReceiptHandoffConfig({ ...f.env, APP_API_DEPLOYMENT_RECEIPT_HANDOFF_BEARER: undefined }, () => NOW));
  assert.throws(() => readDeploymentReceiptHandoffConfig({ ...f.env, APP_API_GATEWAY_ENVIRONMENT_ID: f.scope.environmentId }, () => NOW));
  assert.throws(() => readDeploymentReceiptHandoffConfig({ ...f.env, APP_API_DEPLOYMENT_RECEIPT_HANDOFF_HOST: '0.0.0.0' }, () => NOW));
  assert.throws(() => readDeploymentReceiptHandoffConfig({ ...f.env, APP_API_DEPLOYMENT_RECEIPT_HANDOFF_HOST: '::' }, () => NOW));
  assert.throws(() => readDeploymentReceiptHandoffConfig({ ...f.env, APP_API_DEPLOYMENT_RECEIPT_HANDOFF_ORIGIN_TOKEN_BEARER: f.bearer }, () => NOW));
});

test('authorize before constructing clients and issue two portable receipts', async () => {
  const f = fixture();
  assert.equal((await f.privateApp.request(PATH)).status, 401);
  assert.equal((await f.privateApp.request(PATH, { headers: f.auth(f.originBearer) })).status, 401);
  assert.equal((await f.privateApp.request(PATH, { method: 'HEAD', headers: f.auth() })).status, 405);
  assert.equal((await f.privateApp.request(`${PATH}?attemptId=${f.scope.caller.attemptId}`, { headers: f.auth() })).status, 400);
  assert.equal(f.factories(), 0);

  const response = await f.privateApp.request(PATH, { headers: f.auth() });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  for (const secret of [f.bearer, f.originBearer, f.qaPassword, f.sharedPassword, 'do-not-export-provider-configuration', f.receipts[0].caller_id!]) {
    assert.equal(text.includes(secret), false);
  }
  const verifier = createDeploymentReceiptHandoff(f.scope, undefined, () => NOW);
  const receipts = JSON.parse(text).receipts.map((value: unknown) => verifier.verify(value, signing.publicKey));
  assert.deepEqual(receipts.map(receipt => receipt.appId), [f.scope.caller.appId, TARGET]);
  assert.equal(receipts[0].caller.credentialSha256, f.scope.caller.credentialSha256);
  assert.equal(receipts[1].signingKey.thumbprint, f.scope.target.keyThumbprint);
  assert.equal(f.factories(), 1);
  assert.equal(f.appReads(), 2);
});

test('reject mismatched provider facts, shared credential reuse, and superseding deployment', async t => {
  const scenarios: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['provider marker', f => { f.provider[0].environmentVariables.TEAMCLU_DEPLOY_MARKER = 'c'.repeat(32); }],
    ['provider artifact', f => { f.provider[1].codeChecksum = '123'; }],
    ['provider function', f => { f.provider[1].functionId = 'other-provider-function'; }],
    ['provider trigger', f => {
      f.sources.readPrivateOrigin = async () => ({ endpoint: 'https://other.cn-hangzhou-vpc.fcapp.run', mintToken: async () => 'unexpected' });
    }],
    ['caller password', f => { f.provider[0].environmentVariables.QA_INTERNAL_API_PASSWORD = secret(); }],
    ['shared caller password reuse', f => { f.provider[0].environmentVariables.TEAMCLU_INTERNAL_API_PASSWORD = f.qaPassword; }],
    ['shared caller identifier reuse', f => { f.receipts[0].caller_id = f.scope.caller.credentialId; }],
    ['shared target public key reuse', f => { f.receipts[1].public_key_thumbprint = f.scope.target.keyThumbprint; }],
    ['QA target public key mismatch', f => { f.provider[1].environmentVariables.QA_INTERNAL_JWK = '{}'; }],
    ['attempt superseded during provider readback', f => {
      const original = f.sources.readFunction;
      f.sources.readFunction = async (app, signal) => {
        const body = await original(app, signal);
        f.apps[0].deploy_attempt_id = randomUUID();
        return body;
      };
    }],
  ];
  for (const [name, mutate] of scenarios) {
    await t.test(name, async () => {
      const f = fixture();
      mutate(f);
      const response = await f.privateApp.request(PATH, { headers: f.auth() });
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: 'deployment_evidence_mismatch' });
    });
  }
});

test('native token uses its own bearer and fresh B readback before the final minute', async () => {
  const f = fixture();
  const request = (token = f.originBearer, body?: string) => f.privateApp.request(ORIGIN_PATH, { method: 'POST', headers: f.auth(token), body });
  assert.equal((await request(f.bearer)).status, 401);
  assert.equal((await request(f.originBearer, 'unexpected')).status, 400);
  assert.equal(f.factories(), 0);

  const good = await request();
  assert.equal(good.status, 200);
  assert.deepEqual(await good.json(), { token: 'simulated-trusted-native-token' });
  assert.deepEqual(f.readFunctions, [TARGET]);
  assert.deepEqual(f.mints, [{ appId: TARGET, now: new Date(NOW) }]);

  const read = f.sources.readFunction;
  f.setTime(NOW + 59_000);
  f.sources.readFunction = async (app, signal) => { f.setTime(NOW + 60_001); return await read(app, signal); };
  assert.equal((await request()).status, 409);
  assert.equal(f.mints.length, 1);
  assert.equal((await request()).status, 409);
  assert.equal(f.factories(), 2);
  f.setTime(NOW + 120_000);
  assert.equal((await request()).status, 401);
  assert.equal((await f.privateApp.request(PATH, { headers: f.auth() })).status, 401);
});

test('native token requires a complete audit with no alternate HTTP ingress', async t => {
  for (const drift of ['extraHttpTriggers', 'customDomainAliases', 'listCustomDomains']) {
    await t.test(drift, async () => {
      const f = fixture();
      const read = f.sources.readPrivateOrigin;
      f.sources.readPrivateOrigin = async (app, signal, audit) => {
        assert.equal(audit, true);
        const origin = await read(app, signal, audit);
        origin.security.status = drift === 'listCustomDomains' ? 'unavailable' : 'drift';
        origin.security.driftFields = [drift];
        return origin;
      };
      const response = await f.privateApp.request(ORIGIN_PATH, { method: 'POST', headers: f.auth(f.originBearer) });
      assert.equal(response.status, 409);
      assert.deepEqual(f.mints, []);
    });
  }
});

test('provider read crossing the absolute cutoff or request budget never signs or mints', async () => {
  const f = fixture();
  let signs = 0;
  const sign = f.config.handoff.sign;
  f.config.handoff.sign = (...args) => { signs++; return sign(...args); };
  const read = f.sources.readFunction;
  f.setTime(NOW + 115_000);
  f.sources.readFunction = async (app, signal) => {
    assert.ok(signal instanceof AbortSignal);
    f.setTime(NOW + 120_000);
    return await read(app, signal);
  };
  assert.equal((await f.privateApp.request(PATH, { headers: f.auth() })).status, 503);
  assert.equal(signs, 0);

  f.setTime(NOW);
  f.sources.readFunction = async (app, signal) => {
    f.setTime(NOW + 15_001);
    return await read(app, signal);
  };
  assert.equal((await f.privateApp.request(ORIGIN_PATH, { method: 'POST', headers: f.auth(f.originBearer) })).status, 503);
  assert.deepEqual(f.mints, []);
});

test('bounded Alibaba readback audits both trigger and custom-domain alternatives', async () => {
  const target = { appId: TARGET, slug: 'qa-target' };
  const name = 'qa-target';
  const endpoint = 'https://qa-target.cn-hangzhou-vpc.fcapp.run';
  const config = { activeKey: { version: 'v1', masterKey: randomBytes(32) }, routeDomain: 'origins.example.test' };
  const runtimeOptions: unknown[] = [];
  const client = {
    async getFunctionWithOptions(_name, _request, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { functionName: name } };
    },
    async getTriggerWithOptions(_name, _trigger, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { httpTrigger: { urlIntranet: endpoint }, triggerConfig: JSON.stringify({
        authType: 'jwt', disableURLInternet: true,
        authConfig: {
          TokenLookup: 'header:X-Teamclu-Origin-Authorization:Bearer ',
          ClaimPassBy: ORIGIN_VERSION_CLAIM_MAPPING, JWKS: originJwks(config, target.appId),
        },
      }) } };
    },
    async listTriggersWithOptions(_name, _request, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { triggers: [{ triggerName: 'extra', triggerType: 'http' }] } };
    },
    async listCustomDomainsWithOptions(_request, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { customDomains: [{ domainName: 'alternate.example.test', routeConfig: { routes: [{ functionName: name }] } }] } };
    },
  };
  const ops = makeFcOps(client, { bucket: 'fixture', role: undefined, region: 'cn-hangzhou', originAuth: config });
  const signal = AbortSignal.timeout(500);
  assert.equal((await getFunctionForVerification(client, name, signal)).body.functionName, name);
  const summary = await ops.readPrivateOriginSecurity(name, target, endpoint, signal);
  assert.equal(summary.status, 'drift');
  assert.deepEqual(summary.driftFields, ['extraHttpTriggers', 'customDomainAliases']);
  assert.equal(runtimeOptions.length, 4);
  for (const options of runtimeOptions) {
    assert.deepEqual(options, { connectTimeout: 4000, readTimeout: 8000, autoretry: false, maxAttempts: 1 });
  }
});

test('Node HTTP adapter accepts a bodyless native mint request', async () => {
  const f = fixture();
  const adapter = createAdaptorServer({ fetch: f.privateApp.fetch });
  const chunks: Buffer[] = [];
  const wire = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const finished = once(wire, 'finish');
  adapter.emit('connection', wire);
  wire.push(`POST ${ORIGIN_PATH} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${f.originBearer}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  await finished;
  const [headers, body] = Buffer.concat(chunks).toString().split('\r\n\r\n');
  assert.match(headers, /^HTTP\/1\.1 200 /);
  assert.deepEqual(JSON.parse(body), { token: 'simulated-trusted-native-token' });
});
