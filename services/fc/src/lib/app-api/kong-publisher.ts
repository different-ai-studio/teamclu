import { createHash } from 'node:crypto';
import { compileKongRoute, type ApprovedRoute, type KongRouteSpec } from './kong-route-spec.js';
import { assertUuid } from './runtime-types.js';
export interface ApprovedCaller {
  environmentId: string; teamId: string; appId: string; id: string;
  username: string; password: string; credentialRevision: number;
}
/** Secrets are for authenticated publisher input only. This is not a public DTO. */
export interface ApprovedKongSnapshot {
  mode: 'stage-one-internal'; environmentId: string; generation: number; snapshotHash: string;
  routes: ApprovedRoute[]; callers: ApprovedCaller[];
}
export interface KongPublicationAdmin {
  environmentId: string;
  listManaged(kind: 'routes'|'services'|'consumers'): Promise<string[]>;
  deleteRoute(name: string): Promise<void>;
  withdrawRoute?(name: string): Promise<void>;
  putService(spec: KongRouteSpec['service']): Promise<void>;
  replaceServicePlugins(name: string, plugins: KongRouteSpec['plugins']): Promise<void>;
  putConsumer(caller: ApprovedCaller): Promise<void>;
  replaceCallerCredential(caller: ApprovedCaller): Promise<void>;
  replaceCallerGroups(appId: string, groups: string[]): Promise<void>;
  putRoute(spec: KongRouteSpec['route']): Promise<void>;
  readService(spec: KongRouteSpec): Promise<boolean>;
  readCaller(caller: ApprovedCaller): Promise<boolean>;
  readRoute(spec: KongRouteSpec['route']): Promise<boolean>;
  deleteService(name: string): Promise<void>;
  deleteConsumer(name: string): Promise<void>;
}
/** Mandatory cross-process exclusion held until callback settles. SQL lease_valid alone is insufficient.
 * Implementation must bind deployment and generation, prevent concurrent Admin writers, and reject
 * superseded generations at every assertCurrent. No no-op implementation is provided here. */
