import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureKey, pollQueues, processJob, type Secret } from '../src/store.js';

const environmentId = randomUUID();
const job = { environmentId, reservationId: randomUUID(), appId: randomUUID(), revision:1, jobId:randomUUID(), lease:randomUUID() };
function fixture() {
  const state: Secret = {metadata:{resourceVersion:'1',annotations:{existing:'keep'}},data:{existing:'a2VlcA=='}};
  let lost = false;
  const store = {
    read: async()=>structuredClone(state),
    async patch(ops: any[]) {
      assert.equal(ops[0].op,'test');
      assert.equal(ops[0].path,'/metadata/resourceVersion');
      if(ops[0].value!==state.metadata.resourceVersion) return false;
      assert.deepEqual(ops.slice(1).map(x=>x.op),['add','add']);
      state.data![ops[1].path.slice(6)] = ops[1].value;
      state.metadata.annotations![ops[2].path.split('/').pop().replace('~1','/')] = ops[2].value;
      state.metadata.resourceVersion = String(+state.metadata.resourceVersion+1);
      if(!lost){ lost=true; throw Error('lost ACK'); }
      return true;
    }
  };
  return {state,store};
}
test('concurrent appends preserve old keys and recover a lost write response',async()=>{
  const {state,store}=fixture();
  const next={...job,appId:randomUUID(),reservationId:randomUUID()};
  const [a,b]=await Promise.all([ensureKey(store,job),ensureKey(store,next)]);
  assert.notEqual(a.thumbprint,b.thumbprint);
  assert.deepEqual(await ensureKey(store,job),a);
  assert.match(a.publicKeyPem,/^-----BEGIN PUBLIC KEY-----/);
  assert.equal(state.data!.existing,'a2VlcA==');
  assert.equal(state.metadata.resourceVersion,'3');
  await assert.rejects(ensureKey(store,{...job,reservationId:randomUUID()}),/KEY_CONFLICT/);
  state.data![job.appId+'-v1']=state.data![next.appId+'-v1'];
  await assert.rejects(ensureKey(store,job),/KEY_CONFLICT/);
});
test('capacity, invalid task and lease loss never return success',async()=>{
  const {store,state}=fixture();
  state.data!.full='A'.repeat(1024*1024);
  await assert.rejects(ensureKey(store,job),/KEY_CAPACITY/);
  assert.equal(state.metadata.resourceVersion,'1');
  delete state.data!.full;
  await assert.rejects(processJob(store,environmentId,{...job,environmentId:randomUUID()},async()=>true));
  assert.equal(state.metadata.resourceVersion,'1');
  await assert.rejects(processJob(store,environmentId,job,async()=>false),/KEY_UNPROVEN/);
});

function scoped() {
  return {
    version:2, gatewayEnvironmentId:environmentId, teamId:randomUUID(), appId:job.appId,
    appEnvironmentId:randomUUID(), reservationId:randomUUID(), revision:1, role:'provider',
    generation:'0', keyId:'v2-'+randomUUID(), jobId:randomUUID(), lease:randomUUID(),
  } as const;
}

test('one running writer preserves v1 and concurrent v2 environments through lost PATCH and completion ACK',async()=>{
  const {store,state}=fixture();
  const a=scoped(), b={...scoped(),teamId:a.teamId,generation:'9223372036854775807'};
  const v1=await ensureKey(store,job);
  const completed=new Map<string,string>();
  async function deliver(task:typeof a | typeof b, lose=false) {
    await processJob(store,environmentId,task,async(pem,thumbprint)=>{
      assert.match(pem,/^-----BEGIN PUBLIC KEY-----/);
      if(completed.has(task.keyId)) assert.equal(completed.get(task.keyId),thumbprint);
      completed.set(task.keyId,thumbprint);
      if(lose) throw Error('DB ACK lost');
      return true;
    },2,async()=>true);
  }
  await Promise.all([assert.rejects(deliver(a,true),/DB ACK lost/),deliver(b),deliver({...a,lease:randomUUID()})]);
  await deliver({...a,lease:randomUUID()});
  assert.equal(completed.size,2);
  assert.notEqual(completed.get(a.keyId),completed.get(b.keyId));
  for (const task of [a,b]) {
    assert.ok(state.data![task.keyId]);
    assert.equal(state.metadata.annotations!['teamclu.ai/reservation-'+task.keyId],
      task.reservationId+':'+completed.get(task.keyId));
  }
  assert.deepEqual(await ensureKey(store,job),v1);
  assert.equal(state.metadata.resourceVersion,'4');
});

