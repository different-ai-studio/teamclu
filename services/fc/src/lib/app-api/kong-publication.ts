import { createHash } from 'node:crypto';
import { bindingIdentity, validateScopedRegistry } from './kong-registry.js';
import type { ScopedBinding } from './scoped-bindings.js';
import { compileScopedKongRoute, SCOPED_PREFIX, type ScopedRoute, compileKongRoute, type ApprovedRoute, type KongRouteSpec } from './kong-route-spec.js';
import { assertUuid } from './runtime-types.js';
export interface ScopedInventory {
  gatewayEnvironmentId:string; generation:string; signerVersion:2;
  routes:ScopedRoute[]; callers:{binding:ScopedBinding;password:string}[];
}
export interface ApprovedCaller {
  binding?: ScopedBinding;
  environmentId: string; teamId: string; appId: string; id: string;
  username: string; password: string; credentialRevision: number;
}
/** Secrets are for authenticated controller input only. This is not a public DTO. */
export interface ApprovedKongSnapshot {
  mode: 'stage-one-internal'; environmentId: string; generation: number; snapshotHash: string;
  scoped?: ScopedInventory;
  routes: ApprovedRoute[]; callers: ApprovedCaller[];
}
export interface KongPublicationAdmin {
  environmentId: string;
  verifyInventory?(specs:KongRouteSpec[],callers:ApprovedCaller[],opened:boolean):Promise<void>;
  listManaged(kind: 'routes'|'services'|'consumers'): Promise<string[]>;
  withdrawRoute(name: string): Promise<void>;
  putService(spec: KongRouteSpec['service']): Promise<void>;
  replaceServicePlugins(name: string, plugins: KongRouteSpec['plugins']): Promise<void>;
  putConsumer(caller: ApprovedCaller): Promise<void>;
  replaceCallerCredential(caller: ApprovedCaller): Promise<void>;
  replaceCallerGroups(appId: string, groups: string[]): Promise<void>;
  putRoute(spec: KongRouteSpec['route']): Promise<void>;
  checkScopedWithdrawal?(binding: import('./scoped-admin-withdrawal.js').ScopedWithdrawalBinding, current?:()=>Promise<void>):Promise<void>;
  narrowScopedGrants?(spec: KongRouteSpec): Promise<boolean>;
  readGrantSubset?(spec: KongRouteSpec): Promise<boolean>;
  readService(spec: KongRouteSpec): Promise<boolean>;
  readCaller(caller: ApprovedCaller): Promise<boolean>;
  readRoute(spec: KongRouteSpec['route']): Promise<boolean>;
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
  const routes = snapshot.routes.map(r=>({ environmentId:r.environmentId,teamId:r.teamId,targetAppId:r.targetAppId,gatewayHost:r.gatewayHost,upstreamOrigin:r.upstreamOrigin,method:r.method,path:r.path,callerAppIds:[...r.callerAppIds].sort(),keyId:r.keyId,privateKeyPath:r.privateKeyPath,fcOriginAuth:r.fcOriginAuth,attemptId:r.attemptId })).sort((a,b)=>compare(JSON.stringify(a),JSON.stringify(b)));
  const callers = snapshot.callers.map(c=>({environmentId:c.environmentId,teamId:c.teamId,appId:c.appId,id:c.id,username:c.username,credentialRevision:c.credentialRevision})).sort((a,b)=>compare(a.appId,b.appId));
  const scoped=snapshot.scoped;
  const byJson=(a:unknown,b:unknown)=>compare(JSON.stringify(a),JSON.stringify(b));
  const compiled=scoped===undefined ? undefined : {
    gatewayEnvironmentId:scoped.gatewayEnvironmentId,generation:scoped.generation,signerVersion:scoped.signerVersion,
    legacy:snapshot.routes.map(compileKongRoute).sort(byJson),
    specs:scoped.routes.map(r=>({routeId:r.routeId,bindingVersion:r.bindingVersion,
      target:bindingIdentity(r.target),spec:compileScopedKongRoute(r)})).sort(byJson),
    credentials:scoped.callers.map(c=>bindingIdentity(c.binding)).sort(byJson),
  };
  return createHash('sha256').update(JSON.stringify({mode:snapshot.mode,environmentId:snapshot.environmentId,
    generation:snapshot.generation,routes,callers,compiled})).digest('hex');
}
export function prepareKongSnapshot(snapshot: ApprovedKongSnapshot): { specs: KongRouteSpec[]; callers: ApprovedCaller[] } {
  assertUuid(snapshot.environmentId);
  if (snapshot.mode !== 'stage-one-internal' || !Number.isSafeInteger(snapshot.generation) || snapshot.generation < 1 || !Array.isArray(snapshot.routes) || !Array.isArray(snapshot.callers)) throw Error('invalid approved snapshot');
  const callers = new Map<string,ApprovedCaller>(), usernames=new Set<string>(), appTeams=new Map<string,string>();
  const bindTeam=(id:string,team:string)=>{if(appTeams.has(id)&&appTeams.get(id)!==team)throw Error('conflicting App team');appTeams.set(id,team);};
  for(const caller of snapshot.callers) {
    assertUuid(caller.appId);assertUuid(caller.teamId);assertUuid(caller.id);
    if(caller.binding!==undefined||caller.environmentId!==snapshot.environmentId || callers.has(caller.appId) || usernames.has(caller.username) || caller.username!==`app-${caller.id}` || caller.credentialRevision!==1 || typeof caller.password!=='string' || caller.password.length<20 || caller.password.length>256 || /[\x00-\x20\x7f]/.test(caller.password))throw Error('invalid approved caller');
    callers.set(caller.appId,caller);usernames.add(caller.username);bindTeam(caller.appId,caller.teamId);
  }
  const names = new Set<string>(), boundaries = new Set<string>(), bindings = new Map<string,string>();
  const specs=snapshot.routes.map(route=>{
    if(route.environmentId!==snapshot.environmentId)throw Error('route environment mismatch');
    const spec=compileKongRoute(route);
    const boundary=JSON.stringify([route.gatewayHost,route.method,route.path]);
    if(boundaries.has(boundary))throw Error('exact route boundary collision');boundaries.add(boundary);
    bindTeam(route.targetAppId,route.teamId);
    const binding=JSON.stringify([route.gatewayHost,route.upstreamOrigin,route.keyId,route.privateKeyPath,route.attemptId]);
    if(bindings.has(route.targetAppId)&&bindings.get(route.targetAppId)!==binding)throw Error('conflicting target binding');bindings.set(route.targetAppId,binding);
    if(names.has(spec.route.name))throw Error('duplicate approved route');names.add(spec.route.name);
    for(const id of route.callerAppIds) if(!callers.has(id)||callers.get(id)!.teamId!==route.teamId)throw Error('missing caller or cross-team grant');
    return spec;
  });
  if (snapshot.scoped!==undefined) {
    const {routes,generation,gatewayEnvironmentId,signerVersion,callers:credentials}=snapshot.scoped;
    if (generation!==String(snapshot.generation) || gatewayEnvironmentId!==snapshot.environmentId || signerVersion!==2 ||
        !Array.isArray(routes) || routes.length+specs.length>1000 || !Array.isArray(credentials) || credentials.length>100000)
      throw Error('incomplete scoped generation');
    const approved=validateScopedRegistry(gatewayEnvironmentId,snapshot.routes,routes);
    for(const route of routes) {
      const spec=compileScopedKongRoute(route);
      const boundary=JSON.stringify([route.gatewayHost,route.method,route.path]);
      if(names.has(spec.route.name)||boundaries.has(boundary)) throw Error('exact route boundary collision');
      names.add(spec.route.name);
      boundaries.add(boundary);
      bindTeam(route.target.appId,route.target.teamId);
      specs.push(spec);
    }
    for (const {binding,password} of credentials) {
      const {reservationId:id,appId,teamId,revision}=binding;
      const expected=approved.get(id);
      if (!expected || JSON.stringify(bindingIdentity(binding))!==JSON.stringify(bindingIdentity(expected)) ||
          callers.has(id) || usernames.has(id) || typeof password!=='string' || password.length<20 ||
          password.length>256 || /[\x00-\x20\x7f]/.test(password)) throw Error('invalid scoped credential');
      bindTeam(appId,teamId);
      callers.set(id,{environmentId:gatewayEnvironmentId,appId,teamId,id,username:id,
        binding,password,credentialRevision:revision});
      usernames.add(id);
      approved.delete(id);
    }
    if (approved.size) throw Error('missing scoped credential');
  }
  if(typeof snapshot.snapshotHash!=='string'||!/^[a-f0-9]{64}$/.test(snapshot.snapshotHash)||hashKongSnapshot(snapshot)!==snapshot.snapshotHash)throw Error('snapshot hash mismatch');
  return {specs:specs.sort((a,b)=>compare(a.route.name,b.route.name)),callers:[...callers.values()].sort((a,b)=>compare(consumerName(a),consumerName(b)))};
}
export function consumerName(c:ApprovedCaller) { return c.binding?.reservationId ?? c.appId; }
export function consumerGroup(c:ApprovedCaller) { return (c.binding?'env-':'app-')+consumerName(c); }

