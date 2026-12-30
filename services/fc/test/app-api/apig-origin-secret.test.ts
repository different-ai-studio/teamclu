import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../src/app.js';
import { stripStageOneDeployEnv } from '../../src/lib/app-api/deploy-receipt.js';
import * as secrets from '../../src/lib/provisioning/environment-secrets.js';
import { makeCatalogRepo } from '../../src/lib/supabase-repo/app-api-catalog.js';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { deployment } from './b1-deployment-fixture.js';

const key = 'TEAMCLU_INTERNAL_ORIGIN_KEY';
const value = Buffer.alloc(32, 7).toString('base64url');

function provider() {
  const f = deployment(false, true);
  f.row.providers = [];
  const { appId, appEnvironmentId } = f.target;
  const scope = { appId, appEnvironmentId, kind: 'app_api_origin_key' };
  const id = randomUUID();
  const originSecret = {
    id, app_id: appId, app_environment_id: appEnvironmentId, kind: scope.kind, encryption_version: 2,
    credential_revision: 2, revoked_at: null, ciphertext: secrets.sealV2(scope, id, value, f.deps.env),
  };
  Object.assign(f.row, { originSecret });
  return { ...f, originSecret, scope };
}

test('confirmed first provider deployment needs no consumer, pins revision and never exports the key', async t => {
  t.after(installOriginEnv());
  const f = provider();
  const op = await f.prepare(false);
  f.input.b1Deployment = op!.source;
  const result = await f.release();
  const variables = f.writes[0];
  assert.equal(variables[key], value);
  const receipt = op!.gateway(result.deploymentEvidence, variables, f.deps.env);
  assert.doesNotMatch(JSON.stringify([receipt, result]), /ORIGIN_KEY/);
  assert.ok(!JSON.stringify(receipt).includes(value));
  assert.throws(() => op!.gateway(result.deploymentEvidence, { ...variables, [key]: 'wrong' }, f.deps.env));
  stripStageOneDeployEnv(variables);
  assert.equal(variables[key], undefined);
});

test('old user variables cannot inject the origin key on an ordinary deploy', async t => {
  t.after(installOriginEnv());
  const f = deployment();
  f.input.userEnv = { [key]: 'forged', OK: 'normal' };
  await assert.rejects(f.release(), { code: 'env_key_reserved' });
  assert.equal(f.writes.length, 0);
});

test('reset during archive check and foreign, deleted or corrupt keys fail before dispatch', async t => {
  t.after(installOriginEnv());
  for (const change of ['reset', 'foreign', 'deleted', 'corrupt']) {
    const f = provider();
    if (change === 'foreign') f.originSecret.app_environment_id = randomUUID();
    if (change === 'deleted') Object.assign(f.originSecret, { revoked_at: 'now' });
    if (change === 'corrupt') f.originSecret.ciphertext = value;
    if (change === 'reset') f.archive.check = (_, __, checksum) => {
      f.originSecret.credential_revision++;
      return checksum;
    };
    const op = await f.prepare(false);
    f.input.b1Deployment = op!.source;
    await assert.rejects(f.release(), (error: Error) => !String(error).includes(value) &&
      (error as any).providerOutcome === 'not_written');
    assert.equal(f.writes.length, 0);
  }
});