export interface PublicationFence {
  withExclusivePublication<T>(environmentId: string, generation: number, run: (assertCurrent: () => Promise<void>) => Promise<T>): Promise<T>;
}
type SnapshotInput = Omit<ApprovedKongSnapshot,'snapshotHash'>;
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
/** Canonical non-secret desired metadata, including persisted credential identity/revision. */
export function hashKongSnapshot(snapshot: SnapshotInput): string {
  const routes = snapshot.routes.map(r=>({ environmentId:r.environmentId,teamId:r.teamId,targetAppId:r.targetAppId,gatewayHost:r.gatewayHost,upstreamOrigin:r.upstreamOrigin,method:r.method,path:r.path,callerAppIds:[...r.callerAppIds].sort(),keyId:r.keyId,privateKeyPath:r.privateKeyPath,fcOriginAuth:r.fcOriginAuth })).sort((a,b)=>compare(JSON.stringify(a),JSON.stringify(b)));
  const callers = snapshot.callers.map(c=>({environmentId:c.environmentId,teamId:c.teamId,appId:c.appId,id:c.id,username:c.username,credentialRevision:c.credentialRevision})).sort((a,b)=>compare(a.appId,b.appId));
  return createHash('sha256').update(JSON.stringify({mode:snapshot.mode,environmentId:snapshot.environmentId,generation:snapshot.generation,routes,callers})).digest('hex');
}
export function prepareKongSnapshot(snapshot: ApprovedKongSnapshot): { specs: KongRouteSpec[]; callers: ApprovedCaller[] } {
  assertUuid(snapshot.environmentId);
  if (snapshot.mode !== 'stage-one-internal' || !Number.isSafeInteger(snapshot.generation) || snapshot.generation < 1 || !Array.isArray(snapshot.routes) || !Array.isArray(snapshot.callers)) throw Error('invalid approved snapshot');
  const callers = new Map<string,ApprovedCaller>(), usernames=new Set<string>(), appTeams=new Map<string,string>();
  const bindTeam=(id:string,team:string)=>{if(appTeams.has(id)&&appTeams.get(id)!==team)throw Error('conflicting App team');appTeams.set(id,team);};
  for(const caller of snapshot.callers) {
    assertUuid(caller.appId);assertUuid(caller.teamId);assertUuid(caller.id);
    if(caller.environmentId!==snapshot.environmentId || callers.has(caller.appId) || usernames.has(caller.username) || caller.username!==`app-${caller.id}` || caller.credentialRevision!==1 || typeof caller.password!=='string' || caller.password.length<20 || caller.password.length>256 || /[\x00-\x20\x7f]/.test(caller.password))throw Error('invalid approved caller');
    callers.set(caller.appId,caller);usernames.add(caller.username);bindTeam(caller.appId,caller.teamId);
  }
  const names = new Set<string>(), boundaries = new Set<string>(), bindings = new Map<string,string>();
  const specs=snapshot.routes.map(route=>{
    if(route.environmentId!==snapshot.environmentId)throw Error('route environment mismatch');
    const spec=compileKongRoute(route);
    const boundary=JSON.stringify([route.gatewayHost,route.method,route.path]);
    if(boundaries.has(boundary))throw Error('exact route boundary collision');boundaries.add(boundary);
    bindTeam(route.targetAppId,route.teamId);
    const binding=JSON.stringify([route.gatewayHost,route.upstreamOrigin,route.keyId,route.privateKeyPath]);
    if(bindings.has(route.targetAppId)&&bindings.get(route.targetAppId)!==binding)throw Error('conflicting target binding');bindings.set(route.targetAppId,binding);
    if(names.has(spec.route.name))throw Error('duplicate approved route');names.add(spec.route.name);
    for(const id of route.callerAppIds) if(!callers.has(id)||callers.get(id)!.teamId!==route.teamId)throw Error('missing caller or cross-team grant');
    return spec;
  });
  if(typeof snapshot.snapshotHash!=='string'||!/^[a-f0-9]{64}$/.test(snapshot.snapshotHash)||hashKongSnapshot(snapshot)!==snapshot.snapshotHash)throw Error('snapshot hash mismatch');
  return {specs:specs.sort((a,b)=>compare(a.route.name,b.route.name)),callers:[...callers.values()].sort((a,b)=>compare(a.appId,b.appId))};
}
/** Withdraw routes without authorizing parent cascades. The adapter verifies each inert expression. */
export async function withdrawManagedKongRoutes(
  admin: KongPublicationAdmin,
  assertCurrent: () => Promise<void>,
): Promise<void> {
  const withdraw = admin.withdrawRoute?.bind(admin);
  if (!withdraw) throw Error('Kong route withdrawal support required');
  await assertCurrent();
  const names = (await admin.listManaged('routes')).sort();
  let failed = false;
  for (const name of names) {
    await assertCurrent();
    try {
      await withdraw(name);
    } catch {
      // A stale lease or uncertain write must escape immediately. Continue
      // withdrawing unrelated routes only if the physical and SQL fences hold.
      await assertCurrent();
      failed = true;
    }
  }
  if (failed) throw Error('Kong managed route withdrawal incomplete');
}
export interface KongPublicationOptions {
  /** Withdraw using verified in-place route updates and retain inactive owned entities. */
  retainInactiveEntities?: true;
  beforeOpeningRoutes?(): Promise<void>;
}
/** Library only. Selected withdrawal-first ordering from 6d0c369e2; no job ACK or worker is implied. */
export async function publishApprovedKongSnapshot(snapshot: ApprovedKongSnapshot, createAdmin: (assertCurrent: () => Promise<void>) => KongPublicationAdmin, fence: PublicationFence, options?: KongPublicationOptions): Promise<{generation:number;routeNames:string[]}> {
  // Defensive clone before awaits: caller mutation cannot change validated inputs mid-publication.
  const stable=structuredClone(snapshot), {specs,callers}=prepareKongSnapshot(stable);
  if(!fence||typeof fence.withExclusivePublication!=='function')throw Error('external publication fence required');
  return fence.withExclusivePublication(stable.environmentId,stable.generation,async assertCurrent=>{
    const admin=createAdmin(assertCurrent);
    if(admin.environmentId!==stable.environmentId)throw Error('Admin environment mismatch');
    const step=async<T>(run:()=>Promise<T>)=>{await assertCurrent();return run();};
    if (options?.retainInactiveEntities) {
      await withdrawManagedKongRoutes(admin, assertCurrent);
    } else {
      for(const name of (await step(()=>admin.listManaged('routes'))).sort())await step(()=>admin.deleteRoute(name));
      const services=new Set(specs.map(s=>s.service.name));
      for(const name of (await step(()=>admin.listManaged('services'))).sort())if(!services.has(name))await step(()=>admin.deleteService(name));
      const consumers=new Set(callers.map(c=>c.appId));
      for(const name of (await step(()=>admin.listManaged('consumers'))).sort())if(!consumers.has(name))await step(()=>admin.deleteConsumer(name));
    }
    for(const spec of specs){await step(()=>admin.putService(spec.service));await step(()=>admin.replaceServicePlugins(spec.service.name,spec.plugins));}
    for(const caller of callers){await step(()=>admin.putConsumer(caller));await step(()=>admin.replaceCallerCredential(caller));await step(()=>admin.replaceCallerGroups(caller.appId,[`app-${caller.appId}`]));}
    const verifySecurity=async()=>{
      for(const spec of specs)if(!await step(()=>admin.readService(spec)))throw Error('Kong service readback failed');
      for(const caller of callers)if(!await step(()=>admin.readCaller(caller)))throw Error('Kong caller readback failed');
    };
    await verifySecurity();
    await options?.beforeOpeningRoutes?.();
    const opened:string[]=[];
    try {
      for(const spec of specs){opened.push(spec.route.name);await step(()=>admin.putRoute(spec.route));if(!await step(()=>admin.readRoute(spec.route)))throw Error('Kong route readback failed');}
      await verifySecurity();await assertCurrent();
      return {generation:stable.generation,routeNames:specs.map(s=>s.route.name)};
    } catch(error) {
      // Only remove this publication's routes while its external fence is still current.
      for (const name of opened) {
        try {
          await step(() => options?.retainInactiveEntities ? admin.withdrawRoute!(name) : admin.deleteRoute(name));
        } catch { break; }
      }
      throw error;
    }
  });
}
