import {request} from 'node:http';

export class CallerConfigurationError extends Error {}

const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const isTarget = host => typeof host === 'string' && host.length <= 253 &&
  /^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host);

function credentials(host, env) {
  const scoped = env.TEAMCLU_INTERNAL_API_ATTEMPT_ID !== undefined || env.TEAMCLU_INTERNAL_API_VERSION !== undefined ||
    env.TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID !== undefined || env.TEAMCLU_INTERNAL_API_GATEWAYS !== undefined;
  if (!scoped) {
    if (!/^(a-[0-9a-hjkmnp-tv-z]{12}\.)?qa-app-api\.dev\.teamclu\.cn$/.test(host))
      throw new CallerConfigurationError('Invalid internal request');
    const username = env.TEAMCLU_INTERNAL_API_USERNAME, password = env.TEAMCLU_INTERNAL_API_PASSWORD;
    if (!username || !password) throw new CallerConfigurationError('Caller not deployed');
    return {username, password};
  }
  try {
    if (env.TEAMCLU_INTERNAL_API_VERSION !== '2' || !isUuid(env.TEAMCLU_INTERNAL_API_APP_ID) ||
        !isUuid(env.TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID) || !isUuid(env.TEAMCLU_INTERNAL_API_ATTEMPT_ID) ||
        env.TEAMCLU_INTERNAL_API_ISSUER !== 'teamclu-app-internal-kong' ||
        !env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION.trim() || !isTarget(host)) throw Error();
    const gateways = JSON.parse(env.TEAMCLU_INTERNAL_API_GATEWAYS);
    const targets = new Map(), usernames = new Set();
    for (const [gatewayId, {caller, provider}] of Object.entries(gateways)) {
      if (!isUuid(gatewayId)) throw Error();
      if (caller === undefined && provider) continue;
      const {username, password} = caller;
      if (!isUuid(username) || usernames.has(username) || typeof password !== 'string' ||
          !password.trim() || !Array.isArray(caller.targets)) throw Error();
      usernames.add(username);
      for (const target of caller.targets) {
        if (!isTarget(target) || targets.has(target)) throw Error();
        targets.set(target, {username, password});
      }
    }
    if (!targets.has(host)) throw Error();
    return targets.get(host);
  } catch {
    throw new CallerConfigurationError('Invalid internal request');
  }
}

// Hangzhou dev only. Use deployment constants for host, method and path, never request fields.
export async function callProvider(host, method, path, env = process.env) {
  if (typeof host !== 'string' || typeof path !== 'string' || !['GET','HEAD'].includes(method) ||
      !/^\/internal\/api\/v1\/[a-zA-Z0-9_~-]+(?:\/[a-zA-Z0-9_~-]+)*$/.test(path))
    throw new CallerConfigurationError('Invalid internal request');
  const {username, password} = credentials(host, env);
  return new Promise((resolve,reject)=>{
    const req=request({
      hostname:'alb-xhso7vqg0h2z2oari0.cn-hangzhou.alb.aliyuncsslb.com',port:18080,
      agent:false,headers:{host},method,path,auth:username+':'+password,signal:AbortSignal.timeout(5000)
    },res=>{
      res.on('error',()=>reject(Error('Internal response unavailable')));
      res.on('end',()=>{
        const id=res.headers['x-kong-request-id'];
        const valid=typeof id==='string' && /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(id);
        resolve({status:res.statusCode,requestId:valid?id:undefined});
      });
      res.resume();
    });
    req.on('upgrade',(_response,socket)=>{
      socket.destroy();
      reject(Error('Unexpected protocol upgrade'));
    });
    req.on('error',()=>reject(Error('Internal request unavailable')));
    req.end();
  });
}
