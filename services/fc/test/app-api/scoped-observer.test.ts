import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { scopedObserverFixture } from './scoped-observer-fixture.js';
import { createScopedObserver } from '../../src/lib/app-api/scoped-observer.js';

test('first deployment requires live proof from both scopes without a gateway ACK', async () => {
  const {attempt, deps, env} = scopedObserverFixture();
  const observer = createScopedObserver(deps, env);
  assert.equal(await observer.observe(attempt), true);
  assert.equal(await observer.observe({...attempt, attemptId:randomUUID()}), false);
  assert.equal(await observer.observe({...attempt, upstreamOrigin:'https://test.cn-hangzhou-vpc.fcapp.run'}), false);
  assert.equal(await observer.observe({...attempt, targetPublicKey:{...attempt.targetPublicKey,publicKeyPem:'wrong'}}), false);
  assert.equal(await createScopedObserver(deps, {}).observe(attempt), false);
});

test('same artifact cannot authorize a different deployment, scope, revision or attempt', async () => {
  const {attempt, deps, env, callerLive, targetLive} = scopedObserverFixture();
  const observer = createScopedObserver(deps, env);
  for (const live of [callerLive, targetLive]) {
    const saved = structuredClone(live);
    for (const field of ['teamId','appId','appEnvironmentId','deploymentId','snapshotRevision'] as const) {
      Object.assign(live,{[field]:randomUUID()});
      assert.equal(await observer.observe(attempt), false, field);
      Object.assign(live,structuredClone(saved));
    }
    for (let i=0;i<4;i++) {
      live.artifact[i] = 'different';
      assert.equal(await observer.observe(attempt), false, 'artifact ' + i);
      live.artifact[i] = saved.artifact[i];
    }
    for (const field of Object.keys(live.variables)) {
      const vars: Record<string,string> = live.variables;
      const previous = vars[field];
      vars[field] = randomUUID();
      assert.equal(await observer.observe(attempt), false, field);
      vars[field] = previous;
    }
  }
});

test('requires actual mounted password, username and host as well as exact provider key and JWKS', async () => {
  const {attempt, deps, env, callerLive, targetLive} = scopedObserverFixture();
  const observer = createScopedObserver(deps, env);
  for (const [live,role] of [[callerLive,'caller'],[targetLive,'provider']] as const) {
    const original = live.variables.TEAMCLU_INTERNAL_API_GATEWAYS;
    const entry = JSON.parse(original)[attempt.gatewayEnvironmentId][role];
    for (const field of Object.keys(entry)) {
      const bad = {...entry, [field]:field==='targets' ? ['e-'+'a'.repeat(32)+'.gateway.test'] : randomUUID()};
      live.variables.TEAMCLU_INTERNAL_API_GATEWAYS = JSON.stringify({
        [attempt.gatewayEnvironmentId]:{[role]:bad}, [randomUUID()]:{[role]:entry},
      });
      assert.equal(await observer.observe(attempt), false, field);
    }
    live.variables.TEAMCLU_INTERNAL_API_GATEWAYS = original;
  }
});

test('missing signing proof, stale nonce, transport failures and challenge echoes fail closed', async () => {
  const {attempt, deps, env} = scopedObserverFixture();
  for (const patch of [
    {readDeployment:async()=>attempt as never},
    {readDeployment:async()=>{throw Error('sensitive observation');}},
    {observeProvider:async()=>deps.observeProvider({nonce:randomUUID()} as never)},
    {observeProvider:async()=>({...await deps.observeProvider({nonce:randomUUID()} as never),mountedThumbprint:null})},
  ]) assert.equal(await createScopedObserver({...deps,...patch}, env).observe(attempt), false);
});

test('proxy sends only unsigned readiness GET and requires a fresh, scoped guard denial', async () => {
  const {attempt, deps, env} = scopedObserverFixture();
  const requests: Parameters<typeof deps.isolatedProxy>[0][] = [];
  const observer = createScopedObserver({...deps, async isolatedProxy(req) {
    requests.push(req);
    return deps.isolatedProxy(req);
  }}, env);
  assert.equal(await observer.probe(attempt), true);
  assert.equal(await observer.probe(attempt), true);
  assert.equal(requests.length, 2);
  const nonce = requests[0].headers['x-teamclu-readiness-nonce'];
  assert.notEqual(nonce, requests[1].headers['x-teamclu-readiness-nonce']);
  assert.deepEqual(requests[0], {gatewayEnvironmentId:attempt.gatewayEnvironmentId, gatewayHost:attempt.gatewayHost,
    method:'GET', path:'/internal/api/v1/teamclu-readiness', redirect:'error',
    headers:{'x-teamclu-readiness-nonce':nonce, 'x-teamclu-gateway-environment-id':attempt.gatewayEnvironmentId}});
  for (const patch of [{redirected:true},{status:200},{status:403},{body:null},
    ...['appId','appEnvironmentId','attemptId','gatewayEnvironmentId','revision','thumbprint','nonce'].map(field=>({field}))]) {
    const bad = createScopedObserver({...deps, async isolatedProxy(req) {
      const result = await deps.isolatedProxy(req);
      return 'field' in patch ? {...result,body:{...result.body as object,[patch.field]:randomUUID()}} : {...result,...patch};
    }}, env);
    assert.equal(await bad.probe(attempt), false);
  }
  assert.equal(await createScopedObserver({...deps,async isolatedProxy(){throw Error();}},env).probe(attempt),false);
});

test('multi-gateway selection rejects ambiguous hosts and duplicate usernames', async () => {
  const {attempt, deps, env, callerLive} = scopedObserverFixture();
  const observer = createScopedObserver(deps, env);
  const groups = JSON.parse(callerLive.variables.TEAMCLU_INTERNAL_API_GATEWAYS);
  const original = groups[attempt.gatewayEnvironmentId].caller;
  const other = {username:randomUUID(),password:'a'.repeat(43),targets:['e-'+'a'.repeat(32)+'.gateway.test']};
  const second = randomUUID();
  for (const [caller, expected] of [[other, true], [{...other,targets:original.targets},false],
    [{...other,username:original.username},false]] as const) {
    callerLive.variables.TEAMCLU_INTERNAL_API_GATEWAYS = JSON.stringify({...groups,[second]:{caller}});
    assert.equal(await observer.observe(attempt),expected);
  }
});
