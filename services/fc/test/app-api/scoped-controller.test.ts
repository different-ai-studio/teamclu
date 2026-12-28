import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {scopedObserverFixture} from './scoped-observer-fixture.js';
import {createScopedObserver} from '../../src/lib/app-api/scoped-observer.js';
import {createDirectController} from '../../src/lib/app-api/direct-kong-controller.js';
import {hashKongSnapshot,type KongPublicationAdmin} from '../../src/lib/app-api/kong-publication.js';

function setup(mode:'ok'|'origin'|'missing'|'probe'|'drift'|'lost'|'stale'|'disabled'|'revoked'|'uncertain'|'broken'|'paused'|'switch'|'legacy-on'|'legacy-off') {
  const {attempt,env,deps}=scopedObserverFixture();
  const environmentId=attempt.gatewayEnvironmentId;
  const config={...env, APP_API_DIRECT_KONG_ENABLED:'true',APP_API_STAGE_ONE_ENABLED:'true',
    APP_API_GATEWAY_ENVIRONMENT_ID:environmentId, APP_API_SCOPED_KONG_ENABLED:mode==='paused'?undefined:String(mode!=='disabled'&&mode!=='switch'&&mode!=='legacy-off')};
  const calls:string[]=[], confirmations:unknown[]=[];
  const hashes:unknown[]=[];
  const sides=new Set(),routes=new Set<string>();
  const observer=createScopedObserver(deps,config);
  const admin:KongPublicationAdmin={environmentId,
    async listManaged(kind){return kind==='routes'?[...routes]:[];},
    async checkScopedWithdrawal(_,current){calls.push(current?'removeIdentity':'verifyAbsence');},
    async putService(){calls.push('service');}, async replaceServicePlugins(){},
    async putConsumer(c){assert.equal(c.username,attempt.caller.reservationId);},
    async replaceCallerCredential(){},async replaceCallerGroups(){},
    async putRoute(r){routes.add(r.name);calls.push('open');},
    async withdrawRoute(n){routes.delete(n);calls.push('withdraw');},
    async readService(){return true;}, async readCaller(){return true;},
    async readRoute(r){return routes.has(r.name);},
    async verifyInventory(_s,_c,opened){if(opened&&mode==='drift')throw Error('drift');},
  };
  if(mode==='missing'||mode==='broken') routes.add('tc-app-api-'+'b'.repeat(24));
  if(mode==='revoked'||mode==='paused') routes.add('tc-app-api-v2-'+'a'.repeat(32));
  const controller=createDirectController(config,{
    reader:()=>({...admin,async listManaged(){calls.push('reread');return [];}}),
    admin:hooks=>mode==='uncertain'?{...admin,async putRoute(){
      await hooks.beforeMutation();throw Error('response lost');
    }}:admin,checkKeys:async()=>{},
    async prepareOrigins(attempts,scope){
      assert.equal(attempts.length,1);
      assert.ok(!('callerSecret' in attempts[0]));
      if(mode==='origin') throw Error('origin rejected');
      assert.equal(attempts[0].requestId,attempt.requestId);
      assert.equal(scope.hash,hashes.at(-1));
      assert.equal(scope.generation,'5');
      calls.push('origins');
    },
    scoped:mode==='paused'?undefined:{async observe(a){return mode!=='missing'&&observer.observe(a);},
      async probe(a){calls.push('probe');return mode!=='probe'&&observer.probe(a);}},
    async rpc(name,args){
      calls.push(name);
      if(name.endsWith('_prepare'))hashes.push(args.p_snapshot_hash);
      if(name.endsWith('_direct_claim'))return [{id:randomUUID(),generation:5,environment_id:environmentId,
        publisher_snapshot_hash:mode==='switch'?'a'.repeat(64):null,scoped_required:!mode.startsWith("legacy-"),state:'running',lease_token:randomUUID()}];
      if(name.endsWith('_snapshot'))return {routes:[],callers:[]};
      if(name==='app_api_scoped_withdrawal_challenges')return mode==='paused'?[{
        requestId:randomUUID(),operationId:randomUUID(),appId:randomUUID(),appEnvironmentId:randomUUID(),
        gatewayEnvironmentId:environmentId,teamId:randomUUID(),role:'caller',kind:'identity',revision:1,version:1,
        generation:'3',gatewayGeneration:'5',bindingRevision:'0',snapshotHash:null,jobId:null,
        suspendedAt:new Date().toISOString(),removalRequestedAt:null,removedAt:null,reservationId:randomUUID(),
        secretId:randomUUID(),keyId:null,thumbprint:null,
      }]:[];
      if(name==='app_api_registry')return [];
      if(name==='app_api_scoped_manifest'&&mode==='broken')throw Error('unavailable');
      if(name==='app_api_scoped_manifest')return mode.startsWith('legacy-')||mode==='revoked'||mode==='paused'?[]:[{...attempt,deploymentsReady:sides.size===2}];
      if(name==='app_api_observe_scoped_deployment'){sides.add(args.p_side);return true;}
      if(name==='app_api_finish_scoped_projection'){
        confirmations.push(args);
        if(mode==='lost'&&confirmations.length===1)throw Error('response lost');
        return mode!=='stale';
      }
      return true;
    },
  })!;
  return {controller,confirmations,calls,routes,sides,hashes,environmentId};
}
test('first mixed publication verifies proxy before atomic ACK and retries lost responses verbatim',async()=>{
  for(const mode of ['ok','lost'] as const){
    const {controller,calls,routes,confirmations,sides}=setup(mode);
    await controller.runOnce();
    assert.equal(sides.size,2);
    assert.equal(routes.size,1);
    assert.ok(calls.indexOf('origins')>calls.indexOf('app_api_stage_one_publisher_prepare'));
    assert.ok(calls.indexOf('origins')<calls.indexOf('open'));
    assert.ok(calls.indexOf('open')<calls.indexOf('probe'));
    assert.ok(calls.indexOf('probe')<calls.indexOf('app_api_finish_scoped_projection'));
    assert.ok(!calls.includes('app_api_stage_one_publisher_direct_finish'));
    assert.equal(confirmations.length,mode==='lost'?2:1);
    assert.deepEqual(confirmations[0],confirmations.at(-1));
    assert.doesNotMatch(JSON.stringify(confirmations),/password|ciphertext|publicKeyPem/);
  }
});
test('failed proof or readback does not ACK, stale ACK cannot fall back to legacy finish',async()=>{
  for(const mode of ['origin','missing','probe','drift','stale','broken'] as const){
    const {controller,routes,confirmations,calls}=setup(mode);
    await assert.rejects(controller.runOnce());
    if(mode!=='stale'){assert.equal(routes.size,0); assert.equal(confirmations.length,0);}
    assert.ok(!calls.includes('app_api_stage_one_publisher_direct_finish'));
  }
});
test('disabled admission never opens a scoped route, revoked intent is withdrawn',async()=>{
  const off=setup('disabled');
  await off.controller.runOnce();
  assert.equal(off.routes.size,0);
  assert.equal(off.sides.size,0);
  const revoked=setup('revoked');
  await revoked.controller.runOnce();
  assert.equal(revoked.routes.size,0);
  assert.equal(revoked.confirmations.length,1);
});

