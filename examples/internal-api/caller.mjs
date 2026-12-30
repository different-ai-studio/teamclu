import {createHash} from 'node:crypto';
import {request, validateHeaderValue} from 'node:http';
import {request as secureRequest} from 'node:https';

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
      if ((caller === undefined && provider) || caller?.mode === 'apig') continue;
      if (caller.mode !== undefined) throw Error();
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

function checkLegacyOperation(method, path) {
  if (typeof path !== 'string' || !['GET','HEAD'].includes(method) ||
      !/^\/internal\/api\/v1\/[a-zA-Z0-9_~-]+(?:\/[a-zA-Z0-9_~-]+)*$/.test(path))
    throw new CallerConfigurationError('Invalid internal request');
}

// Only use reviewed deployment constants for the operation. Never forward a request's headers wholesale.
export async function callApigProvider({
  callerAppEnvironmentId, targetAppEnvironmentId, protocol, method, path, authorization,
}, env = process.env) {
  // Match the registry's literal paths, retaining this caller's GET/HEAD restriction.
  if (typeof path !== 'string' || !['GET', 'HEAD'].includes(method) ||
      path.length > 512 || path === '/internal/api/health' ||
      !/^\/internal\/api\/[A-Za-z0-9_~.-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(path) ||
      path.split('/').some(segment => segment === '.' || segment === '..') ||
      path === '/internal/api/v1/teamclu-readiness')
    throw new CallerConfigurationError('Invalid internal request');
  let hostname;
  const headers = {};
  try {
    if (!['http', 'https'].includes(protocol) || env.TEAMCLU_INTERNAL_API_VERSION !== '2' ||
        !isUuid(env.TEAMCLU_INTERNAL_API_APP_ID) || !isUuid(env.TEAMCLU_INTERNAL_API_ATTEMPT_ID) ||
        !env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION.trim() || !isUuid(callerAppEnvironmentId) ||
        callerAppEnvironmentId !== env.TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID ||
        !isUuid(targetAppEnvironmentId)) throw Error();
    const gateways = JSON.parse(env.TEAMCLU_INTERNAL_API_GATEWAYS);
    for (const [id, {caller}] of Object.entries(gateways)) {
      if (!isUuid(id)) throw Error();
      if (caller?.mode !== 'apig') continue;
      const {apiKey, version, fingerprint, targets} = caller;
      if (!Number.isSafeInteger(version) || version < 1 || typeof apiKey !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(apiKey) || Buffer.from(apiKey, 'base64url').toString('base64url') !== apiKey ||
          createHash('sha256').update(apiKey).digest('hex') !== fingerprint ||
          !Array.isArray(targets)) throw Error();
      for (const target of targets) {
        if (typeof target !== 'string' || target.length > 253) throw Error();
        const [environment, ...suffix] = target.split('.');
        if (!isUuid(environment) || !suffix.length ||
            !suffix.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw Error();
        if (environment !== targetAppEnvironmentId) continue;
        const hosts = caller.hostHeaders;
        if (hostname || target.endsWith('.fcapp.run') || !hosts || !Object.hasOwn(hosts, target) ||
            typeof hosts[target] !== 'string' ||
            !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?-vpc\.fcapp\.run$/.test(hosts[target])) throw Error();
        headers.host = hosts[target];
        hostname = target;
        headers['X-Api-Key'] = apiKey;
      }
    }
    if (!hostname) throw Error();
    if (authorization !== undefined) {
      if (typeof authorization !== 'string' || !authorization.trim()) throw Error();
      validateHeaderValue('Authorization', authorization);
      headers.Authorization = authorization;
    }
  } catch {
    throw new CallerConfigurationError('Invalid internal request');
  }
  const options = {hostname, headers, method, path};
  if (protocol === 'https') return send(secureRequest, {...options, servername: hostname, rejectUnauthorized: true}, false);
  return send(request, options, false);
}

// Explicit legacy Kong path only.
export async function callProvider(host, method, path, env = process.env) {
  checkLegacyOperation(method, path);
  if (typeof host !== 'string') throw new CallerConfigurationError('Invalid internal request');
  const {username, password} = credentials(host, env);
  return send(request, {
    hostname:'alb-xhso7vqg0h2z2oari0.cn-hangzhou.alb.aliyuncsslb.com',port:18080,
    headers:{host},method,path,auth:username+':'+password,
  }, true);
}

function send(transport, options, readKongId) {
  return new Promise((resolve,reject)=>{
    const req=transport({
      ...options, agent:false, signal:AbortSignal.timeout(5000)
    },res=>{
      res.on('error',()=>reject(Error('Internal response unavailable')));
      res.on('end',()=>{
        const id=readKongId && res.headers['x-kong-request-id'];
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
  }).catch(() => { throw Error('Internal request unavailable'); });
}
