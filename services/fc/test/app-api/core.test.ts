import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createStageOneFeature, authenticateStageOneService } from '../../src/lib/app-api/config.js';
import { makeCallerCredentials, callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { makeRuntimeJobs } from '../../src/lib/app-api/runtime-jobs.js';
import { appJwtSigningKey } from '../../src/lib/app-api/runtime-types.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { seal, open } from '../../src/lib/provisioning/app-secrets.js';
const E='11111111-1111-4111-8111-111111111111', A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const env={APP_API_STAGE_ONE_ENABLED:'true',APP_API_GATEWAY_ENVIRONMENT_ID:E,APP_API_RUNTIME_SERVICE_ID:'publisher',APP_API_RUNTIME_SERVICE_TOKEN:Buffer.alloc(32,8).toString('base64url'),APP_SECRETS_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64')};
const identity={environmentId:E,serviceId:'publisher'};
test('feature off ignores malformed scoped configuration and creates zero dependencies',()=>{
 let calls=0;
 for(const flag of [undefined,'false']) assert.equal(createStageOneFeature({...env,APP_API_STAGE_ONE_ENABLED:flag,APP_API_GATEWAY_ENVIRONMENT_ID:'bad'},()=>{calls++; throw Error('dependency');}),null);
 assert.equal(calls,0);
 assert.throws(()=>createStageOneFeature({...env,APP_API_STAGE_ONE_ENABLED:'true',APP_API_GATEWAY_ENVIRONMENT_ID:'bad'},()=>{calls++;}),/configuration/);
 assert.equal(calls,0);
});
test('service authentication binds exact configured environment and service identity',()=>{
 const config=createStageOneFeature(env,c=>c)!;
 assert.deepEqual(authenticateStageOneService(config,'Bearer '+env.APP_API_RUNTIME_SERVICE_TOKEN,E,'publisher'),identity);
 for(const [header,scope,name] of [['Bearer wrong',E,'publisher'],['Bearer '+env.APP_API_RUNTIME_SERVICE_TOKEN,A,'publisher'],['Bearer '+env.APP_API_RUNTIME_SERVICE_TOKEN,E,'other']]) assert.throws(()=>authenticateStageOneService(config,header,scope,name),/denied/);
});
test('credential retries read persisted username and original ciphertext; deployment requires admin and receipt',async()=>{
 let row:any; let ciphertext=''; let receipt=false; let admin=true; let writes=0;
 const host={
  assertAppAdmin:async()=>{if(!admin)throw Error('denied');},
  assertDeploymentReceipt:async()=>{if(!receipt)throw Error('receipt denied');},
  rpc:async(name:string,args:any)=>{writes++; assert.equal(args.p_environment_id,E); if(name==='app_api_ensure_caller'){assert.equal(Object.keys(args).sort().join(','),'p_app_id,p_ciphertext,p_environment_id,p_idempotency_key'); if(!row){ciphertext=args.p_ciphertext;row={id:C,environment_id:E,app_id:A,username:'app-'+C,secret_kind:callerCredentialKind(E,A),credential_revision:1,deployed_revision:null};}return row;} assert.equal(name,'app_api_ack_caller_deploy');assert.equal(args.p_app_revision,'deployed-sha');return {...row,deployed_revision:1};},
  readCaller:async()=>row,
  readCiphertext:async()=>ciphertext,
 };
 const credentials=makeCallerCredentials(E,host,env);
 assert.deepEqual(await credentials.ensure(A,'one'),{appId:A,revision:1,deployedRevision:null});
 const first=ciphertext; await credentials.ensure(A,'two'); assert.equal(ciphertext,first);
 assert.equal(open(callerCredentialKind(E,A),first,env).length>20,true);
 assert.throws(()=>open(callerCredentialKind(C,A),first,env));
 assert.deepEqual((await credentials.readEnv(identity,A)).env,{TEAMCLU_INTERNAL_API_USERNAME:'app-'+C,TEAMCLU_INTERNAL_API_PASSWORD:open(callerCredentialKind(E,A),first,env)});
 await assert.rejects(credentials.readEnv({...identity,environmentId:C},A),/denied/);
 await assert.rejects(credentials.ackDeployment(A,1,'deployed-sha'),/receipt/);
 assert.equal(writes,2);receipt=true;await credentials.ackDeployment(A,1,'deployed-sha');admin=false;
 await assert.rejects(credentials.ensure(A,'three'),/denied/);assert.equal(writes,3);
 admin=true; assert.equal(JSON.stringify(await credentials.metadata(A)).includes('password'),false);
});
test('internal credential errors do not expose SQL payloads or decrypted material',async()=>{
 const credentials=makeCallerCredentials(E,{assertAppAdmin:async()=>{},assertDeploymentReceipt:async()=>{},rpc:async()=>{throw Error('secret-password ciphertext');},readCaller:async()=>null,readCiphertext:async()=>null},env);
 await assert.rejects(credentials.ensure(A,'one'),e=>e instanceof Error && !e.message.includes('secret-password') && !e.message.includes('ciphertext'));
});
test('jobs use exact env-scoped SQL signatures and deny wrong environment before RPC',async()=>{
 const calls:any[]=[];const jobs=makeRuntimeJobs(E,async(name,args)=>{calls.push([name,args]);return name==='app_api_claim'?[]:true;});
 await jobs.enqueue(identity,A,'key');assert.deepEqual(calls.pop(),['app_api_enqueue',{p_environment_id:E,p_app_id:A,p_idempotency_key:'key'}]);
 assert.equal(await jobs.claim(identity,'boot-1',60),null);
 const lease={id:C,generation:3,lease_token:A};
 await jobs.valid(identity,lease);await jobs.renew(identity,lease,30);await jobs.finish(identity,lease,{success:false,errorCode:'READBACK_FAILED'});
 assert.deepEqual(calls.at(-1),['app_api_finish',{p_environment_id:E,p_job_id:C,p_generation:3,p_lease_token:A,p_success:false,p_snapshot_hash:null,p_error_code:'READBACK_FAILED'}]);
 const count=calls.length;await assert.rejects(jobs.valid({...identity,environmentId:C},lease),/denied/);assert.equal(calls.length,count);
 await assert.rejects(jobs.finish(identity,lease,{success:true,snapshotHash:'bad'}),/completion/);
});
test('v1 key paths have no suffix and public PEM validation rejects all private material',()=>{
 const ref=appJwtSigningKey(A);assert.deepEqual(ref,{keyId:A+'-v1',filename:A+'-v1',privateKeyPath:'/run/secrets/app-jwt/'+A+'-v1'});
 const pair=generateKeyPairSync('rsa',{modulusLength:2048});
 const publicKeyPem=pair.publicKey.export({format:'pem',type:'spki'}).toString();
 const row={environmentId:E,teamId:C,appId:A,keyId:ref.keyId,revision:1,publicKeyPem};
 const result=validatePublicKeyMetadata(row);assert.equal(result.jwks.keys[0].alg,'RS256');assert.equal(result.jwks.keys[0].kid,ref.keyId);assert.equal('d' in result.jwks.keys[0],false);
 for(const patch of [{publicKeyPem:pair.privateKey.export({format:'pem',type:'pkcs8'}).toString()},{keyId:A+'-v2'},{revision:2},{publicKeyPem:{kty:'RSA',d:'secret'}}])assert.throws(()=>validatePublicKeyMetadata({...row,...patch} as any),/public key/);
 assert.throws(()=>validatePublicKeyMetadata({...row,publicKeyPem:publicKeyPem+'\nPRIVATE KEY'}),/public key/);
 assert.notEqual(seal(callerCredentialKind(E,A),'p',env),seal(callerCredentialKind(E,A),'p',env));
});

test('public metadata rejects unexpected private PEM or JWK fields instead of copying them to output',()=>{
 const pair=generateKeyPairSync('rsa',{modulusLength:2048});
 const row={environmentId:E,teamId:C,appId:A,keyId:A+'-v1',revision:1,publicKeyPem:pair.publicKey.export({format:'pem',type:'spki'}).toString()};
 for(const field of [{privateKeyPem:'secret'},{jwk:{kty:'RSA',d:'secret'}},{d:'secret'}])assert.throws(()=>validatePublicKeyMetadata({...row,...field}),/public key/);
});

test('service token must encode at least 32 bytes and use canonical unpadded base64url',()=>{
 for(const token of ['x'.repeat(32),Buffer.alloc(31).toString('base64url'),Buffer.alloc(32).toString('base64'),'x'.repeat(43)]) {
  assert.throws(()=>createStageOneFeature({...env,APP_API_RUNTIME_SERVICE_TOKEN:token},c=>c),/configuration/);
 }
});
