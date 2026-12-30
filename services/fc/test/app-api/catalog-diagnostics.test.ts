import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/app.js';
import { makeDiagnosticRepo } from '../../src/lib/supabase-repo/app-api-diagnostics.js';
import { id } from './catalog-access-fixture.js';

const path = '/v1/apps/'+id(1)+'/internal-api/access/'+id(2)+'/';
function fixture(data = {}, error = null) {
  const calls = [];
  const app = createApp({
    stageOneManagement: { environmentId: id(3), defaultAccess:true },
    createAuthRepository: () => ({}),
    createRepository: () => makeDiagnosticRepo({
      getCurrentUser: async () => ({ data: { user: { id: id(4) } } }),
      serviceRoleClient: async () => ({ async rpc(name, args) {
        calls.push([name,args]);
        return { error, data: { operationId:id(2),method:'GET',path:'/internal/api/v1/items',
          desired:true,effective:null,desiredGeneration:4,appliedGeneration:null,preparationState:'publishing',
          secret:'sensitive',...data } };
      } }),
    }),
  });
  return { calls, call: (suffix='diagnose',method='GET') =>
    app.request(path+suffix,{method,headers:{authorization:'Bearer test'}}) };
}

test('caller diagnosis reads a single scoped receipt without a business request', async t => {
  const fetch = t.mock.method(globalThis,'fetch',async () => { throw Error('unexpected network'); });
  for (const [data,reason] of [
    [{desired:false,desiredGeneration:null},'no_match'],
    [{desired:false},'withdrawal_pending'],
    [{preparationState:'waiting_deploy',waitingDeployment:'caller'},'credentials_pending'],
    [{preparationState:'failed'},'unknown'],
    [{},'acl_pending'],
    [{effective:true,appliedGeneration:5,preparationState:'ready'},'gateway_confirmed'],
    [{desired:false,effective:false,appliedGeneration:5,preparationState:'disabled'},'no_match'],
  ] as const) {
    const {call,calls} = fixture(data);
    const res = await call();
    assert.equal(res.status,200);
    const result = await res.json() as any;
    assert.equal(result.reason,reason);
    assert.equal(result.waitingDeployment,reason === 'credentials_pending' ? 'caller' : null);
    assert.equal(result.invokeEnabled,false);
    assert.equal(result.guardVerified,null);
    assert.equal(result.lastProbeAt,null);
    assert.ok(!('secret' in result));
    assert.deepEqual(calls,[['app_api_diagnose_single',{p_caller_user_id:id(4),p_app_id:id(1),p_operation_id:id(2),p_environment_id:id(3)}]]);
  }
  assert.equal(fetch.mock.callCount(),0);
});
test('rejects arbitrary destinations and unproven receipts, invoke unavailable', async () => {
  const { call,calls } = fixture();
  assert.equal((await call('invoke','POST')).status,404);
  assert.equal((await call('diagnose?url=http://example.com')).status,422);
  assert.equal(calls.length,0);
  assert.equal((await fixture({}, {code:'PT403'}).call()).status,403);
  assert.equal((await fixture({effective:true,appliedGeneration:3}).call()).status,503);
});

test('proof of configuration, negative probes and business observations stay distinct',async () => {
  const ack = '2026-12-27T09:16:02.704+00:00';
  for (const [generation,state,desired,effective] of [
    [162,'pending',true,false],[163,'retrying',true,false],[164,'confirmed',true,true],
    [null,'pending',false,null],[165,'confirmed',false,false],
  ] as const) {
    const data = await (await fixture({
      desiredGeneration:desired ? 160 : 165, appliedGeneration:generation, desired, effective,
      publicationState:state,observedAt:state==='confirmed'?ack:null,
      guardStatus:'probe_passed', dataPlaneState:'blocked', guardVerified:true, lastProbeAt:ack, invokeEnabled:true,
      preparationState:effective ? 'ready' : desired || effective===null ? 'publishing' : 'disabled',
    }).call()).json() as any;
    assert.equal(data.publicationState,state);
    assert.equal(data.dataPlaneState,'unknown');
    assert.equal(data.observedAt,state==='confirmed'?ack:null);
    assert.equal(data.guardStatus,'probe_passed');
    assert.equal(data.guardVerified,null);
    assert.equal(data.lastProbeAt,null);
    assert.equal(data.invokeEnabled,false);
  }
  const old = await (await fixture().call()).json() as any;
  assert.equal(old.publicationState,'unknown');
  assert.equal(old.dataPlaneState,'unknown');
  assert.equal(old.observedAt,null);
  assert.equal(old.guardStatus,null);
});

test('rejects contradictory or untrusted publication evidence',async () => {
  for (const invalid of [
    {publicationState:'confirmed'},{publicationState:'confirmed',effective:false,appliedGeneration:5},
    {publicationState:'other'}, {guardStatus:'verified'}, {observedAt:'sensitive'},
    {publicationState:'pending',observedAt:'2026-12-27T09:16:02Z'},
  ]) assert.equal((await fixture(invalid).call()).status,503);
});
