import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createHash,generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {createGuard, createApigGuard} from './guard.mjs';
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

const gateway=randomUUID(), second=randomUUID(), appEnvironmentId=randomUUID(), attemptId=randomUUID();
const scopedEnv={
  TEAMCLU_INTERNAL_API_ATTEMPT_ID:attemptId,
  TEAMCLU_INTERNAL_API_VERSION:'2', TEAMCLU_INTERNAL_API_APP_ID:aud,
  TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID:appEnvironmentId,
  TEAMCLU_INTERNAL_API_ISSUER:iss, TEAMCLU_INTERNAL_API_DEPLOY_REVISION:'build',
};
const withGateways=entries=>({...scopedEnv,TEAMCLU_INTERNAL_API_GATEWAYS:JSON.stringify(entries)});
const v1Env={TEAMCLU_INTERNAL_API_ISSUER:iss,TEAMCLU_INTERNAL_API_APP_ID:aud,
  TEAMCLU_INTERNAL_API_DEPLOY_REVISION:'build',TEAMCLU_INTERNAL_API_JWKS:JSON.stringify({keys:[jwk]})};

test('legacy binding rejects scoped claims and partial scoped deployments',()=>{
  assert.equal(guard(req(token({ver:2})),'GET',path).status,401);
  for(const partial of [{TEAMCLU_INTERNAL_API_ATTEMPT_ID:attemptId},{TEAMCLU_INTERNAL_API_VERSION:'2'}, {TEAMCLU_INTERNAL_API_GATEWAYS:'{}'},
    {TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID:appEnvironmentId}, {TEAMCLU_INTERNAL_API_VERSION:''}])
    assert.throws(()=>createGuard({...v1Env,...partial}));
});

function scopedProvider(){
  const keyId='v2-'+randomUUID();
  const thumbprint=createHash('sha256').update(JSON.stringify({e:jwk.e,kty:'RSA',n:jwk.n})).digest('base64url');
  return {keyId,thumbprint,jwks:{keys:[{...jwk,kid:keyId}]}};
}

for(const ver of [1,2]){
  test(`v${ver} allows one second ahead only for iat and caps signed lifetime at 60 seconds`,t=>{
    t.mock.method(Date,'now',()=>1_700_000_000_999);
    const now=1_700_000_000;
    const provider=scopedProvider();
    const check=ver===1?guard:createGuard(withGateways({[gateway]:{provider}}));
    const claims=ver===1?{ver}:{ver,aud:appEnvironmentId,callerAppId:consumername,
      callerAppEnvironmentId:randomUUID(),callerReservationId:randomUUID(),consumername:undefined,
      targetAppId:aud,targetAppEnvironmentId:appEnvironmentId,gatewayEnvironmentId:gateway,method:'GET',path};
    const verify=times=>check(req(token({...claims,...times},{kid:ver===1?kid:provider.keyId})),'GET',path);
    assert.equal(verify({iat:now,exp:now+1,nbf:now}).callerAppId,consumername);
    assert.equal(verify({iat:now+1,exp:now+61}).callerAppId,consumername);
    for(const times of [
      {iat:now+2,exp:now+62},
      {iat:now+1,exp:now+1},
      {iat:now+1,exp:now},
      {iat:now,exp:now+61},
      {iat:now-1,exp:now},
      {iat:now,exp:now+60,nbf:now+1},
    ]) assert.deepEqual(verify(times),{status:401},JSON.stringify(times));
  });
}

test('scoped readiness reports only the selected deployment proof and rejects inconsistent key metadata',()=>{
  const provider=scopedProvider();
  const {thumbprint}=provider;
  const guard=createGuard(withGateways({[gateway]:{provider},[second]:{caller:{username:consumername,password:'dummy',targets:[]}}}));
  const nonce=randomUUID();
  for(const jwt of [undefined,'invalid']){
    const request=req(jwt,'/internal/api/v1/teamclu-readiness');
    request.headers['x-teamclu-readiness-nonce']=nonce;
    for(const id of [undefined,second,randomUUID(),gateway]){
      request.headers['x-teamclu-gateway-environment-id']=id;
      assert.deepEqual(guard(request,'GET',path),id===gateway?
        {status:401,body:{appId:aud,appEnvironmentId,gatewayEnvironmentId:id,attemptId,revision:'build',nonce,thumbprint}}:{status:401});
    }
  }
  for(const changes of [{thumbprint:'wrong'},{keyId:kid},{jwks:{keys:[jwk]}},{jwks:{keys:[...provider.jwks.keys,jwk]}}])
    assert.throws(()=>createGuard(withGateways({[gateway]:{provider:{...provider,...changes}}})));
  assert.throws(()=>createGuard(withGateways({[gateway]:{provider},[second]:{provider}})));
  for(const invalid of [undefined,'bad',123])
    assert.throws(()=>createGuard({...withGateways({[gateway]:{provider}}),TEAMCLU_INTERNAL_API_ATTEMPT_ID:invalid}));
  const nextId='v2-'+randomUUID();
  const duplicateKey={...provider,keyId:nextId,jwks:{keys:[{...jwk,kid:nextId}]}};
  assert.throws(()=>createGuard(withGateways({[gateway]:{provider},[second]:{provider:duplicateKey}})));
  assert.throws(()=>createGuard({...withGateways({[gateway]:{provider}}),TEAMCLU_INTERNAL_API_DEPLOY_REVISION:' '}));
});