test('explicit environment drafts send independent sealed candidates to one atomic RPC', async t => {
  t.after(installOriginEnv());
  const env = provider().deps.env!;
  const appId = randomUUID(), appEnvironmentId = randomUUID(), actor = randomUUID();
  const gatewayEnvironmentId = randomUUID();
  const candidates: any[] = [];
  const app = createApp({
    stageOneManagement: { environmentId: randomUUID(), defaultAccess: true },
    createAuthRepository: () => ({}),
    createRepository: () => makeCatalogRepo({
      env: { ...env, APP_API_APIG_ADMISSION_ENABLED: 'true',
        APP_API_APIG_CONFIG: JSON.stringify({ gatewayEnvironmentId, instanceId: 'gw', httpApiId: 'api',
          environmentId: 'env', accountId: '123', region: 'cn-hangzhou',
          domainIds: { [appEnvironmentId + '.internal.example']: 'dom' },
          privateSuffix: 'internal.example', privateDnsVerified: true, quotaVerified: true }) },
      getCurrentUser: async () => ({ data: { user: { id: actor } } }),
      serviceRoleClient: async () => ({
        async rpc(name, args) {
          assert.equal(args.p_input.gatewayEnvironmentId, gatewayEnvironmentId);
          if (args.p_action === 'validate') return { data: { version: 0 } };
          assert.equal(name, 'app_api_origin_catalog');
          assert.equal(args.p_caller_user_id, actor);
          assert.equal(args.p_app_environment_id, appEnvironmentId);
          assert.equal(args.p_app_id, appId);
          assert.equal(args.p_input.appEnvironmentId, undefined);
          candidates.push(args.p_candidate);
          return { data: { version: 1, ciphertext: 'hidden', [key]: value } };
        },
      }),
    }),
  });
  const content = JSON.stringify({ openapi: '3.0.3', info: { title: 'Demo', version: '1' },
    paths: { '/internal/api/v2/demo': { get: { responses: { '200': { description: 'OK' } } } } } });
  const draft = () => app.request('/v1/apps/' + appId + '/internal-api/documents', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json', 'idempotency-key': 'draft' },
    body: JSON.stringify({ appEnvironmentId, content, expectedVersion: 0 }),
  });
  for (const res of await Promise.all([draft(), draft()])) {
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { version: 1 });
  }
  assert.equal(candidates.length, 2);
  const values = candidates.map(candidate => {
    const scope = { appId, appEnvironmentId, kind: 'app_api_origin_key' };
    return secrets.openScoped(scope, { ...candidate, app_id: appId, app_environment_id: appEnvironmentId,
      kind: scope.kind, credential_revision: 1, revoked_at: null, encryption_version: 2 }, env);
  });
  assert.notEqual(values[0], values[1]);
  for (const candidate of values) assert.match(candidate, /^[\w-]{43}$/);
});

test('reset retries use the same revision, return metadata only and sanitize database errors', async () => {
  const f = provider();
  const { appId, appEnvironmentId } = f.scope;
  const user = randomUUID();
  let failure = false;
  const db = {
    async rpc(name: string, args: any) {
      assert.equal(name, 'app_api_origin_secret');
      assert.equal(args.p_app_id, appId);
      assert.equal(args.p_app_environment_id, appEnvironmentId);
      if (args.p_action === 'read') return { data: f.originSecret, error: null };
      assert.equal(args.p_user_id, user);
      assert.equal(args.p_action, 'reset');
      assert.equal(args.p_expected_revision, 2);
      assert.equal(args.p_candidate.id, f.originSecret.id);
      if (failure) throw Error(value);
      if (f.originSecret.credential_revision === 2) {
        Object.assign(f.originSecret, args.p_candidate, { credential_revision: 3 });
      }
      return { data: f.originSecret, error: null };
    },
  };
  const reset = () => secrets.resetOriginKey(db, { appId, appEnvironmentId, userId: user, expectedRevision: 2 }, f.deps.env);
  assert.deepEqual(await reset(), { revision: 3 });
  const winner = f.originSecret.ciphertext;
  assert.deepEqual(await reset(), { revision: 3 });
  assert.equal(f.originSecret.ciphertext, winner);
  assert.notEqual(secrets.openScoped(f.scope, f.originSecret, f.deps.env), value);
  failure = true;
  await assert.rejects(reset(), (error: Error) => !String(error).includes(value));
});

