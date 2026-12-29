import { assertLegacyRoute, type ScopedRoute, type ApprovedRoute } from './kong-route-spec.js';
import { APP_CODE_RE } from '../apps-public-host.js';
import { registryGatewayHost, type StageOneManagementConfig } from './stage-one.js';
import { assertUuid, appJwtSigningKey, type ServiceRpc } from './runtime-types.js';
import type { ScopedBinding } from './scoped-bindings.js';

// Match the transactional admission check in app_api_default_put_route.
// Two 12s waves of four fit the 60s origin TTL and the dev shared dictionary.
const maxProviders = 8;
export interface RegistryTarget {
  teamId:string; targetAppId:string; appCode:string; fcEndpoint:string; functionName:string;
  appRevision:string; keyId:string; attemptId:string; thumbprint:string; callerAppIds:string[];
  gatewayHost:string;
}
export async function loadRegistry(config:StageOneManagementConfig,generation:number|null,rpc:ServiceRpc) {
  const rows = await rpc('app_api_registry',{p_environment_id:config.environmentId,p_generation:generation});
  if (!Array.isArray(rows)) throw Error('Invalid registry');
  if (rows.length > maxProviders) {
    console.error('[fc] Kong origin refresh budget exceeded');
    // Reject new publications before touching Kong. Never skip the existing
    // cohort on a background read, where each refresh has its own ACK check.
    if (generation !== null) throw Error('Kong refresh budget exceeded');
  }
  const teams = new Map<string, string>();
  const inventory = new Map<string,RegistryTarget>();
  const hosts = new Set<string>();
  for (const row of rows) {
    assertLegacyRoute(row);
    const {teamId,targetAppId,appCode,fcEndpoint,functionName,appRevision,keyId,attemptId,thumbprint,callerAppIds} = row;
    assertUuid(teamId); assertUuid(targetAppId); assertUuid(attemptId);
    if ((row.environmentId !== undefined && row.environmentId !== config.environmentId) ||
        (!config.defaultAccess && (!config.teamAllowlist?.has(teamId) || !config.appAllowlist?.has(targetAppId))) ||
        inventory.has(targetAppId) || typeof appCode!=='string' || !APP_CODE_RE.test(appCode) ||
        typeof fcEndpoint!=='string' || !/^https:\/\/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.cn-hangzhou-vpc\.fcapp\.run$/.test(fcEndpoint) ||
        typeof functionName!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(functionName) ||
        typeof appRevision!=='string' || !appRevision || keyId!==appJwtSigningKey(targetAppId).keyId ||
        typeof thumbprint!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(thumbprint) ||
        !Array.isArray(callerAppIds) || !callerAppIds.length || new Set(callerAppIds).size!==callerAppIds.length ||
        (!config.defaultAccess && callerAppIds.some(id=>!config.appAllowlist?.has(id)))) throw Error('Invalid registry binding');
    for (const id of [targetAppId, ...callerAppIds]) {
      assertUuid(id);
      if (teams.has(id) && teams.get(id) !== teamId) throw Error('Conflicting registry ownership');
      teams.set(id, teamId);
    }
    const gatewayHost=registryGatewayHost(targetAppId,appCode);
    for(const host of [gatewayHost,fcEndpoint]){
      if(hosts.has(host))throw Error('Duplicate registry host');
      hosts.add(host);
    }
    inventory.set(targetAppId,{teamId,targetAppId,appCode,fcEndpoint,functionName,appRevision,keyId,attemptId,
      thumbprint,callerAppIds,gatewayHost});
  }
  return inventory;
}
export async function refreshTargets<T>(targets: T[], refresh: (target: T) => Promise<void>) {
  let index = 0;
  let failed = false;
  async function worker() {
    while (index < targets.length) {
      try { await refresh(targets[index++]); }
      catch { failed = true; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
  if (failed) throw Error('Kong target refresh failed');
}

// The generation read and registry read are separate transactions. Refuse even
// partial publication if an attempt or eligible grant changed between them.
export function assertRegistrySource(source:unknown, registry:ReadonlyMap<string,RegistryTarget>) {
  const routes=(source as {routes:Record<string,unknown>[]})?.routes;
  if (!Array.isArray(routes)) throw Error('Invalid registry source');
  for(const row of routes){
    assertLegacyRoute(row);
    const target=registry.get(String(row.targetAppId));
    if(!target || !(['targetAppId','teamId','appCode','attemptId','appRevision','functionName',
      'fcEndpoint','keyId','thumbprint'] as const).every(field=>target[field]===row[field])) {
      throw Error('Stale registry source');
    }
  }
  return routes;
}

export function bindingIdentity(b: ScopedBinding) {
  return [b.gatewayEnvironmentId,b.teamId,b.appId,b.appEnvironmentId,b.role,b.reservationId,
    b.revision,b.secretId,b.keyId,b.thumbprint];
}

/** No role, placement, or secret may be rebound within one full gateway inventory. */
export function validateScopedRegistry(gateway:string, legacy: ApprovedRoute[], routes:ScopedRoute[]) {
  const values = new Map<string,string>();
  function pin(field:string,id:string,value:string) {
    const key=field+'/'+id;
    if (values.has(key) && values.get(key)!==value) throw Error('conflicting registry '+field);
    values.set(key,value);
  }
  for(const r of legacy) {
    pin('host',r.gatewayHost,r.targetAppId);
    pin('origin',r.upstreamOrigin,r.targetAppId);
  }
  const routeIds=new Set<string>(), approved=new Map<string,ScopedBinding>();
  for (const route of routes) {
    const {target,callers,routeId,gatewayHost,upstreamOrigin,attemptId}=route;
    if (gateway!==target.gatewayEnvironmentId || routeIds.has(routeId)) throw Error('invalid scoped registry');
    routeIds.add(routeId);
    const owner='env/'+target.appEnvironmentId;
    pin('host',gatewayHost,owner);
    pin('origin',upstreamOrigin,owner);
    pin('key',route.keyId,owner);
    pin('attempt',attemptId,owner);
    pin('deployment',owner,JSON.stringify([gatewayHost,upstreamOrigin,attemptId]));
    for (const b of [target,...callers]) {
      const identity=JSON.stringify(bindingIdentity(b));
      pin('environment',b.appEnvironmentId,b.appId);
      pin('registration',b.reservationId,identity);
      pin(b.role,b.appEnvironmentId,identity);
      if (b.role==='caller') {
        pin('secret',b.secretId!,identity);
        approved.set(b.reservationId,b);
      }
    }
  }
  return approved;
}