test('v2 never replaces conflicting or partial proof and reissue uses fresh IDs',async()=>{
  const {store,state}=fixture();
  const a=scoped();
  const run=(task:typeof a)=>processJob(store,environmentId,task,async()=>true,2,async()=>true);
  await run(a);
  await assert.rejects(run({...a,reservationId:randomUUID()}),/KEY_CONFLICT/);
  const next={...a,keyId:'v2-'+randomUUID(),reservationId:randomUUID(),jobId:randomUUID(),lease:randomUUID()};
  await run(next);
  assert.ok(state.data![a.keyId]!==state.data![next.keyId]);
  state.data![a.keyId]=state.data![next.keyId];
  await assert.rejects(run(a),/KEY_CONFLICT/);
  delete state.data![a.keyId];
  await assert.rejects(run(a),/KEY_CONFLICT/);
  delete state.metadata.annotations!['teamclu.ai/reservation-'+next.keyId];
  await assert.rejects(run(next),/KEY_CONFLICT/);
  assert.equal(state.metadata.resourceVersion,'3');
});

test('rejects malformed or mixed claims and queue swaps before Secret access',async()=>{
  let reads=0;
  const store={...fixture().store,read:async()=>{reads++; throw Error('unexpected read');}};
  const a=scoped();
  const complete=async()=>true;
  for(const delta of [
    {version:1},{version:undefined},{role:'caller'},{revision:2},{environmentId},
    {gatewayEnvironmentId:randomUUID()},{teamId:null},{appEnvironmentId:undefined},
    {generation:1},{generation:'01'},{generation:'9223372036854775808'},
    {keyId:job.appId+'-v1'},{keyId:'v2-../'+randomUUID()},{lease:'bad'},
  ]) {
    await assert.rejects(processJob(store,environmentId,{...a,...delta} as typeof a,complete,2,async()=>true),/KEY_UNPROVEN/);
  }
  await assert.rejects(processJob(store,environmentId,job,complete,2,async()=>true),/KEY_UNPROVEN/);
  await assert.rejects(processJob(store,environmentId,a,complete),/KEY_UNPROVEN/);
  await assert.rejects(processJob(store,environmentId,{...job,...a},complete),/KEY_UNPROVEN/);
  assert.equal(reads,0);
});

test('only exact opt-in polls v2 and a failed v1 claim does not starve it',async()=>{
  const {store,state}=fixture();
  const calls:string[]=[];
  const a=scoped();
  const errors:string[]=[];
  async function query(sql:string,params:string[]) {
    calls.push(sql);
    if(sql.includes('app_api_key_claim')) throw Error('private database details');
    if(sql.includes('app_api_scoped_key_claim')) return {job:a};
    if(sql.includes('can_append')) return {ok:true};
    if(sql.includes('app_api_scoped_key_complete')){
      assert.deepEqual(params.slice(0,2),[a.jobId,a.lease]);
      assert.match(params[2],/^-----BEGIN PUBLIC KEY-----/);
      assert.match(params[3],/^[A-Za-z0-9_-]{43}$/);
      return {ok:false};
    }
    assert.ok(sql.includes('app_api_scoped_key_fail'));
    assert.deepEqual(params,[a.jobId,a.lease,'KEY_UNPROVEN']);
    return {ok:true};
  }
  for(const flag of [undefined,'TRUE','1','false','true']){
    await pollQueues(store,environmentId,randomUUID(),flag,query,(code:string)=>errors.push(code));
  }
  assert.equal(calls.filter(sql=>sql.includes('app_api_key_claim')).length,5);
  assert.equal(calls.length,9);
  assert.equal(state.metadata.resourceVersion,'2');
  assert.deepEqual(errors,[...Array(5).fill('KEY_TASK_UNAVAILABLE'),'KEY_UNPROVEN']);
});

test('a revoked append lease after GET prevents the scoped PATCH',async()=>{
  const {store,state}=fixture();
  const a=scoped();
  let checked=false;
  await pollQueues(store,environmentId,randomUUID(),'true',async(sql)=>{
    if(sql.includes('scoped_key_claim')) return {job:a};
    if(sql.includes('can_append')) checked=true;
    return {ok:false};
  },()=>{});
  assert.equal(checked,true);
  assert.equal(state.data![a.keyId],undefined);
});

