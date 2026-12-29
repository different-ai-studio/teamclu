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
});

test('default registry accepts independent teams and rejects inconsistent ownership across roles', async () => {
  const other = Array.from({ length: 5 }, (_, i) => {
    const targetAppId = randomUUID();
    return { ...row, teamId: randomUUID(), targetAppId, keyId: targetAppId + '-v1',
      appCode: 'a-0zbwknx9mxd' + (i + 3), fcEndpoint: 'https://demo' + i + '.cn-hangzhou-vpc.fcapp.run',
      callerAppIds: [randomUUID()], attemptId: randomUUID() };
  });
  const read = (rows: unknown[]) => loadRegistry({ environmentId, defaultAccess: true }, 12, async () => rows);
  assert.equal((await read([row, ...other])).size, 6);
  await assert.rejects(read([{ ...row, environmentId: randomUUID() }]));
  for (const id of [caller, targetAppId, 'bad-id']) {
    await assert.rejects(read([row, { ...other[0], callerAppIds: [id] }]));
  }
});

test('eight targets renew with at most four concurrent requests even if the first fails', async () => {
  let active = 0, peak = 0;
  const seen: number[] = [];
  await assert.rejects(refreshTargets([1,2,3,4,5,6,7,8], async id => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    seen.push(id);
    if (id === 1) throw Error();
  }));
  assert.equal(peak, 4);
  assert.deepEqual(seen, [1,2,3,4,5,6,7,8]);
});

test('over-budget publication emits a capacity alert but renewal can still read the entire registry', async t => {
  const rows = Array.from({ length: 9 }, (_, i) => {
    const targetAppId = randomUUID();
    return { ...row, targetAppId, keyId: targetAppId + '-v1', attemptId: randomUUID(),
      appCode: 'a-0zbwknx9mxd' + i, fcEndpoint: 'https://demo' + i + '.cn-hangzhou-vpc.fcapp.run' };
  });
  const alerts: string[] = [];
  t.mock.method(console, 'error', (line: string) => alerts.push(line));
  const read = (generation: number | null) => loadRegistry({ environmentId, defaultAccess: true }, generation, async () => rows);
  await assert.rejects(read(1), /refresh budget/);
  assert.match(alerts[0], /refresh budget/);
  assert.equal((await read(null)).size, rows.length);
});

test('legacy registry cannot silently discard scoped identity', async () => {
  for (const patch of [{version:2}, {targetAppEnvironmentId:randomUUID()}]) {
    await assert.rejects(loadRegistry(config,12,async()=>[{...row,...patch}]));
  }
});
