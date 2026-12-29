import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

interface Sample {
  at:number; requestId:string; status:number; thumbprint:string; verified:boolean;
}
interface Watch {
  at:number; podUid:string; containerId:string; startedAt:string; restartCount:number;
  generation:number; replicaSet:string; image:string; workers:string; master:string; config:string;
}
interface Evidence {
  baseline:Sample[]; added:Sample[]; watch:Watch[];
  enrolledAt:number; projectedAt:number; deployedAt:number; appliedAt:number;
  oldSecretVersion:string; newSecretVersion:string; attemptId:string;
  before:number; selective:[number,number]; revoked:number[];
}
function validate(e:Evidence) {
  const {baseline,added,watch,enrolledAt,projectedAt,deployedAt,appliedAt}=e;
  assert.ok(enrolledAt<=projectedAt && projectedAt<=deployedAt && deployedAt<=appliedAt);
  assert.ok(e.oldSecretVersion && e.newSecretVersion && e.oldSecretVersion!==e.newSecretVersion);
  assert.match(e.attemptId,/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.ok(baseline[0].at<=enrolledAt-60000 && baseline.at(-1)!.at>=added.at(-1)!.at);
  assert.ok(added[0].at>=appliedAt && added.at(-1)!.at-added[0].at>=130000);
  const ids=new Set<string>();
  for (const stream of [baseline,added]) {
    assert.match(stream[0].thumbprint,/^[a-zA-Z0-9_-]{43}$/);
    for(const [i,row] of stream.entries()){
      assert.equal(row.status,200);
      assert.equal(row.verified,true);
      assert.equal(row.thumbprint,stream[0].thumbprint);
      assert.ok(row.requestId && !ids.has(row.requestId));
      ids.add(row.requestId);
      if(i)assert.ok(row.at>stream[i-1].at && row.at-stream[i-1].at<=1500);
    }
    assert.ok(stream.length>=Math.floor((stream.at(-1)!.at-stream[0].at)/1000)+1);
  }
  assert.notEqual(baseline[0].thumbprint,added[0].thumbprint);
  assert.ok(watch[0].at<=baseline[0].at && watch.at(-1)!.at>=baseline.at(-1)!.at);
  const {at,...identity}=watch[0];
  for(const field of ['podUid','containerId','startedAt','replicaSet','image','workers','master','config'] as const)
    assert.ok(typeof identity[field]==='string' && identity[field].trim());
  assert.ok(Number.isInteger(identity.restartCount) && Number.isInteger(identity.generation));
  for (const [i,{at:time,...next}] of watch.entries()) {
    assert.deepEqual(next,identity);
    if(i)assert.ok(time>watch[i-1].at && time-watch[i-1].at<=10000);
  }
  assert.equal(e.before,404);
  assert.deepEqual(e.selective,[403,200]);
  assert.deepEqual(e.revoked,[404,404,404]);
}

test('evidence validator rejects dropped probes, worker replacements, key reuse and partial observations',()=>{
  const stream=(key:string,count:number,start:number)=>Array.from({length:count},(_,i)=>({
    requestId:key+i,thumbprint:key.repeat(43),at:start+i*1000,status:200,verified:true}));
  const good:Evidence={baseline:stream('a',211,0),added:stream('b',131,80000),
    watch:Array.from({length:43},(_,i)=>({at:i*5000,podUid:'pod',containerId:'cid',startedAt:'time',
      restartCount:1,generation:1,replicaSet:'rs',image:'sha',workers:'w',master:'m',config:'cfg'})),
    enrolledAt:60000,projectedAt:65000,deployedAt:70000,appliedAt:80000,
    oldSecretVersion:'1',newSecretVersion:'2',attemptId:'11111111-1111-4111-8111-111111111111',
    before:404,selective:[403,200],revoked:[404,404,404]};
  validate(good);
  const cases:((e:Evidence)=>void)[]=[
    e=>e.baseline.splice(77,1),e=>e.baseline[51].status=503,e=>e.watch[1].workers='new',
    e=>e.watch[5].restartCount=0,e=>e.watch.splice(1,4),e=>e.added.pop(),e=>e.added.length=0,
    e=>e.added.forEach(s=>s.thumbprint=e.baseline[0].thumbprint),e=>e.watch[0].podUid='new',
    e=>e.added[0].requestId=e.baseline[0].requestId,e=>e.revoked.pop(),
  ];
  for (const change of cases){const copy=structuredClone(good);change(copy);assert.throws(()=>validate(copy));}
});
const evidence=process.env.APP_API_ONBOARDING_EVIDENCE;
test('Hangzhou dev sanitized onboarding evidence',{skip:!evidence},()=>{
  validate(JSON.parse(readFileSync(evidence!,'utf8')));
});
