import { createHash } from 'node:crypto';
import { bindingIdentity, validateScopedRegistry } from './kong-registry.js';
import type { ScopedBinding } from './scoped-bindings.js';
import { compileScopedKongRoute, type ScopedRoute, compileKongRoute, type ApprovedRoute, type KongRouteSpec } from './kong-route-spec.js';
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
  checkScopedWithdrawal?(binding: import('./scoped-admin-withdrawal.js').ScopedWithdrawalBinding):Promise<void>;
  readService(spec: KongRouteSpec): Promise<boolean>;
  readCaller(caller: ApprovedCaller): Promise<boolean>;
  readRoute(spec: KongRouteSpec['route']): Promise<boolean>;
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
