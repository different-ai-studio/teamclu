import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fixture } from './apig-fixture.js';
import { createApigClient, type ApigGrant } from '../../src/lib/app-api/apig-client.js';
import { runApigRetirement } from '../../src/lib/app-api/apig-retirement.js';

async function setup(dns = false) {
  const gatewayEnvironmentId = randomUUID(), target = randomUUID(), callerAppEnvironmentId = randomUUID();
  const alias = target + '.internal.example', path = '/internal/api/v1/items';
  const host = dns ? 'private.cn-hangzhou-vpc.fcapp.run' : alias;
  const namespace = { environmentId:'env', httpApiId:'api', accountId:'123', region:'cn-hangzhou' };
  const config = { ...namespace, gatewayEnvironmentId, instanceId:'gw', domainIds:{[alias]:'dom'},
    ...(dns ? {originDomainIds:{[host]:'dom'}} : {}) };
  const { call, rows, writes, settings } = fixture(host);
  const client = createApigClient(config,call);
  const originKey = randomBytes(32).toString('base64url');
  const grant: ApigGrant = {
    ...(dns ? {dns,resolveOriginKey:async()=>originKey} : {}),
    gatewayEnvironmentId, instanceId:'gw', callerAppEnvironmentId, reservationId:randomUUID(),
    routeKey:[gatewayEnvironmentId,target,'GET',path].join(':'), current:async()=>true,
    consumerId:null,serviceId:null,routeId:null,ruleId:null,apiKey:'x'.repeat(43),
    route:{gatewayEnvironmentId,targetAppEnvironmentId:target,method:'GET',path,host,
      routeKey:[gatewayEnvironmentId,target,'GET',path].join(':'),
      backend:dns
        ? {sourceType:'DNS',originHost:host,accountId:'123',region:'cn-hangzhou',functionName:'provider',serviceTls:'SIMPLE'}
        : {accountId:'123',region:'cn-hangzhou',functionName:'provider',qualifier:'4',serviceTls:'SIMPLE'}}};
  const ids = await client.grant(grant);
  const proof = { kind:'rotate', namespace, gatewayEnvironmentId, instanceId:'gw', consumerId:ids.consumerId,
    operationId:randomUUID(), appId:randomUUID(), appEnvironmentId:callerAppEnvironmentId,
    reservationId:grant.reservationId, secretId:randomUUID(), generation:'2', bindingRevision:'7' };
  let current = true;
  const finished: any[] = [];
  const stop = new AbortController();
  let checks = 0;
  let cancelAt = 0;
  const rpc = async (name:string, args:Record<string,unknown>) => {
    if(name==='app_api_apig_exit_next') return proof;
    assert.deepEqual(args.p_proof,proof);
    if(name==='app_api_apig_exit_current') {
      if (++checks === cancelAt) stop.abort();
      return current;
    }
    assert.equal(name,'app_api_apig_exit_finish');
    finished.push(args);
    return true;
  };
  const run = () => runApigRetirement({config,call,rpc,signal:stop.signal,env:{APP_SECRETS_ENCRYPTION_KEY:randomBytes(32).toString('base64')}});
  writes.length=0;
  return { run, client, grant, ids, rows, writes, settings, finished, proof, cancelDuringCheck:(n:number)=>{cancelAt=n;}, expire:()=>{current=false;} };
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

test('shutdown during a proof check fences remote disable and local replacement',async()=>{
  const before = await setup();
  before.cancelDuringCheck(2);
  await assert.rejects(before.run(),/apig_retirement_unconfirmed/);
  assert.deepEqual(before.writes,[]);
  assert.deepEqual(before.finished,[]);

  const after = await setup();
  after.cancelDuringCheck(3);
  await assert.rejects(after.run(),/apig_retirement_unconfirmed/);
  assert.deepEqual(after.writes,['UpdateConsumer']);
  assert.deepEqual(after.finished,[]);
});

test('DNS withdrawal survives lost rule response and disable readback without disturbing a shared provider',async()=>{
  const {client,grant,ids,run,rows,writes,settings,finished,proof}=await setup(true);
  const peer = await client.grant({...grant, callerAppEnvironmentId:randomUUID(),
    reservationId:randomUUID(), apiKey:'y'.repeat(43),serviceId:ids.serviceId,routeId:ids.routeId});
  assert.equal(peer.serviceId,ids.serviceId);
  assert.equal(peer.routeId,ids.routeId);
  const policies = structuredClone(rows.ListPolicies);
  writes.length=0;
  settings.timeout='RemoveConsumerAuthorizationRule';
  const withdrawal = {...grant,...ids,resolveOriginKey:async()=>{throw Error('withdrawal must not read origin key');}};
  await client.revoke(withdrawal);
  await client.revoke(withdrawal);
  proof.kind='undeploy';
  settings.mutate=()=>{settings.deny='GetConsumer';};
  await assert.rejects(run(),/apig_retirement_unconfirmed/);
  assert.deepEqual(finished,[]);
  settings.deny='';
  await run();
  assert.equal(finished.length,1);
  assert.deepEqual(writes,['RemoveConsumerAuthorizationRule','UpdateConsumer']);
  assert.deepEqual(rows.ListConsumers.map(c=>c.enable),[false,true]);
  assert.deepEqual(rows.QueryConsumerAuthorizationRules.map(r=>r.consumerId),[peer.consumerId]);
  assert.ok(isDeepStrictEqual(rows.ListPolicies,policies),'shared policies changed');
});
