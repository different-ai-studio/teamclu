import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureKey, processJob, type Secret } from '../src/store.js';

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