test('APIG alone supports explicit enrollment and rejects missing environment or closed admission', async t => {
  const appId = randomUUID(), appEnvironmentId = randomUUID(), gatewayEnvironmentId = randomUUID();
  const settings = {
    APP_API_CATALOG_ACCESS_ENABLED: 'false',
    APP_API_APIG_ADMISSION_ENABLED: 'true',
    APP_API_APIG_CONFIG: JSON.stringify({ gatewayEnvironmentId, instanceId: 'gw', httpApiId: 'api',
      environmentId: 'env', accountId: '123', region: 'cn-hangzhou',
      domainIds: { [appEnvironmentId + '.internal.example']: 'dom' },
      privateSuffix: 'internal.example', privateDnsVerified: true, quotaVerified: true }),
  };
  for (const [name, setting] of Object.entries(settings)) {
    const old = process.env[name];
    process.env[name] = setting;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  const content = JSON.stringify({ openapi: '3.0.3', info: { title: 'Demo', version: '1' },
    paths: { '/internal/api/v1/demo': { get: { responses: { '200': { description: 'OK' } } } } } });
  const request = (scope: object, publish = false) => createApp({
    stageOneManagement: null,
    createAuthRepository: () => ({}),
    createRepository: () => ({
      async catalog(action, provider, input) {
        assert.equal(provider.appEnvironmentId, appEnvironmentId);
        assert.equal(input.gatewayEnvironmentId, gatewayEnvironmentId);
        return { version: action === 'draft' ? 1 : 0 };
      },
    }),
  }).request('/v1/apps/' + appId + '/internal-api/documents' + (publish ? '/' + appId + '/publish' : ''), {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json', 'idempotency-key': 'draft' },
    body: JSON.stringify(publish ? { ...scope, expectedVersion: 1, confirmTeamVisibility: true,
      digest: 'a'.repeat(64), compatibilityPolicy: 'compatible', migrationNotes: 'first release' }
      : { ...scope, content, expectedVersion: 0 }),
  });
  assert.equal((await request({ appEnvironmentId })).status, 200);
  assert.equal((await request({})).status, 422);
  assert.equal((await request({ appEnvironmentId, retirementPreviews: {} }, true)).status, 422);
  assert.equal((await request({ appEnvironmentId }, true)).status, 200);
  process.env.APP_API_APIG_ADMISSION_ENABLED = 'false';
  assert.equal((await request({ appEnvironmentId })).status, 404);
});

test('unconfirmed attempts and generic credential helpers cannot export or provision origin keys', async t => {
  t.after(installOriginEnv());
  const f = provider();
  const db = { from() { throw Error('unexpected generic query'); } };
  await assert.rejects(secrets.readSecret(db, f.scope), { code: 'app_secrets_unavailable' });
  await assert.rejects(secrets.ensureSecret(db, f.scope, () => value), { code: 'app_secrets_unavailable' });
  await assert.rejects(secrets.readEvidenceCredential(db, f.scope), { code: 'app_secrets_unavailable' });
  f.input.b1Deployment = (await f.prepare(false))!.source;
  f.input.requireConfirmedDeployment = false;
  await assert.rejects(f.release());
  assert.equal(f.writes.length, 0);
});

test('failed pre-dispatch archive check leaves the pending reset revision reusable', async t => {
  t.after(installOriginEnv());
  const f = provider();
  f.input.b1Deployment = (await f.prepare(false))!.source;
  const checksum = f.archive.checksum;
  f.archive.checksum = '0';
  await assert.rejects(f.release(), { providerOutcome: 'not_written' });
  assert.equal(f.writes.length, 0);
  f.archive.checksum = checksum;
  f.input.b1Deployment = (await f.prepare(false))!.source;
  await f.release();
  assert.equal(f.writes[0][key], value);
});

test('only trusted scoped origin injection requests preservation of the private exemption', async t => {
  t.after(installOriginEnv());
  const mode = process.env.APPS_FC_ORIGIN_MODE;
  process.env.APPS_FC_ORIGIN_MODE = 'private-trigger-jwt';
  t.after(() => {
    if (mode === undefined) delete process.env.APPS_FC_ORIGIN_MODE;
    else process.env.APPS_FC_ORIGIN_MODE = mode;
  });
  for (const enrolled of [true, false]) {
    const f = enrolled ? provider() : deployment();
    f.input.b1Deployment = (await f.prepare())!.source;
    let preserve: boolean | undefined;
    f.deps.fcOps.ensurePrivateOrigin = async (_name, _target, _signal, requested) => {
      preserve = requested;
      return 'https://demo.cn-hangzhou-vpc.fcapp.run';
    };
    await f.release();
    assert.equal(preserve, enrolled);
  }
});
