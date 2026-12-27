import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadRegistry, refreshTargets } from '../../src/lib/app-api/kong-registry.js';
const environmentId=randomUUID(), teamId=randomUUID(), targetAppId=randomUUID(), caller=randomUUID();
const row={teamId,targetAppId,appCode:'a-0zbwknx9mxd2',fcEndpoint:'https://demo.cn-hangzhou-vpc.fcapp.run',
  functionName:'demo',appRevision:'abcdef',keyId:targetAppId+'-v1',attemptId:randomUUID(),
  thumbprint:'X'.repeat(43),callerAppIds:[caller]};
const config={environmentId,teamAllowlist:new Set([teamId]),appAllowlist:new Set([targetAppId,caller])};
test('only scoped registry targets with canonical private FC endpoints enter inventory',async()=>{
  const read=(data:unknown)=>loadRegistry(config,12,async(name,args)=>{
    assert.equal(name,'app_api_registry');assert.deepEqual(args,{p_environment_id:environmentId,p_generation:12});
    return data;
  });
  const result=await read([row]);
  assert.equal(result.get(targetAppId)?.gatewayHost,row.appCode+'.qa-app-api.dev.teamclu.cn');
  assert.equal((await read([])).size,0);
  for(const patch of [{teamId:randomUUID()},{callerAppIds:[randomUUID()]},{fcEndpoint:'https://other.invalid'},
      {fcEndpoint:row.fcEndpoint+'/'},{attemptId:null},{keyId:'invalid'},{appCode:'new'}])
    await assert.rejects(read([{...row,...patch}]));
  await assert.rejects(read(null));
  await assert.rejects(read([row,row]));
});
test('failed target cannot starve independent renewal or report full success',async()=>{
  const seen:string[]=[];
  await assert.rejects(refreshTargets(['a','b'],async id=>{
    if(id==='a')throw Error('failed');
    await new Promise(resolve=>setTimeout(resolve,10));
    seen.push(id);
  }));
  assert.deepEqual(seen,['b']);
  await assert.rejects(refreshTargets([1,2,3,4,5],async()=>{throw Error('unexpected');}),/limit/);
});
