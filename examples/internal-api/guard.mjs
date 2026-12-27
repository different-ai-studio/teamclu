import {createPublicKey, createHash, verify} from 'node:crypto';
const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const decode=s=>JSON.parse(Buffer.from(s,'base64url').toString('utf8'));

// Call before routing, using the original Node IncomingMessage and trusted route constants.
export function createGuard(env=process.env){
  const appId=env.TEAMCLU_INTERNAL_API_APP_ID, revision=env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION;
  const issuer='teamclu-app-internal-kong';
  const {keys}=JSON.parse(env.TEAMCLU_INTERNAL_API_JWKS);
  const jwk=keys[0];
  if(!uuid.test(appId)||!revision||env.TEAMCLU_INTERNAL_API_ISSUER!==issuer||
     keys.length!==1||jwk.alg!=='RS256'||jwk.kty!=='RSA'||jwk.use!=='sig'||jwk.kid!==appId+'-v1'||jwk.d)
    throw Error('Invalid internal configuration');
  const key=createPublicKey({key:jwk,format:'jwk'});
  if(key.asymmetricKeyDetails.modulusLength<2048)throw Error('Invalid public key');
  const thumbprint=createHash('sha256').update(JSON.stringify({e:jwk.e,kty:'RSA',n:jwk.n})).digest('base64url');
  return function guard(req,method,path){
    const probe=req.method==='GET' && req.url==='/internal/api/v1/teamclu-readiness';
    if(!probe && (req.url!==path || req.method!==method))return {status:404};
    try {
      const token=req.headers['x-teamclu-origin-token'];
      if(typeof token!=='string'||token.length>8192||!/^[-_\w]+\.[-_\w]+\.[-_\w]+$/.test(token))throw Error();
      const [h,p,s]=token.split('.');
      const header=decode(h);
      if(header.alg!=='RS256'||header.kid!==jwk.kid||header.crit||header.b64!==undefined||
        !verify('RSA-SHA256',Buffer.from(h+'.'+p),key,Buffer.from(s,'base64url')))throw Error();
      const {iss,aud,iat,exp,consumername,jti,nbf}=decode(p);
      const now=Math.floor(Date.now()/1000);
      if(iss!==issuer||aud!==appId||typeof jti!=='string'||!jti||typeof consumername!=='string'||!uuid.test(consumername)||
        !Number.isSafeInteger(iat)||!Number.isSafeInteger(exp)||iat>now||exp<=now||exp-iat>60||
        (nbf!==undefined&&(!Number.isSafeInteger(nbf)||nbf>now)))throw Error();
      return probe?{status:404}:{callerAppId:consumername,targetAppId:appId};
    } catch {
      const nonce=req.headers['x-teamclu-readiness-nonce'];
      if(probe && typeof nonce==='string' && uuid.test(nonce))return {status:401,body:{appId,revision,nonce,thumbprint}};
      return {status:401};
    }
  };
}
