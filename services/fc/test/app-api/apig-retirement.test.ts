import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { fixture } from './apig-fixture.js';
import { createApigClient } from '../../src/lib/app-api/apig-client.js';
import { runApigRetirement } from '../../src/lib/app-api/apig-retirement.js';

async function setup() {
  const gatewayEnvironmentId = randomUUID(), target = randomUUID(), callerAppEnvironmentId = randomUUID();
  const host = target + '.internal.example', path = '/internal/api/v1/items';
  const namespace = { environmentId:'env', httpApiId:'api', accountId:'123', region:'cn-hangzhou' };
  const config = { ...namespace, gatewayEnvironmentId, instanceId:'gw', domainIds:{[host]:'dom'} };
  const { call, rows, writes, settings } = fixture(host);
  const client = createApigClient(config,call);
  const grant = {gatewayEnvironmentId, instanceId:'gw', callerAppEnvironmentId, reservationId:randomUUID(),
    routeKey:[gatewayEnvironmentId,target,'GET',path].join(':'), current:async()=>true,
    consumerId:null,serviceId:null,routeId:null,ruleId:null,apiKey:'x'.repeat(43),
    route:{gatewayEnvironmentId,targetAppEnvironmentId:target,method:'GET',path,host,
      routeKey:[gatewayEnvironmentId,target,'GET',path].join(':'),
      backend:{accountId:'123',region:'cn-hangzhou',functionName:'provider',qualifier:'4',serviceTls:'SIMPLE' as const}}};
  const ids = await client.grant(grant);
  const proof = { kind:'rotate', namespace, gatewayEnvironmentId, instanceId:'gw', consumerId:ids.consumerId,
    operationId:randomUUID(), appId:randomUUID(), appEnvironmentId:callerAppEnvironmentId,
    reservationId:grant.reservationId, secretId:randomUUID(), generation:'2', bindingRevision:'7' };
  let current = true;
  const finished: any[] = [];
  const rpc = async (name:string, args:Record<string,unknown>) => {
    if(name==='app_api_apig_exit_next') return proof;
    assert.deepEqual(args.p_proof,proof);
    if(name==='app_api_apig_exit_current') return current;
    assert.equal(name,'app_api_apig_exit_finish');
    finished.push(args);
    return true;
  };
  const run = () => runApigRetirement({config,call,rpc,env:{APP_SECRETS_ENCRYPTION_KEY:randomBytes(32).toString('base64')}});
  writes.length=0;
  return { run, client, grant, rows, writes, settings, finished, proof, expire:()=>{current=false;} };
}

test('lost disable response requires readback before sealed replacement, stale reservation stays disabled',async()=>{
  const {run,client,grant,settings,rows,finished,writes}=await setup();
  settings.timeout='UpdateConsumer';
  await run();
  assert.deepEqual(writes,['UpdateConsumer']);
  assert.equal(rows.ListConsumers[0].enable,false);
  assert.equal(finished.length,1);
  assert.match(finished[0].p_ciphertext,/^[A-Za-z0-9+/]{95}=$/);
  await assert.rejects(client.grant(grant));
  await client.grant({...grant,reservationId:randomUUID(),apiKey:'y'.repeat(43)});
  assert.deepEqual(rows.ListConsumers.map(x=>x.enable),[false,true]);
});

test('mismatched scope, expired operation and unconfirmed remote update cannot issue credentials',async()=>{
  const {run,rows,proof,expire,writes,finished,settings}=await setup();
  proof.namespace.httpApiId='other';
  await assert.rejects(run());
  proof.namespace.httpApiId='api';
  settings.mutate=()=>{rows.ListConsumers[0].enable=true;};
  await assert.rejects(run());
  expire();
  await assert.rejects(run());
  assert.equal(finished.length,0);
  assert.deepEqual(writes,['UpdateConsumer']);
});

test('uninstall confirms only disabled consumer and never issues replacement',async()=>{
  const {run,proof,finished,rows}=await setup();
  proof.kind='undeploy';
  await run();
  assert.equal(rows.ListConsumers[0].enable,false);
  assert.equal(finished[0].p_secret,null);
  assert.equal(finished[0].p_ciphertext,null);
});