test('caller chooses one exact gateway binding and never follows a redirect',async t=>{
  const received=[];
  const server=createServer((request,response)=>{
    received.push([request.headers.host,request.headers.authorization]);
    response.writeHead(307,{location:'/redirect'}).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  // As in verify-once.test.mjs, route only the fixed transport through loopback.
  const source=(await readFile(new URL('./caller.mjs',import.meta.url),'utf8'))
    .replace("'alb-xhso7vqg0h2z2oari0.cn-hangzhou.alb.aliyuncsslb.com'","'127.0.0.1'")
    .replace('18080',String(server.address().port));
  assert.ok(source.includes("'127.0.0.1'")&&!source.includes('aliyuncsslb.com'));
  const {callProvider}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const host='e-'+'a'.repeat(32)+'.internal.test', other=host.replace('a','b');
  const first={username:randomUUID(),password:'example1',targets:[host]};
  const last={username:randomUUID(),password:'example2',targets:[other]};
  const config=(caller=last)=>withGateways({[gateway]:{caller:first},[second]:{caller}});
  assert.equal((await callProvider(other,'GET',path,config())).status,307);
  for(const address of ['https://'+host,host+':80',host+'.invalid',host.toUpperCase(),'qa-app-api.dev.teamclu.cn'])
    await assert.rejects(callProvider(address,'GET',path,config()),/Invalid/);
  for(const caller of [{...last,targets:[host]},{...last,username:'invalid'},{...last,password:''}])
    await assert.rejects(callProvider(host,'GET',path,config(caller)));
  for(const partial of [{TEAMCLU_INTERNAL_API_ATTEMPT_ID:attemptId},{TEAMCLU_INTERNAL_API_VERSION:'2'},{TEAMCLU_INTERNAL_API_GATEWAYS:''},
    {TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID:appEnvironmentId}])
    await assert.rejects(callProvider('qa-app-api.dev.teamclu.cn','GET',path,{
      TEAMCLU_INTERNAL_API_USERNAME:'example',TEAMCLU_INTERNAL_API_PASSWORD:'example',...partial}));
  await assert.rejects(callProvider(host,'GET',path,{...config(),TEAMCLU_INTERNAL_API_DEPLOY_REVISION:' '}));
  for(const invalid of [undefined,'bad',123])
    await assert.rejects(callProvider(host,'GET',path,{...config(),TEAMCLU_INTERNAL_API_ATTEMPT_ID:invalid}));
  assert.deepEqual(received,[[other,'Basic '+Buffer.from(last.username+':example2').toString('base64')]]);
});

const consumer = 'tc-consumer-' + 'a'.repeat(24);
const apigRequest = (url = path) => ({method: 'GET', url, headers: {
  'x-mse-consumer': consumer, authorization: 'Bearer business',
}});

test('APIG requires independent per-request source verification and cannot replace RS256 implicitly', () => {
  const trusted = apigRequest(path + '?page=2');
  const check = createApigGuard(request => request === trusted);
  assert.deepEqual(check(trusted, 'GET', path), {consumerName: consumer});
  assert.deepEqual(check(apigRequest(trusted.url), 'GET', path), {status: 401});
  assert.deepEqual(guard(apigRequest(), 'GET', path), {status: 401});
  assert.throws(() => createApigGuard(), /source/i);
  for (const verify of [() => false, () => 'true', async () => true, async () => { throw Error(); }, () => { throw Error(); }]) {
    const request = apigRequest();
    request.headers['x-teamclu-origin-token'] = token();
    request.headers['x-teamclu-origin-authorization'] = 'Bearer public';
    assert.deepEqual(createApigGuard(verify)(request, 'GET', path), {status: 401});
  }
});

test('APIG rejects ambiguous consumers, wrong methods, path aliases and readiness', () => {
  const check = createApigGuard(() => true);
  for (const name of [undefined, '', ' ', 'forged', [consumer], consumer + ', ' + consumer]) {
    const request = apigRequest();
    request.headers['x-mse-consumer'] = name;
    assert.deepEqual(check(request, 'GET', path), {status: 401});
  }
  for (const url of [path + '/', path + '%2f', path + '/../items', path.toUpperCase()]) {
    assert.deepEqual(check(apigRequest(url), 'GET', path), {status: 404});
  }
  for (const url of ['/public', '/internal/api/v1/teamclu-readiness', path + '/../items']) {
    assert.deepEqual(check(apigRequest(url), 'GET', url), {status: 404});
  }
  assert.deepEqual(check(apigRequest(), 'POST', path), {status: 404});
});
