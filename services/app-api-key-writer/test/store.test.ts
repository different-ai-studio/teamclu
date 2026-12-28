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
    },2);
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
  const run=(task:typeof a)=>processJob(store,environmentId,task,async()=>true,2);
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
    await assert.rejects(processJob(store,environmentId,{...a,...delta} as typeof a,complete,2),/KEY_UNPROVEN/);
  }
  await assert.rejects(processJob(store,environmentId,job,complete,2),/KEY_UNPROVEN/);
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
  assert.equal(calls.length,8);
  assert.equal(state.metadata.resourceVersion,'2');
  assert.deepEqual(errors,[...Array(5).fill('KEY_TASK_UNAVAILABLE'),'KEY_UNPROVEN']);
});
