import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { seal } from '../../src/lib/provisioning/app-secrets.js';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createDirectController } from '../../src/lib/app-api/direct-kong-controller.js';
import type { ServiceRpc } from '../../src/lib/app-api/runtime-types.js';
import type { KongPublicationAdmin } from '../../src/lib/app-api/kong-publication.js';

const environmentId = randomUUID();
const caller = randomUUID(), target = randomUUID();
const config = {
  APP_API_STAGE_ONE_ENABLED: 'true', APP_API_DIRECT_KONG_ENABLED: 'true',
  APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_STAGE_ONE_APP_ALLOWLIST: [caller,target].join(','),
  APP_API_DIRECT_KONG_INVENTORY: '{}',
};

function setup(mode: 'ok' | 'stale' | 'uncertain' | 'lost' | 'busy' | 'rejected' | 'failure', source: unknown = { routes: [], callers: [] }, env: NodeJS.ProcessEnv = config, registry?:unknown) {
  const calls: string[] = [];
  const finishes: Record<string, unknown>[] = [];
  const id = randomUUID(), lease_token = randomUUID();
  const rpc: ServiceRpc = async (name, args) => {
    if (name === 'app_api_default_shutdown') {
      calls.push('shutdown');
      assert.deepEqual(args, { p_environment_id: environmentId });
      return mode === 'ok';
    }
    if(name==='app_api_registry')return registry;
    const operation = name.slice('app_api_stage_one_publisher_'.length);
    calls.push(operation);
    if (operation === 'direct_claim') return [{ id, generation: 4, environment_id: environmentId, state: 'running', lease_token }];
    if (operation === 'snapshot') return source;
    if (operation === 'renew') return mode !== 'stale';
    if (operation === 'begin') return mode !== 'busy';
    if (operation === 'finish' || operation === 'direct_finish') {
      finishes.push(args);
      if (mode === 'rejected') return false;
      if (mode === 'lost' && finishes.length === 1) throw Error();
    }
    return true;
  };
  const controller = createDirectController(env, {
    rpc, checkKeys: async () => { if (mode === 'failure') throw Error(); },
    admin: hooks => ({
      environmentId,
      async putService() {}, async replaceServicePlugins() {}, async putConsumer() {},
      async replaceCallerCredential() {}, async replaceCallerGroups() {}, async putRoute() {},
      async readCaller() { return true; }, async readRoute() { return true; }, async readService() { return true; },
      async listManaged() { return ['old']; },
      async withdrawRoute() {
        await hooks.beforeMutation();
        calls.push('write');
        if (mode === 'uncertain') throw Error();
        await hooks.afterMutation();
      },
    } as unknown as KongPublicationAdmin),
  })!;
  return { controller, calls, finishes };
}

test('direct administration is opt-in and excludes legacy publishers', () => {
  assert.equal(createDirectController({}, undefined!), null);
  assert.throws(() => createDirectController({ ...config, APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true' }, undefined!));
  assert.throws(() => createDirectController({ ...config, APP_API_STAGE_ONE_APP_ALLOWLIST: '' }, undefined!));
});

test('controller accepts legacy inventory alone and matching inventory during migration', () => {
  const legacy = { ...config, APP_API_STAGE_ONE_PUBLISHER_INVENTORY: '{}' };
  assert.ok(createDirectController({ ...legacy, APP_API_DIRECT_KONG_INVENTORY: undefined }, undefined!));
  assert.ok(createDirectController(legacy, undefined!));
});

test('controller refuses conflicting inventory before claiming work', () => {
  const legacy = JSON.stringify({ [target]: { gatewayHost: 'qa-target.test', upstreamOrigin: 'https://origin.test' } });
  assert.throws(() => createDirectController({ ...config, APP_API_STAGE_ONE_PUBLISHER_INVENTORY: legacy }, undefined!), /conflicting/i);
});

test('direct withdrawal records a confirmed mutation before acknowledging the generation', async () => {
  const { controller, calls, finishes } = setup('ok');
  await controller.runOnce();
  assert.deepEqual(calls.filter(op => ['begin','write','end','direct_finish'].includes(op)), ['begin','write','end','direct_finish']);
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].p_success, true);
});

test('a stale generation or occupied fence cannot issue an Admin write', async () => {
  for (const mode of ['stale','busy'] as const) {
    const { controller, calls } = setup(mode);
    await assert.rejects(controller.runOnce());
    assert.ok(!calls.includes('write') && !calls.some(op => op.endsWith('finish')));
  }
});

test('unknown outcome keeps persistent fence and prevents cleanup writes or ACK', async () => {
  const { controller, calls } = setup('uncertain');
  await assert.rejects(controller.runOnce());
  assert.equal(calls.filter(c => c === 'write').length, 1);
  assert.ok(!calls.includes('end') && !calls.some(op => op.endsWith('finish')));
});

test('lost committed response retries only the same ACK', async () => {
  const { controller, calls, finishes } = setup('lost');
  await controller.runOnce();
  assert.equal(finishes.length, 2);
  assert.deepEqual(finishes[0], finishes[1]);
  assert.deepEqual(calls.slice(-2), ['direct_finish', 'direct_finish']);
  assert.deepEqual(finishes[0].p_routes, []);
  assert.equal(calls.filter(c => c === 'write').length, 1);
});

test('emit one allowlisted receipt only after durable ACK, never for uncertain or rejected writes', async t => {
  const events: string[] = [];
  t.mock.method(console, 'info', (line: string) => events.push(line));
  for (const mode of ['stale', 'busy', 'uncertain', 'rejected'] as const) {
    await assert.rejects(setup(mode).controller.runOnce());
  }
  assert.equal(events.length, 0);
  const { controller, finishes } = setup('lost');
  await controller.runOnce();
  assert.equal(events.length, 1);
  const ack = finishes[0];
  assert.deepEqual(JSON.parse(events[0]), {
    event: 'direct_kong_ack', environmentId, generation: 4, jobId: ack.p_job_id,
    snapshotHash: ack.p_snapshot_hash, routeCount: 0,
  });
});

test('direct success ACK includes only the routes and callers that survived snapshot filtering and readback', async () => {
  const origin = 'https://stage-one-origin.test';
  const env = {
    ...config, APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
    APP_API_DIRECT_KONG_INVENTORY: JSON.stringify({ [target]: { gatewayHost: 'qa-target.test', upstreamOrigin: origin } }),
  };
  const teamId = randomUUID(), id = randomUUID();
  const secretKind = callerCredentialKind(environmentId, caller);
  const route = {
    targetAppId: target, method: 'GET', path: '/internal/api/v1/items', callerAppIds: [caller, randomUUID()],
    teamId, fcEndpoint: origin, keyId: `${target}-v1`, keyRevision: 1,
    publicKeyPem: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }),
  };
  const { controller, calls, finishes } = setup('ok', {
    routes: [route, { ...route, targetAppId: randomUUID() }],
    callers: [{ environmentId, teamId, appId: caller, id, credentialRevision: 1,
      username: `app-${id}`, secretKind, ciphertext: seal(secretKind, 'controller-fixture-password', env) }],
  }, env);
  await controller.runOnce();
  assert.equal(calls.at(-1), 'direct_finish');
  assert.deepEqual(finishes[0].p_routes, [
    { targetAppId: target, method: 'GET', path: '/internal/api/v1/items', callerAppIds: [caller] },
  ]);
});