test('uncertain mutation uses only a separate reader and retains the SQL marker',async()=>{
  const {controller,calls}=setup('uncertain');
  await assert.rejects(controller.runOnce());
  assert.ok(calls.includes('reread'));
  assert.ok(!calls.includes('app_api_stage_one_publisher_end'));
  assert.ok(!calls.includes('app_api_stage_one_publisher_finish'));
  assert.ok(!calls.includes('app_api_finish_scoped_projection'));
});

test('SQL marks mixed jobs for withdrawal even after removing the observer and flag',async()=>{
  const paused=setup('paused');
  await paused.controller.runOnce();
  assert.deepEqual(paused.calls.filter(c=>['withdraw','removeIdentity','verifyAbsence'].includes(c)),
    ['withdraw','removeIdentity','verifyAbsence']);
  assert.ok(paused.calls.includes('app_api_stage_one_publisher_direct_finish'));
  assert.equal(paused.routes.size,0);
  assert.equal(paused.sides.size,0);
});

test('prepared mixed generation is superseded if paused retry would change the digest',async()=>{
  const retry=setup('switch');
  await retry.controller.runOnce();
  assert.ok(retry.calls.includes('app_api_requeue_scoped_projection'));
  assert.ok(!retry.calls.includes('app_api_stage_one_publisher_prepare'));
  assert.ok(!retry.calls.includes('app_api_stage_one_publisher_direct_finish'));
  assert.equal(retry.routes.size,0);
});

test('legacy-only retries retain the original digest in both admission modes',async()=>{
  for(const mode of ['legacy-on','legacy-off'] as const){
    const legacy=setup(mode);
    await legacy.controller.runOnce();
    assert.deepEqual(legacy.hashes,[hashKongSnapshot({
      mode:'stage-one-internal',generation:5,environmentId:legacy.environmentId,routes:[],callers:[],
    })]);
    assert.ok(legacy.calls.includes('app_api_stage_one_publisher_direct_finish'));
    assert.ok(!legacy.calls.includes('app_api_scoped_manifest'));
    assert.equal(legacy.confirmations.length,0);
  }
});
