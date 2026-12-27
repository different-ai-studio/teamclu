import { APP_CODE_RE } from '../apps-public-host.js';
import { registryGatewayHost, type StageOneManagementConfig } from './stage-one.js';
import { assertUuid, appJwtSigningKey, type ServiceRpc } from './runtime-types.js';

export interface RegistryTarget {
  teamId:string; targetAppId:string; appCode:string; fcEndpoint:string; functionName:string;
  appRevision:string; keyId:string; attemptId:string; thumbprint:string; callerAppIds:string[];
  gatewayHost:string;
}
export async function loadRegistry(config:StageOneManagementConfig,generation:number|null,rpc:ServiceRpc) {
  const rows = await rpc('app_api_registry',{p_environment_id:config.environmentId,p_generation:generation});
  if (!Array.isArray(rows) || rows.length>4) throw Error('Invalid registry');
  const inventory = new Map<string,RegistryTarget>();
  const hosts = new Set<string>();
  for (const row of rows) {
    const {teamId,targetAppId,appCode,fcEndpoint,functionName,appRevision,keyId,attemptId,thumbprint,callerAppIds} = row;
    assertUuid(teamId); assertUuid(targetAppId); assertUuid(attemptId);
    if (!config.teamAllowlist?.has(teamId) || !config.appAllowlist?.has(targetAppId) ||
        inventory.has(targetAppId) || typeof appCode!=='string' || !APP_CODE_RE.test(appCode) ||
        typeof fcEndpoint!=='string' || !/^https:\/\/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.cn-hangzhou-vpc\.fcapp\.run$/.test(fcEndpoint) ||
        typeof functionName!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(functionName) ||
        typeof appRevision!=='string' || !appRevision || keyId!==appJwtSigningKey(targetAppId).keyId ||
        typeof thumbprint!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(thumbprint) ||
        !Array.isArray(callerAppIds) || !callerAppIds.length || new Set(callerAppIds).size!==callerAppIds.length ||
        callerAppIds.some(id=>!config.appAllowlist?.has(id))) throw Error('Invalid registry binding');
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
export async function refreshTargets<T>(targets:T[],refresh:(target:T)=>Promise<void>) {
  if(targets.length>4) throw Error('Kong refresh target limit');
  const results=await Promise.allSettled(targets.map(async target=>refresh(target)));
  if(results.some(result=>result.status==='rejected'))throw Error('Kong target refresh failed');
}

// The generation read and registry read are separate transactions. Refuse even
// partial publication if an attempt or eligible grant changed between them.
export function assertRegistrySource(source:unknown, registry:ReadonlyMap<string,RegistryTarget>) {
  const routes=(source as {routes:Record<string,unknown>[]})?.routes;
  if (!Array.isArray(routes)) throw Error('Invalid registry source');
  for(const row of routes){
    const target=registry.get(String(row.targetAppId));
    if(!target || !(['targetAppId','teamId','appCode','attemptId','appRevision','functionName',
      'fcEndpoint','keyId','thumbprint'] as const).every(field=>target[field]===row[field])) {
      throw Error('Stale registry source');
    }
  }
  return routes;
}