test('known failure after withdrawal uses the failure RPC without recording a verified snapshot', async () => {
  const { controller, calls, finishes } = setup('failure');
  await assert.rejects(controller.runOnce());
  assert.equal(calls.at(-1), 'finish');
  assert.equal(finishes[0].p_success, false);
  assert.ok(!Object.hasOwn(finishes[0], 'p_routes'));
});

test('registry uses fenced metadata exclusively and never compensates unrelated routes on binding drift',async()=>{
  const teamId=randomUUID(), id=randomUUID();
  const env={...config,APP_API_KONG_MODE:'registry',APP_API_KONG_TEAM_ALLOWLIST:teamId,
    APP_API_DIRECT_KONG_INVENTORY:'not-used',APP_SECRETS_ENCRYPTION_KEY:Buffer.alloc(32,3).toString('base64')};
  const secretKind=callerCredentialKind(environmentId,caller);
  const publicKeyPem=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'pem'}).toString();
  const keyId=target+'-v1';
  const {thumbprint}=validatePublicKeyMetadata({environmentId,teamId,appId:target,keyId,revision:1,publicKeyPem});
  const binding={targetAppId:target,teamId,appCode:'a-0zbwknx9mxd2',attemptId:randomUUID(),appRevision:'abc',
    fcEndpoint:'https://demo.cn-hangzhou-vpc.fcapp.run',functionName:'demo',keyId,thumbprint,callerAppIds:[caller]};
  const source={routes:[{...binding,method:'GET',path:'/internal/api/v1/items',publicKeyPem,keyRevision:1}],
    callers:[{environmentId,teamId,appId:caller,id,credentialRevision:1,username:'app-'+id,secretKind,
      ciphertext:seal(secretKind,'controller-fixture-password',env)}]};
  const defaults = { ...env, APP_API_STAGE_ONE_APP_ALLOWLIST: undefined, APP_API_KONG_TEAM_ALLOWLIST: undefined };
  const active = setup('ok', source, defaults, [binding]);
  await active.controller.runOnce();
  assert.equal(active.finishes[0].p_success, true);
  const mixed = setup('ok', { ...source, callers: [{ ...source.callers[0], teamId: randomUUID() }] }, defaults, [binding]);
  await assert.rejects(mixed.controller.runOnce());
  assert.ok(!mixed.calls.includes('write'));
  const ok=setup('ok',source,env,[binding]);
  await ok.controller.runOnce();
  assert.equal(ok.finishes[0].p_success,true);
  for(const rows of [null,[],[{...binding,thumbprint:'q'.repeat(43)}],[{...binding,attemptId:randomUUID()}]]) {
    const bad=setup('ok',source,env,rows);
    await assert.rejects(bad.controller.runOnce());
    assert.equal(bad.calls.includes('write'),false);
    assert.equal(bad.finishes[0].p_success,false);
  }
});

test('disabled default controller drains before claiming and refuses an unconfirmed drain', async () => {
  const env = { APP_API_STAGE_ONE_ENABLED: 'false', APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
    APP_API_DIRECT_KONG_ENABLED: 'true' };
  const drain = setup('ok', undefined, env, []);
  await drain.controller.runOnce();
  assert.deepEqual(drain.calls.slice(0, 2), ['shutdown', 'direct_claim']);
  assert.deepEqual(drain.finishes[0].p_routes, []);
  const failed = setup('failure', undefined, env, []);
  await assert.rejects(failed.controller.runOnce());
  assert.deepEqual(failed.calls, ['shutdown']);
});

test('a failed publication logs only a correlation key and a bounded cause', async t => {
  const messages: string[] = [];
  t.mock.method(console,'warn',(line: string) => messages.push(line));
  const { controller, finishes } = setup('failure');
  await assert.rejects(controller.runOnce());
  assert.equal(messages.length,1);
  assert.deepEqual(JSON.parse(messages[0]), {
    event:'direct_kong_failure',environmentId,generation:4,jobId:finishes[0].p_job_id,
    errorCode:'SIGNING_KEY_UNAVAILABLE',
  });
});
