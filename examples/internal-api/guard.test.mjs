import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {createGuard} from './guard.mjs';
import {callProvider} from './caller.mjs';

const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const aud=randomUUID(), consumername=randomUUID(), iss='teamclu-app-internal-kong', kid=aud+'-v1';
const jwk={...publicKey.export({format:'jwk'}),kid,use:'sig',alg:'RS256'};
const guard=createGuard({TEAMCLU_INTERNAL_API_ISSUER:iss,TEAMCLU_INTERNAL_API_APP_ID:aud,
  TEAMCLU_INTERNAL_API_DEPLOY_REVISION:'build',TEAMCLU_INTERNAL_API_JWKS:JSON.stringify({keys:[jwk]})});
const path='/internal/api/v1/items', iat=Math.floor(Date.now()/1000);
function token(changes={},header={},key=privateKey){
  const payload={iat,exp:iat+60,iss,aud,jti:randomUUID(),consumername,...changes};
  const data=[{alg:'RS256',kid,...header},payload].map(o=>Buffer.from(JSON.stringify(o)).toString('base64url')).join('.');
  return data+'.'+sign('sha256',Buffer.from(data),key).toString('base64url');
}
const req=(jwt,url=path)=>({url,method:'GET',headers:{'x-teamclu-origin-token':jwt,'x-teamclu-caller-app':'forged'}});
test('guard requires exact private route and independent RS256 caller proof',()=>{
  assert.equal(guard(req(token()),'GET',path).callerAppId,consumername);
  for(const jwt of [undefined,token({iss:'login'}),token({aud:[aud]}),token({aud:randomUUID()}),token({iat:iat-60,exp:iat}),
    token({exp:iat+61}),token({consumername:'spoof'}),token({},{alg:'HS256'}),token({},{kid:'other'}),
    token({}, {}, generateKeyPairSync('rsa',{modulusLength:2048}).privateKey)])
    assert.equal(guard(req(jwt),'GET',path).status,401);
  for(const url of [path+'/',path+'%2f',path+'/../items',path+'?query=1'])
    assert.equal(guard(req(token(),url),'GET',path).status,404);
  assert.equal(guard(req(token()),'POST',path).status,404);
});
test('private readiness is a negative probe and never returns a credential',()=>{
  const request=req('invalid','/internal/api/v1/teamclu-readiness');
  const nonce=randomUUID();
  request.headers['x-teamclu-readiness-nonce']=nonce;
  const {status,body}=guard(request,'GET',path);
  assert.equal(status,401);
  assert.deepEqual(Object.keys(body).sort(),['appId','nonce','revision','thumbprint']);
  assert.equal(body.nonce,nonce);
});
test('caller rejects untrusted upstream before attempting network access',async()=>{
  await assert.rejects(callProvider('evil.example','GET',path),/Invalid internal request/);
});
