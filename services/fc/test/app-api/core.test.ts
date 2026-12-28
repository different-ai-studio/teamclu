import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { makeCallerCredentials, callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { appJwtSigningKey } from '../../src/lib/app-api/runtime-types.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { seal, open } from '../../src/lib/provisioning/app-secrets.js';
const E='11111111-1111-4111-8111-111111111111', A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const env={APP_SECRETS_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64')};
const identity={environmentId:E,serviceId:'cloud-api'};
test('credential retries read persisted username and original ciphertext; deployment requires admin and receipt',async()=>{
 let row:any; let ciphertext=''; let receipt=false; let admin=true; let writes=0;
 const host={
  assertAppAdmin:async()=>{if(!admin)throw Error('denied');},
  assertDeploymentReceipt:async()=>{if(!receipt)throw Error('receipt denied');},
  rpc:async(name:string,args:any)=>{writes++; assert.equal(args.p_environment_id,E); if(name==='app_api_ensure_caller'){assert.equal(Object.keys(args).sort().join(','),'p_app_id,p_ciphertext,p_environment_id,p_idempotency_key'); if(!row){ciphertext=args.p_ciphertext;row={id:C,environment_id:E,app_id:A,username:'app-'+C,secret_kind:callerCredentialKind(E,A),credential_revision:1,deployed_revision:null};}return row;} assert.equal(name,'app_api_ack_caller_deploy');assert.equal(args.p_app_revision,'deployed-sha');return {...row,deployed_revision:1};},
  readCaller:async()=>row,
  binding:async()=>({enabled:false,initialEnvironmentId:null}),readSecretById:async()=>null,readLegacySecret:async(app_id:string,kind:string)=>({id:C,app_id,kind,ciphertext,app_environment_id:null,
    encryption_version:1,credential_revision:1,revoked_at:null}),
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
 const credentials=makeCallerCredentials(E,{assertAppAdmin:async()=>{},assertDeploymentReceipt:async()=>{},rpc:async()=>{throw Error('secret-password ciphertext');},readCaller:async()=>null,binding:async()=>({enabled:false,initialEnvironmentId:null}),readSecretById:async()=>null,readLegacySecret:async()=>null},env);
 await assert.rejects(credentials.ensure(A,'one'),e=>e instanceof Error && !e.message.includes('secret-password') && !e.message.includes('ciphertext'));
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

test('parallel V2 retries read only the winning scoped identity and never fall back on a bad reference', async () => {
  const initialEnvironmentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let row, secret;
  const credentials = makeCallerCredentials(E, {
    assertAppAdmin: async () => {}, assertDeploymentReceipt: async () => {},
    binding: async () => ({ enabled: true, initialEnvironmentId }),
    rpc: async (name, args) => {
      assert.equal(name, 'app_api_ensure_caller_v2');
      assert.equal(args.p_app_environment_id, initialEnvironmentId);
      if (!row) {
        row = { id: C, app_id: A, app_environment_id: initialEnvironmentId, environment_id: E,
          username: 'app-' + C, secret_id: args.p_secret_id, secret_kind: callerCredentialKind(E, A), credential_revision: 1 };
        secret = { id: row.secret_id, app_id: A, app_environment_id: initialEnvironmentId, kind: row.secret_kind,
          ciphertext: args.p_ciphertext, credential_revision: 1, encryption_version: 2, revoked_at: null };
      }
      return row;
    },
    readCaller: async () => row,
    readSecretById: async () => secret,
    readLegacySecret: async () => assert.fail('unexpected fallback'),
  }, env);
  const [first, second] = await Promise.all([credentials.ensure(A, 'same'), credentials.ensure(A, 'same')]);
  assert.deepEqual(first, second);
  assert.ok((await credentials.readEnv(identity, A)).env.TEAMCLU_INTERNAL_API_PASSWORD.length === 43);
  row.secret_id = E;
  await assert.rejects(credentials.readEnv(identity, A), /credential unavailable/);
  row.secret_id = null;
  await assert.rejects(credentials.readEnv(identity, A), /credential unavailable/);
});