/** Withdraw routes without authorizing parent cascades. The adapter verifies each inert expression. */
export async function withdrawManagedKongRoutes(
  admin: KongPublicationAdmin,
  assertCurrent: () => Promise<void>, includeScoped=false,
): Promise<void> {
  const withdraw = admin.withdrawRoute?.bind(admin);
  if (!withdraw) throw Error('Kong route withdrawal support required');
  await assertCurrent();
  const names = (await admin.listManaged('routes')).sort();
  let failed = false;
  for (const name of names) {
    if (!includeScoped && name.startsWith(SCOPED_PREFIX)) continue;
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
  incremental?: boolean;
  beforeOpeningRoutes?(): Promise<void>;
  afterReadback?(): Promise<void>;
}
// A service is dedicated to one exact route. Consumers are shared across services.
export async function planKongChanges(
  admin: KongPublicationAdmin, specs: KongRouteSpec[], callers: ApprovedCaller[],
  current: () => Promise<void>, includeScoped=false,
) {
  const routes = new Set(await admin.listManaged('routes'));
  const services = new Set(await admin.listManaged('services'));
  const consumers = new Set(await admin.listManaged('consumers'));
  const keepCallers = new Set<string>(), keepServices = new Set<string>(), keepRoutes = new Set<string>();
  for (const caller of callers) {
    await current();
    const id=consumerName(caller);
    if (consumers.has(id) && await admin.readCaller(caller)) keepCallers.add(id);
  }
  for (const spec of specs) {
    await current();
    const name = spec.route.name;
    if (!services.has(name) || !await admin.readService(spec)) continue;
    keepServices.add(name);
    const groups = spec.plugins.find(p => p.name === 'acl')?.config.allow;
    if (Array.isArray(groups) && groups.every(group => keepCallers.has(group.slice(4))) &&
        routes.has(name) && await admin.readRoute(spec.route)) keepRoutes.add(name);
  }
  return { withdraw: [...routes].filter(name => (includeScoped || !name.startsWith(SCOPED_PREFIX)) && !keepRoutes.has(name)), keepCallers, keepServices, keepRoutes };
}
export async function publishApprovedKongSnapshot(snapshot: ApprovedKongSnapshot, createAdmin: (assertCurrent: () => Promise<void>) => KongPublicationAdmin, fence: PublicationFence, options?: KongPublicationOptions): Promise<{generation:number;routeNames:string[]}> {
  // Defensive clone before awaits: caller mutation cannot change validated inputs mid-publication.
  const stable=structuredClone(snapshot), {specs,callers}=prepareKongSnapshot(stable);
  if(!fence||typeof fence.withExclusivePublication!=='function')throw Error('external publication fence required');
  return fence.withExclusivePublication(stable.environmentId,stable.generation,async assertCurrent=>{
    const admin=createAdmin(assertCurrent);
    if(admin.environmentId!==stable.environmentId)throw Error('Admin environment mismatch');
    const step=async<T>(run:()=>Promise<T>)=>{await assertCurrent();return run();};
    await assertCurrent();
    const mixed=stable.scoped!==undefined;
    const changes = options?.incremental || mixed ? await planKongChanges(admin,specs,callers,assertCurrent,mixed) : null;
    if (changes) {
      for (const name of changes.withdraw) await step(() => admin.withdrawRoute(name));
    } else await withdrawManagedKongRoutes(admin, assertCurrent);
    for(const spec of specs){if(changes?.keepServices.has(spec.service.name))continue;await step(()=>admin.putService(spec.service));await step(()=>admin.replaceServicePlugins(spec.service.name,spec.plugins));}
    for(const caller of callers){
      const name=consumerName(caller);
      if(changes?.keepCallers.has(name))continue;
      await step(()=>admin.putConsumer(caller));
      await step(()=>admin.replaceCallerCredential(caller));
      await step(()=>admin.replaceCallerGroups(name,[consumerGroup(caller)]));
    }
    const verifySecurity=async()=>{
      for(const spec of specs)if(!await step(()=>admin.readService(spec)))throw Error('Kong service readback failed');
      for(const caller of callers)if(!await step(()=>admin.readCaller(caller)))throw Error('Kong caller readback failed');
    };
    await verifySecurity();
    if(mixed) await step(()=>verifyInventory(admin,specs,callers,false));
    await options?.beforeOpeningRoutes?.();
    const opened:string[]=[];
    try {
      for(const spec of specs){if(!changes?.keepRoutes.has(spec.route.name)){opened.push(spec.route.name);await step(()=>admin.putRoute(spec.route));}if(!await step(()=>admin.readRoute(spec.route)))throw Error('Kong route readback failed');}
      await verifySecurity();
      if(mixed) await step(()=>verifyInventory(admin,specs,callers,true));
      if(options?.afterReadback) await step(options.afterReadback);
      await assertCurrent();
      return {generation:stable.generation,routeNames:specs.map(s=>s.route.name)};
    } catch(error) {
      // Only withdraw this publication's routes while its external fence is still current.
      for (const name of opened) {
        try {
          await step(() => admin.withdrawRoute(name));
        } catch {
          // A definitive rejection only affects this route. Unknown outcomes
          // retain the durable mutation marker and invalidate current().
          await assertCurrent();
        }
      }
      throw error;
    }
  });
}


async function verifyInventory(admin: KongPublicationAdmin,specs:KongRouteSpec[],callers:ApprovedCaller[],opened:boolean) {
  if (!admin.verifyInventory) throw Error('complete gateway readback required');
  await admin.verifyInventory(specs,callers,opened);
}

/** Return a digest only after a fresh full readback under the same generation. */
export async function verifyKongSnapshot(snapshot:ApprovedKongSnapshot, admin:KongPublicationAdmin,
  current:()=>Promise<void>):Promise<string> {
  const stable=structuredClone(snapshot), {specs,callers}=prepareKongSnapshot(stable);
  if (admin.environmentId!==stable.environmentId) throw Error('Admin environment mismatch');
  await current();
  await verifyInventory(admin,specs,callers,true);
  for (const caller of callers) {
    await current();
    if (!await admin.readCaller(caller)) throw Error('Kong caller readback failed');
  }
  for (const spec of specs) {
    await current();
    if (!await admin.readService(spec) || !await admin.readRoute(spec.route)) throw Error('Kong route readback failed');
  }
  await current();
  return hashKongSnapshot(stable);
}

/** Admission can be blocked while a complete, authoritative revocation set is available. */
export async function pruneScopedRoutes(admin:KongPublicationAdmin,current:()=>Promise<void>,routes:ScopedRoute[]) {
  const stable=structuredClone(routes);
  validateScopedRegistry(admin.environmentId,[],stable);
  return pruneRoutes(admin,current,stable.map(compileScopedKongRoute),true);
}

export async function pruneLegacyRoutes(admin:KongPublicationAdmin,current:()=>Promise<void>,legacy:ApprovedKongSnapshot) {
  if (legacy.environmentId!==admin.environmentId || legacy.scoped!==undefined) throw Error('legacy inventory required');
  const {specs}=prepareKongSnapshot(structuredClone(legacy));
  return pruneRoutes(admin,current,specs,false);
}

async function pruneRoutes(admin:KongPublicationAdmin,current:()=>Promise<void>,specs:KongRouteSpec[],scoped:boolean) {
  const desired=new Map(specs.map(spec=>[spec.route.name,spec]));
  await current();
  const names=(await admin.listManaged('routes')).filter(name=>name.startsWith(SCOPED_PREFIX)===scoped);
  // Retire missing routes before probing any services, so an unavailable provider
  // cannot block unrelated revocations. Never add a grant, credential or route.
  names.sort((a,b)=>Number(desired.has(a))-Number(desired.has(b)));
  let failed=false;
  for (const name of names) {
    await current();
    try {
      const spec=desired.get(name);
      if (spec && await admin.readRoute(spec.route) &&
          await ((scoped ? admin.narrowScopedGrants?.(spec) : undefined) ?? admin.readGrantSubset?.(spec) ?? admin.readService(spec))) continue;
      await current();
      await admin.withdrawRoute(name);
    } catch {
      await current();
      failed=true;
    }
  }
  if (failed) throw Error('Kong route withdrawal incomplete');
}
