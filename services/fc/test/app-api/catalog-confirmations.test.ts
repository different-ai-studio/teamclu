import { legacyCallerMode } from './caller-mode-fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/app.js';
import { makeConfirmationRepo } from '../../src/lib/supabase-repo/app-api-confirmations.js';
import { id, token, encryptionKey } from './catalog-access-fixture.js';

const base = '/v1/teams/' + id(1) + '/api-confirmations';
const proposal = { appId: id(2), reviewerUserId: id(3), action: 'grant',
  input: { operationId: id(4), callerAppId: id(5) } };

function fixture(config = {}, override = {}, denyAction = null, failure = {code:'PT403',message:'internal_sql_error'}) {
  const calls: any[] = [];
  const app = createApp({
    stageOneManagement: { environmentId: id(6), defaultAccess: true, ...config },
    createAuthRepository: () => ({}),
    createRepository: ({ accessToken }) => makeConfirmationRepo({
      getCurrentUser: async () => ({ data: { user: accessToken === 'expired' ? null :
        { id: accessToken === 'agent' ? id(7) : id(3) } } }),
      serviceRoleClient: async () => ({ from: legacyCallerMode, async rpc(name, params) {
        assert.equal(name, 'app_api_confirmations');
        calls.push(params);
        if (params.p_action === denyAction) return { error: failure };
        const row = { ...proposal, teamId: id(1), id: id(8), agentUserId: id(7), digest: token, gatewayEnvironmentId: id(6),
          preview: { targetAppId: id(2), operations: [] }, expiresAt: '2099-01-01T00:00:00Z',
          status: params.p_action === 'approve' ? 'approved' : 'pending', ciphertext: 'private-test', ...override };
        return { data: params.p_action === 'list' ? { items: [row] } : row };
      } }),
    }),
  });
  const call = (path: string, data?: unknown, auth = 'agent', key = 'key') => app.request(base + path, {
    headers: { authorization: 'Bearer '+auth, 'Content-Type':'application/json','Idempotency-Key':key },
    ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
  });
  return { calls, call };
}

test('proposals only expose a minimal receipt to the authenticated agent, including uncertain outcome recovery', async () => {
  const { calls, call } = fixture();
  for (const [path, value] of [['', proposal], ['/'+id(8)+'/status',undefined], ['/status?idempotencyKey=key',undefined]] as const) {
    const res = await call(path,value);
    assert.equal(res.status,200);
    const data = await res.json() as any;
    assert.equal(data.status,'pending');
    assert.equal(data.id,id(8));
    for (const k of ['input','preview','digest','ciphertext','reviewerUserId','gatewayEnvironmentId']) assert.ok(!(k in data));
  }
  assert.equal(calls[0].p_caller_user_id,id(7));
  assert.equal(calls[0].p_input.gatewayEnvironmentId,id(6));
  assert.deepEqual(calls.map(c=>c.p_action),['propose','status','status']);
  assert.deepEqual(calls[0].p_ciphertexts,{});
});

test('rejects spoofed identity, unbounded fields, invalid approval, arbitrary URLs and replay without a key',async()=>{
  const { calls,call }=fixture();
  for(const value of [{input:{...proposal.input,expectedRouteVersion:1}},
    {action:'decision',input:{requestId:id(3),approvedOperationIds:[],callerAppId:id(2)}},
    {actorId:id(1)},{input:{...proposal.input,gatewayEnvironmentId:id(1)}},
    {action:'invoke',input:{url:'https://example.invalid'}},{action:'decision',input:{requestId:id(3),approvedOperationIds:[id(1),id(1)]}},
    {action:'publish', input:{documentId:id(3),confirmTeamVisibility:false}}]) {
    assert.equal((await call('',{...proposal,...value})).status,422);
  }
  assert.equal((await call('',proposal,'agent','')).status,422);
  assert.equal((await call('',proposal,'expired')).status,401);
  assert.equal((await call('/'+id(8)+'/approve',{digest:token,input:{}})).status,422);
  assert.equal((await call('/status?idempotencyKey=a&idempotencyKey=b')).status,422);
  assert.equal(calls.length,0);
});

test('approve obtains immutable caller only from the verified review and never leaks candidate ciphertext',async t=>{
  encryptionKey(t);
  const {calls,call}=fixture();
  const response=await call('/'+id(8)+'/approve',{digest:token},'human');
  assert.equal(response.status,200);
  assert.deepEqual(calls.map(c=>c.p_action),['get','approve']);
  assert.equal(calls[1].p_caller_user_id,id(3));
  assert.deepEqual(Object.keys(calls[1].p_ciphertexts),[id(5)]);
  assert.doesNotMatch(await response.text(),/private-test|ciphertext/i);
  for(const bad of [{digest:'b'.repeat(64)},{gatewayEnvironmentId:id(7)},{reviewerUserId:id(7)},{teamId:id(7)}]) {
    const f=fixture({},bad);
    assert.ok((await f.call('/'+id(8)+'/approve',{digest:token},'human')).status>=400);
    assert.equal(f.calls.length,1);
  }
});

test('freeze forbids approval, allows rejection and lookup, unavailable controller rejects new grants',async()=>{
  const blocked=fixture({catalogAccessDisabled:true});
  assert.equal((await blocked.call('',proposal)).status,404);
  assert.equal((await blocked.call('/'+id(8)+'/approve',{digest:token},'human')).status,404);
  assert.equal((await blocked.call('/'+id(8)+'/reject',{digest:token},'human')).status,200);
  assert.equal((await blocked.call('/'+id(8)+'/status')).status,200);
  const down=fixture({controllerUnavailable:true});
  assert.equal((await down.call('/'+id(8)+'/approve',{digest:token},'human')).status,503);
  assert.equal(down.calls.length,1);
});

test('authority lost after preview rejects consumption without exposing pending secrets',async t=>{
  encryptionKey(t);
  const {calls,call}=fixture({}, {},'approve');
  const response=await call('/'+id(8)+'/approve',{digest:token},'human');
  assert.equal(response.status,403);
  assert.deepEqual(calls.map(c=>c.p_action),['get','approve']);
  assert.doesNotMatch(await response.text(),/private-test|ciphertext|internal_sql_error/);
});

test('confirmation approval preserves only the exact retirement conflict', async () => {
  for (const message of ['app_api_gateway_retired', 'app_api_gateway_retired private SQL']) {
    const review = fixture({controllerUnavailable:true}, {action:'withdraw',input:{operationId:id(4)}},
      'approve', {code:'PT409',message});
    const result = await review.call('/'+id(8)+'/approve',{digest:token},'human');
    assert.deepEqual(review.calls.map(c=>c.p_action),['get','approve']);
    assert.equal(result.status,409);
    const text = await result.text();
    assert.equal(text.includes('app_api_gateway_retired'),message === 'app_api_gateway_retired');
    assert.doesNotMatch(text,/private SQL/);
  }
});
