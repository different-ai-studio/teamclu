import { isDeepStrictEqual } from 'node:util';
import { isBindingRevision } from '../app-environments/access.js';
import type { SnapshotTransaction } from '../app-environments/snapshot.js';
import type { SecretRow } from '../provisioning/environment-secrets.js';
import { scopedCallerCredentials } from './caller-credentials.js';
import type { ApiEdgeInput } from './environment-scope.js';
import type { ScopedInventory } from './kong-publication.js';
import { compileScopedKongRoute, type ScopedRoute } from './kong-route-spec.js';
import { assertUuid } from './runtime-types.js';
import type { ScopedBinding, ScopedOrigin } from './scoped-bindings.js';
import { scopedProviderJwks, type ScopedPublicKey } from './scoped-key-jobs.js';

type Artifact = [string,string|null,string|null,string|null];
type Identity = [string,number,number,'waiting_deploy'];
/** Only for the trusted worker. Never log the challenge or return it to an API client. */
export type ScopedAttempt = Omit<ApiEdgeInput,'operationId'> & ScopedOrigin & {
  edgeId:string; requestId:string; teamId:string; routeId:string; bindingVersion:string;
  gatewayEnvironmentId:string; gatewayGeneration:string; projectionGeneration:string;
  callerDeploymentId:string; targetDeploymentId:string; callerGeneration:string; targetGeneration:string;
  callerEpoch:string; targetEpoch:string; callerRevision:string; targetRevision:string;
  callerArtifact:Artifact; targetArtifact:Artifact; callerIdentity:Identity; providerIdentity:[...Identity,string];
  caller:ScopedBinding; target:ScopedBinding; callerSecret:SecretRow; targetPublicKey:ScopedPublicKey;
  deploymentsReady:boolean; snapshotHash:string;
};

export type KongObservation = Pick<ScopedAttempt,'edgeId'|'requestId'|'gatewayEnvironmentId'|
  'gatewayGeneration'|'projectionGeneration'|'snapshotHash'> & {observedAt:string; probe:boolean};

function invalid():never { throw Error('Invalid scoped projection'); }

function routeFor(a:ScopedAttempt):ScopedRoute {
  const {target,gatewayHost,upstreamOrigin,attemptId,routeId,bindingVersion,method,path} = a;
  return {version:2,target,callers:[a.caller],gatewayHost,upstreamOrigin,attemptId,
    routeId,bindingVersion,method,path,keyId:target.keyId ?? invalid()};
}

function artifact(value:Artifact) {
  return Array.isArray(value) && value.length===4 && isBindingRevision(value[0]) &&
    !!(value[1] ?? value[3]) &&
    value.slice(2).every(v=>v===null || typeof v==='string');
}

export function parseScopedManifest(input:unknown,gateway:string,generation:string):ScopedAttempt[] {
  assertUuid(gateway);
  if (!isBindingRevision(generation) || !Array.isArray(input)) invalid();
  const edges=new Set<string>(), requests=new Set<string>();
  return input.map(raw=>{
    const v=raw?.bindingVersion;
    const bindingVersion=typeof v==='number' && Number.isSafeInteger(v) ? String(v) : v;
    // The final mixed snapshot hash can only be assigned after both inventories have been merged.
    const a:ScopedAttempt={...raw,bindingVersion,snapshotHash:''};
    for (const id of [a.edgeId,a.requestId,a.callerDeploymentId,a.targetDeploymentId,a.caller.secretId]) assertUuid(id);
    if (edges.has(a.edgeId) || requests.has(a.requestId) || a.gatewayEnvironmentId!==gateway ||
        a.gatewayGeneration!==generation || a.attemptId!==a.targetDeploymentId ||
        typeof a.deploymentsReady!=='boolean' || !artifact(a.callerArtifact) || !artifact(a.targetArtifact) ||
        ![a.callerRevision,a.targetRevision].every(v=>typeof v==='string' && !!v.trim()) ||
        ![a.bindingVersion,a.projectionGeneration,a.callerEpoch,a.targetEpoch,
          a.callerGeneration,a.targetGeneration].every(isBindingRevision)) invalid();
    edges.add(a.edgeId);
    requests.add(a.requestId);
    for(const [b,identity,app,env] of [
      [a.caller,a.callerIdentity,a.callerAppId,a.callerAppEnvironmentId],
      [a.target,a.providerIdentity,a.targetAppId,a.targetAppEnvironmentId],
    ] as const){
      if (b.gatewayEnvironmentId!==gateway || b.teamId!==a.teamId || b.appId!==app ||
          b.appEnvironmentId!==env || !Array.isArray(identity) || identity[0]!==b.reservationId ||
          identity[1]!==b.revision || !Number.isSafeInteger(identity[2]) || identity[2]<1 ||
          identity[3]!=='waiting_deploy') invalid();
    }
    if (a.callerIdentity.length!==4 || a.providerIdentity.length!==5 ||
        a.providerIdentity[4]!==a.target.thumbprint || a.callerSecret.id!==a.caller.secretId) invalid();
    scopedProviderJwks({binding:a.target,key:a.targetPublicKey});
    compileScopedKongRoute(routeFor(a));
    return a;
  });
}

/** A single SQL transaction. External observation runs outside this transaction. */
export async function buildScopedProjection(tx:SnapshotTransaction,gateway:string,generation:string) {
  assertUuid(gateway);
  if(!isBindingRevision(generation)) invalid();
  const {rows}=await tx.query('select amux.app_api_scoped_manifest($1,$2) as manifest',[gateway,generation]);
  if(rows.length!==1) invalid();
  return parseScopedManifest(rows[0].manifest,gateway,generation).filter(a=>a.deploymentsReady);
}

export function scopedRoutes(attempts:ScopedAttempt[]) {
  const routes=new Map<string,ScopedRoute>();
  for (const a of attempts) {
    const route=routeFor(a);
    const previous=routes.get(route.routeId);
    if (!previous) routes.set(route.routeId,route);
    else {
      if (!isDeepStrictEqual({...previous,callers:[]},{...route,callers:[]})) invalid();
      previous.callers.push(a.caller);
    }
  }
  return [...routes.values()];
}

export function scopedInventory(gateway:string,generation:string,attempts:ScopedAttempt[],env:NodeJS.ProcessEnv):ScopedInventory {
  const callers=new Map<string,ScopedInventory['callers'][number]>();
  for(const a of attempts){
    if (!a.deploymentsReady || a.gatewayEnvironmentId!==gateway || a.gatewayGeneration!==generation) invalid();
    const {username,password}=scopedCallerCredentials(a.caller,a.callerSecret,env);
    const caller={binding:a.caller,password};
    if(callers.has(username) && !isDeepStrictEqual(callers.get(username),caller)) invalid();
    callers.set(username,caller);
  }
  return {gatewayEnvironmentId:gateway,generation,signerVersion:2,routes:scopedRoutes(attempts),callers:[...callers.values()]};
}

/** Local evidence check only. Persist all confirmations atomically with direct_finish. */
export async function confirmScopedProjection(a:ScopedAttempt,o:KongObservation):Promise<boolean> {
  const age=Date.now()-Date.parse(o.observedAt);
  return a.deploymentsReady===true && o.probe===true && age>=0 && age<60000 &&
    /^[a-f0-9]{64}$/.test(a.snapshotHash) && o.snapshotHash===a.snapshotHash &&
    o.requestId===a.requestId && o.edgeId===a.edgeId && o.gatewayEnvironmentId===a.gatewayEnvironmentId &&
    o.gatewayGeneration===a.gatewayGeneration && o.projectionGeneration===a.projectionGeneration;
}
