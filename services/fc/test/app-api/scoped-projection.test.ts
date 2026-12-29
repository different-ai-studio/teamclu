import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildScopedProjection, confirmScopedProjection, parseScopedManifest, scopedInventory} from '../../src/lib/app-api/scoped-projection.js';
import {scopedObserverFixture} from './scoped-observer-fixture.js';

test('first projection is eligible without gateway ACK, but requires two observed deployments',async()=>{
  const {attempt:a,env}=scopedObserverFixture();
  const tx=(rows:unknown[])=>({actorId:randomUUID(),async query(sql:string,params:unknown[]){
    assert.match(sql,/app_api_scoped_manifest/);
    assert.deepEqual(params,[a.gatewayEnvironmentId,a.gatewayGeneration]);
    return {rows:[{manifest:rows}]};
  }});
  const build=(patch:object)=>buildScopedProjection(tx([{...a,...patch}]),a.gatewayEnvironmentId,a.gatewayGeneration);
  assert.deepEqual(await build({deploymentsReady:false}),[]);
  const ready=await build({bindingVersion:1,deploymentsReady:true,gatewaysReady:false});
  assert.equal(ready.length,1);
  const inventory=scopedInventory(a.gatewayEnvironmentId,a.gatewayGeneration,ready,env);
  assert.equal(inventory.routes[0].callers[0].reservationId,a.caller.reservationId);
  assert.equal(inventory.callers.length,1);
  assert.equal(JSON.stringify(inventory.routes).includes('ciphertext'),false);
  for(const patch of [{gatewayEnvironmentId:randomUUID()},{callerAppEnvironmentId:randomUUID()},
    {targetDeploymentId:randomUUID()},{projectionGeneration:1},{bindingVersion:Number.MAX_SAFE_INTEGER+1},
    {callerIdentity:a.providerIdentity},{targetEpoch:'-1'},{callerArtifact:null},{deploymentsReady:'true'}])
    await assert.rejects(build(patch));
  assert.throws(()=>parseScopedManifest([a,a],a.gatewayEnvironmentId,a.gatewayGeneration));
  const large='9007199254740993';
  assert.equal(parseScopedManifest([{...a,gatewayGeneration:large}],a.gatewayEnvironmentId,large)[0].gatewayGeneration,large);
});
test('ACK requires current scope, fresh independent proxy evidence and exact readback',async()=>{
  const {attempt}=scopedObserverFixture();
  const a={...attempt,deploymentsReady:true,snapshotHash:'c'.repeat(64)};
  const observed={requestId:a.requestId,edgeId:a.edgeId,gatewayEnvironmentId:a.gatewayEnvironmentId,
    gatewayGeneration:a.gatewayGeneration,projectionGeneration:a.projectionGeneration,
    snapshotHash:a.snapshotHash,observedAt:new Date().toISOString(),probe:true};
  assert.equal(await confirmScopedProjection(a,observed),true);
  for(const patch of [{probe:false},{snapshotHash:'b'.repeat(64)},{gatewayGeneration:'17'},{projectionGeneration:'23'},
    {requestId:randomUUID()},{edgeId:randomUUID()},{gatewayEnvironmentId:randomUUID()},
    {observedAt:'bad'},{observedAt:new Date(Date.now()-61000).toISOString()}])
    assert.equal(await confirmScopedProjection(a,{...observed,...patch}),false);
  assert.equal(await confirmScopedProjection({...a,deploymentsReady:false},observed),false);
});
