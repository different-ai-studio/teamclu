import { createGuard } from '../../../../examples/internal-api/guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, createHash } from 'node:crypto';
import { sealV2 } from '../../src/lib/provisioning/environment-secrets.js';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { scopedSigningKey } from '../../src/lib/app-api/runtime-types.js';
import { buildScopedDeployment } from '../../src/lib/app-api/deploy-receipt.js';
import { scopedProviderReady } from '../../src/lib/app-api/provider-readiness.js';
import { reserveScopedKey, readScopedPublicKey } from '../../src/lib/app-api/scoped-key-jobs.js';

const env = { APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
const scope = { appId: randomUUID(), appEnvironmentId: randomUUID(), teamId: randomUUID() };
const deployment = { ...scope, attemptId: randomUUID(), revision: 'build-1' };
const gw = randomUUID(), other = randomUUID();
const {appId,appEnvironmentId} = scope;
function caller(gatewayEnvironmentId: string) {
  const secretId = randomUUID(), kind = callerCredentialKind(gatewayEnvironmentId, appId);
  const binding = { ...scope, gatewayEnvironmentId, role: 'caller' as const, revision: 1 as const,
    reservationId: randomUUID(), secretId };
  const secret = { id: secretId, app_id: appId, app_environment_id: appEnvironmentId, kind,
    credential_revision: 1, encryption_version: 2, revoked_at: null,
    ciphertext: sealV2({appId,appEnvironmentId,kind},secretId,randomBytes(32).toString('base64url'),env) };
  return {binding,secret,targets:['e-'+randomUUID().replaceAll('-','')+'.gateway.test']};
}
const {publicKey} = generateKeyPairSync('rsa',{modulusLength:3072});
const {e,n} = publicKey.export({format:'jwk'});
const thumbprint = createHash('sha256').update(JSON.stringify({e,kty:'RSA',n})).digest('base64url');
const keyId = 'v2-'+randomUUID(), reservationId=randomUUID();
const binding = {...scope, role:'provider' as const, gatewayEnvironmentId:gw, revision:1 as const, reservationId,keyId,thumbprint};
const key = {publicKeyPem:publicKey.export({type:'spki',format:'pem'}).toString(),reservationId,keyId,thumbprint};
const provider = {binding,key};
const a=caller(gw), b=caller(other);
test('deploys one environment with two independent gateway credentials and only the assigned public key',()=>{
  const result=buildScopedDeployment(deployment,[a,b],[provider],env);
  assert.equal(result.TEAMCLU_INTERNAL_API_ATTEMPT_ID,deployment.attemptId);
  const gateways=JSON.parse(result.TEAMCLU_INTERNAL_API_GATEWAYS);
  assert.equal(result.TEAMCLU_INTERNAL_API_VERSION,'2');
  assert.equal(result.TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID,appEnvironmentId);
  assert.equal(gateways[gw].caller.username,a.binding.reservationId);
  assert.notEqual(gateways[gw].caller.password,gateways[other].caller.password);
  assert.equal(gateways[gw].provider.jwks.keys[0].kid,keyId);
  assert.ok(!gateways[other].provider);
  assert.equal(result.TEAMCLU_INTERNAL_API_GATEWAYS,buildScopedDeployment(deployment,[b,a],[provider],env).TEAMCLU_INTERNAL_API_GATEWAYS);
});
test('fails closed on sibling, duplicate, revoked, wrong role, untrusted target and wrong key',()=>{
  const build=(c=[a],p=[provider])=>buildScopedDeployment(deployment,c,p,env);
  for(const field of ['appEnvironmentId','appId','teamId','gatewayEnvironmentId','secretId','role']){
    assert.throws(()=>build([{...a,binding:{...a.binding,[field]:randomUUID()}}]));
  }
  for(const patch of [{credential_revision:2},{revoked_at:'now'},{encryption_version:1},{id:randomUUID()}]){
    assert.throws(()=>build([{...a,secret:{...a.secret,...patch}}]));
  }
  assert.throws(()=>build([a,a]));
  assert.throws(()=>build([a,{...b,targets:a.targets}]));
  assert.throws(()=>build([{...a,targets:['http://user.invalid']}]));
  assert.throws(()=>build([a],[provider,provider]));
  for(const patch of [{keyId:appId+'-v1'},{thumbprint:'wrong'},{reservationId:randomUUID()},{publicKeyPem:'invalid'}]){
    assert.throws(()=>build([a],[{binding,key:{...key,...patch}}]));
  }
});
test('checks exact key job scope and persisted public proof',async()=>{
  const job={...scope,gatewayEnvironmentId:gw,role:'provider',reservationId,revision:1,generation:'9007199254740993',
    jobId:randomUUID(),keyId};
  const tx=(value:unknown)=>({
    actorId:randomUUID(),
    async query(sql:string,params:unknown[]){
      if(sql.includes('reserve')) assert.deepEqual(params.slice(-2),[job.generation,'17']);
      return {rows:[{job:value,material:value}]};
    },
  });
  const request = {...binding,expectedGeneration:job.generation,expectedBindingRevision:"17"};
  await assert.rejects(reserveScopedKey(tx(job),{...request,expectedBindingRevision:""}));
  assert.deepEqual(await reserveScopedKey(tx(job),request),job);
  for(const patch of [{appEnvironmentId:randomUUID()},{gatewayEnvironmentId:other},{reservationId:randomUUID()},
    {generation:1},{lease:randomUUID()},{keyId:'../key'}]){
    await assert.rejects(reserveScopedKey(tx({...job,...patch}),request));
  }
  assert.deepEqual(await readScopedPublicKey(tx(key),binding),key);
  await assert.rejects(readScopedPublicKey(tx({...key,thumbprint:'x'.repeat(43)}),binding));
});
test('key projection, plugin and App proof are independent prerequisites',()=>{
  const nonce=randomUUID();
  const proof={attemptId:deployment.attemptId,appId,appEnvironmentId,gatewayEnvironmentId:gw,revision:deployment.revision,nonce,thumbprint};
  const guard = createGuard(buildScopedDeployment(deployment,[a,b],[provider],env));
  const path = '/internal/api/v1/teamclu-readiness';
  const response = guard({method:'GET',url:path,headers:{
    'x-teamclu-readiness-nonce':nonce,'x-teamclu-gateway-environment-id':gw
  }},'GET',path);
  assert.deepEqual(response,{status:401,body:proof});
  const signedProbe={...proof,keyId,reservationId,verified:true};
  const observation={attemptId:deployment.attemptId,keyId,pluginVersion:2,mountedThumbprint:thumbprint,
    signedProbe,status:401,body:proof};
  assert.equal(scopedProviderReady(deployment,provider,nonce,observation),true);
  for(const patch of [{attemptId:randomUUID()},{keyId:randomUUID()},{pluginVersion:1},{mountedThumbprint:null},
    ...Object.keys(signedProbe).map(k=>({signedProbe:{...signedProbe,[k]:randomUUID()}})),{status:200},...Object.keys(proof).map(k=>({body:{...proof,[k]:randomUUID()}}))]){
    assert.equal(scopedProviderReady(deployment,provider,nonce,{...observation,...patch}),false);
  }
  assert.equal(scopedSigningKey(keyId).privateKeyPath,'/run/secrets/app-jwt/'+keyId);
  assert.throws(()=>scopedSigningKey(appId+'-v1'));
});
test('a different gateway cannot alias provider material',()=>{
  const second = {reservationId:randomUUID(), keyId:'v2-'+randomUUID()};
  assert.throws(()=>buildScopedDeployment(deployment,[],[provider,{
    binding:{...binding,...second,gatewayEnvironmentId:other},key:{...key,...second}
  }],env));
});