async function withdrawalFixture(){
  const {store,state}=fixture();
  const a=scoped();
  const marker='teamclu.ai/reservation-'+a.keyId;
  let fingerprint='';
  await processJob(store,environmentId,a,async(_,thumbprint)=>{fingerprint=thumbprint;return true;},2,async()=>true);
  const claim={version:2 as const,gatewayEnvironmentId:environmentId,operationId:randomUUID(),requestId:randomUUID(),
    jobId:a.jobId,lease:randomUUID(),reservationId:a.reservationId,keyId:a.keyId,thumbprint:fingerprint as string|null};
  const calls:string[][]=[];
  const errors:string[]=[];
  let authorized=true;
  const target={
    ...store,
    async patch(ops:any[]){
      if(ops[0].op!=='test'||ops[0].path!=='/metadata/resourceVersion'||ops[0].value!==state.metadata.resourceVersion) return false;
      for(const op of ops.slice(1)){
        const key=op.path.split('/').pop().replace('~1','/');
        if(op.op==='remove' && op.path.startsWith('/data/')) delete state.data![key];
        else if(op.op==='remove') delete state.metadata.annotations![key];
        else if(op.op==='add') state.metadata.annotations![key]=op.value;
        else throw Error('unexpected patch');
      }
      state.metadata.resourceVersion=String(+state.metadata.resourceVersion+1);
      throw Error('lost response');
    },
  };
  async function run(flag='true'){
    await pollQueues(target,environmentId,randomUUID(),'false',async(sql,params)=>{
      if(sql.includes('withdraw_claim')) return {job:claim};
      if(sql.includes('can_withdraw')) return {ok:authorized};
      if(sql.includes('withdraw_complete')) calls.push(params);
      return {ok:true};
    },code=>errors.push(code),flag);
  }
  return {state,claim,marker,calls,errors,target,run,expire(){authorized=false;}};
}
test('withdrawal with admission off removes only the scoped pair and verifies absence after lost response',async()=>{
  const {state,claim,marker,calls,run}=await withdrawalFixture();
  state.data![job.appId+'-v1']='b2xk';
  await run('TRUE');
  assert.equal(state.metadata.resourceVersion,'2');
  await run();
  assert.deepEqual(state.data,{existing:'a2VlcA==',[job.appId+'-v1']:'b2xk'});
  assert.equal(state.metadata.annotations![marker],undefined);
  assert.equal(state.metadata.annotations!.existing,'keep');
  assert.deepEqual(calls,[[claim.jobId,claim.lease,claim.operationId,claim.requestId,
    claim.reservationId,claim.keyId,claim.thumbprint,state.metadata.resourceVersion]]);
});
test('unknown append outcome requires a matching proof or a fresh absence fence, even on redelivery',async()=>{
  const {state,claim,calls,run}=await withdrawalFixture();
  const actual=claim.thumbprint;
  claim.thumbprint=null;
  await run();
  assert.equal(state.data![claim.keyId],undefined);
  assert.equal(calls[0]?.[6],actual);
  const previous=state.metadata.resourceVersion;
  claim.lease=randomUUID();
  await run();
  assert.notEqual(state.metadata.resourceVersion,previous);
  assert.equal(calls[1]?.[7],state.metadata.resourceVersion);
});
test('key mismatch, partial proof, wrong scope, expired request and a CAS race never ACK',async()=>{
  const {state,claim,marker,calls,run,expire,target}=await withdrawalFixture();
  const original={...claim};
  for(const delta of [{keyId:job.appId+'-v1'},{gatewayEnvironmentId:randomUUID()},{operationId:''},
    {requestId:''},{reservationId:randomUUID()},{thumbprint:'X'.repeat(43)}]){
    Object.assign(claim,original,delta);
    await run();
  }
  Object.assign(claim,original);
  const proof=state.metadata.annotations![marker];
  const value=state.data![claim.keyId];
  delete state.metadata.annotations![marker];
  await run();
  state.metadata.annotations![marker]=proof;
  delete state.data![claim.keyId];
  await run();
  state.data![claim.keyId]=value;
  assert.equal(state.metadata.resourceVersion,'2');
  const patch=target.patch;
  target.patch=async ops=>{
    state.metadata.resourceVersion='3';
    state.metadata.annotations![marker]='changed';
    return patch(ops);
  };
  await run();
  assert.equal(state.metadata.annotations![marker],'changed');
  state.metadata.annotations![marker]=proof;
  target.patch=patch;
  expire();
  await run();
  assert.ok(state.data![claim.keyId]);
  assert.deepEqual(calls,[]);
});

test('scoped appends require a lease check on every retry, after the corresponding GET',async()=>{
  const {store,state}=fixture();
  const a=scoped();
  await assert.rejects(processJob(store,environmentId,a,async()=>true,2),/KEY_UNPROVEN/);
  const sequence:string[]=[];
  await assert.rejects(processJob({
    read:async()=>{sequence.push('read');return store.read();},
    patch:async()=>{sequence.push('patch');return false;},
  },environmentId,a,async()=>true,2,async()=>{
    sequence.push('lease');
    return sequence.length===2;
  }),/KEY_UNPROVEN/);
  assert.deepEqual(sequence,['read','lease','patch','read','lease']);
  assert.equal(state.data![a.keyId],undefined);
});
