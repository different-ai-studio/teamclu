import type { createScopedOriginRefresh } from './scoped-origin-refresh.js';
import {withdrawScopedBinding} from './scoped-admin-withdrawal.js';
import {withdrawalChallenges} from './scoped-withdrawal.js';
import { assertRegistrySource, loadRegistry, type RegistryTarget } from './kong-registry.js';
import { validatePublicKeyMetadata } from './public-keys.js';
import { randomUUID } from 'node:crypto';
import { scopedControllerRepository } from '../supabase-repo/app-api-kong-controller.js';
import { isDeepStrictEqual } from 'node:util';
import type { ScopedObserver } from './scoped-observer.js';
import { confirmScopedProjection, parseScopedManifest, scopedInventory, scopedRoutes } from './scoped-projection.js';
import { mergeKongSnapshot, buildKongSnapshot, readKongInventory } from './kong-snapshot.js';
import { pruneLegacyRoutes, pruneScopedRoutes, verifyKongSnapshot, publishApprovedKongSnapshot, withdrawManagedKongRoutes, type ApprovedKongSnapshot, type KongPublicationAdmin } from './kong-publication.js';
import { readStageOneManagementConfig } from './stage-one.js';
import { assertUuid, type RuntimeJob, type ServiceRpc } from './runtime-types.js';
import type { ApprovedRoute } from './kong-route-spec.js';
import type { PublicKeyMetadata } from './public-keys.js';

interface Dependencies {
  rpc: ServiceRpc;
  scoped?: ScopedObserver;
  prepareOrigins?: ReturnType<typeof createScopedOriginRefresh>['prepare'];
  reader?(): KongPublicationAdmin;
  admin(hooks: { beforeMutation(): Promise<void>; afterMutation(): Promise<void> }): KongPublicationAdmin;
  checkKeys(keys: PublicKeyMetadata[], registry?: Map<string,RegistryTarget>, current?:()=>Promise<void>): Promise<void>;
}

export function createDirectController(env: NodeJS.ProcessEnv, deps: Dependencies) {
  if ((env.APP_API_STAGE_ONE_PUBLISHER_ENABLED ?? 'false') !== 'false') throw Error('Invalid direct Kong configuration');
  if (env.APP_API_DIRECT_KONG_ENABLED === undefined || env.APP_API_DIRECT_KONG_ENABLED === 'false') return null;
  const config = readStageOneManagementConfig(env);
  if (env.APP_API_DIRECT_KONG_ENABLED !== 'true' || !config || (!config.defaultAccess && !config.appAllowlist?.size)) {
    throw Error('Invalid direct Kong configuration');
  }
  const { environmentId, appAllowlist } = config;
  const dynamic = config.defaultAccess || !!config.teamAllowlist;
  const scopedFlag = env.APP_API_SCOPED_KONG_ENABLED;
  if (scopedFlag !== undefined && !['true','false'].includes(scopedFlag)) throw Error('Invalid scoped mode');
  if (scopedFlag==='true' && (!deps.scoped || !config.defaultAccess)) throw Error('Scoped observer required');

  const inventory = dynamic ? new Map() : readKongInventory(env, environmentId);
  if ([...inventory.keys()].some(id => !appAllowlist?.has(id))) throw Error('Unlisted Kong target');
  const leaseSeconds = 60;
  const rpc = (operation: string, args: Record<string, unknown>) =>
    deps.rpc('app_api_stage_one_publisher_' + operation, { p_environment_id: environmentId, ...args });

  async function runOnce() {
    if (config.defaultAccess && config.disabled &&
        await deps.rpc('app_api_default_shutdown', { p_environment_id: environmentId }) !== true) {
      throw Error('Unconfirmed registry shutdown');
    }
    const rows = await rpc('direct_claim', { p_lease_seconds: leaseSeconds });
    if (!Array.isArray(rows) || rows.length > 1) throw Error('Invalid claim');
    if (!rows.length) return;
    const job = rows[0] as RuntimeJob;
    assertUuid(job.id);
    assertUuid(job.lease_token);
    if (job.environment_id !== environmentId || job.state !== 'running' ||
        !Number.isSafeInteger(job.generation) || job.generation < 1) throw Error('Invalid job');
    const lease = { p_job_id: job.id, p_generation: job.generation, p_lease_token: job.lease_token };
    let mutation: string | null = null;
    async function current() {
      if (mutation || await rpc('renew', { ...lease, p_lease_seconds: leaseSeconds }) !== true) {
        throw Error('Kong write authority unavailable');
      }
    }
    const admin = deps.admin({
      async beforeMutation() {
        await current();
        mutation = randomUUID();
        if (await rpc('begin', { ...lease, p_mutation: mutation }) !== true) throw Error('Kong writer blocked');
      },
      async afterMutation() {
        if (!mutation || await rpc('end', { ...lease, p_mutation: mutation }) !== true) throw Error('Unconfirmed Kong write');
        mutation = null;
      },
    });

    // Only the SQL job knows if an empty inventory means a withdrawal or a
    // pure v1 gateway. Never change a prepared v1 digest on a flag change.
    if (scopedFlag==='true' && typeof job.scoped_required!=='boolean') throw Error('Scoped migration required');
    const mixed = job.scoped_required === true;
    const admit = mixed && scopedFlag==='true' && !config.disabled;
    const generation = String(job.generation);
    const repo = scopedControllerRepository(deps.rpc,environmentId,generation);
    const confirmations: {requestId:string; observedAt:string; probe:boolean}[] = [];
    let hash: string;
    let scopedRouteCount = 0;
    let routes: Pick<ApprovedRoute, 'targetAppId' | 'method' | 'path' | 'callerAppIds'>[];
    let failure = 'SNAPSHOT_UNAVAILABLE';
    try {
      // A complete intent view permits withdrawals even with admission paused or a missing key.
      const readManifest = async () => parseScopedManifest(await repo.manifest(),environmentId,generation);
      let candidates: Awaited<ReturnType<typeof readManifest>> = [];
      let incomplete = false;
      if (mixed) {
        try {
          candidates = await readManifest();
          const desired=scopedRoutes(candidates);
          await pruneScopedRoutes(admin,current,desired);
          const pending=await withdrawalChallenges(deps.rpc,environmentId,null,generation);
          for(const binding of pending)await withdrawScopedBinding(admin,current,desired,binding);
        } catch {
          // Still process a separately verifiable legacy withdrawal, never a new grant.
          await current();
          incomplete = true;
        }
      }
      const source = await rpc('snapshot', lease);
      const registry = dynamic ? await loadRegistry(config, job.generation, deps.rpc) : undefined;
      if (registry && config.disabled && registry.size) throw Error('Registry shutdown incomplete');
      const registryRows = registry && assertRegistrySource(source, registry);
      const origins = registry ? new Map([...registry].map(([id,target]) => [id, {
        upstreamOrigin:target.fcEndpoint, gatewayHost:target.gatewayHost, attemptId:target.attemptId,
      }])) : inventory;
      const { snapshot: legacy, signingKeys } = buildKongSnapshot(environmentId, job.generation, source, origins, env,
        registry ? { registry } : appAllowlist!);
      if (registry && registryRows) {
        const rows = registryRows;
        if (rows.length!==legacy.routes.length || rows.some((row,index)=>{
          const callers=legacy.routes[index].callerAppIds;
          return !Array.isArray(row.callerAppIds) || row.callerAppIds.length!==callers.length ||
            row.callerAppIds.some((id,i)=>id!==callers[i]);
        })) throw Error('Incomplete registry grants');
        for (const key of signingKeys) {
          const binding = registry.get(key.appId);
          const actual = new Set(legacy.routes.filter(r=>r.targetAppId===key.appId).flatMap(r=>r.callerAppIds));
          if (!binding || binding.teamId!==key.teamId || binding.thumbprint!==validatePublicKeyMetadata(key).thumbprint ||
              actual.size!==binding.callerAppIds.length || binding.callerAppIds.some(id=>!actual.has(id))) {
            throw Error('Registry snapshot mismatch');
          }
        }
        if (registry.size!==signingKeys.length) throw Error('Incomplete registry snapshot');
      }
      if (mixed) await pruneLegacyRoutes(admin,current,legacy);
      if (incomplete) throw Error('Scoped inventory unavailable');
      let snapshot: ApprovedKongSnapshot = legacy;
      if (admit) {
        for (const attempt of candidates) {
          await current();
          if (!await deps.scoped!.observe(attempt)) throw Error('Deployment unavailable');
          await current();
          if (!attempt.deploymentsReady) await repo.record(attempt);
        }
        // Never treat a partial observation as a reason to delete an unrelated live route.
        const observed = await readManifest();
        if (!isDeepStrictEqual(observed,candidates.map(a=>({...a,deploymentsReady:true})))) {
          throw Error('Scoped projection changed');
        }
        snapshot = mergeKongSnapshot(legacy,scopedInventory(environmentId,generation,observed,env));
      }
      scopedRouteCount = snapshot.scoped?.routes.length ?? 0;
      hash = snapshot.snapshotHash;
      if (job.scoped_required && job.publisher_snapshot_hash && job.publisher_snapshot_hash!==hash) {
        if (await deps.rpc('app_api_requeue_scoped_projection',{
          p_gateway:environmentId,p_generation:generation,p_job:job.id,p_lease:job.lease_token,p_hash:hash,
        })!==true) throw Error('Cannot supersede prepared generation');
        return;
      }
      if (await rpc('prepare', { ...lease, p_snapshot_hash: hash }) !== true) throw Error('Snapshot rejected');
      failure = 'PUBLISH_FAILED';
      await publishApprovedKongSnapshot(snapshot, () => admin, {
        async withExclusivePublication(id, generation, run) {
          if (id !== environmentId || generation !== job.generation) throw Error('Scope mismatch');
          return run(current);
        },
      }, {
        incremental:dynamic,
        async afterReadback() {
          if (!admit) return;
          const snapshotHash = await verifyKongSnapshot(snapshot,deps.reader?.() ?? admin,current);
          for (const a of candidates) {
            await current();
            const attempt={...a,deploymentsReady:true,snapshotHash:hash};
            const probe=await deps.scoped!.probe(attempt);
            const {requestId,edgeId,gatewayEnvironmentId,gatewayGeneration,projectionGeneration}=a;
            const observation={requestId,edgeId,gatewayEnvironmentId,gatewayGeneration,projectionGeneration,
              snapshotHash,probe,observedAt:new Date().toISOString()};
            if (!await confirmScopedProjection(attempt,observation)) throw Error('Gateway evidence unavailable');
            confirmations.push({requestId,observedAt:observation.observedAt,probe});
          }
        },
        async beforeOpeningRoutes() {
          failure = 'SIGNING_KEY_UNAVAILABLE';
          await deps.checkKeys(signingKeys,registry,current);
          if (admit && candidates.length) {
            if (!deps.prepareOrigins) throw Error('Scoped origins unavailable');
            const origins = candidates.map(({requestId, targetAppId, targetAppEnvironmentId, attemptId,
              gatewayEnvironmentId, gatewayGeneration, gatewayHost, upstreamOrigin}) => ({
              requestId, targetAppId, targetAppEnvironmentId, attemptId,
              gatewayEnvironmentId, gatewayGeneration, gatewayHost, upstreamOrigin,
            }));
            await deps.prepareOrigins(origins,{generation,hash,lease:job.lease_token,current});
          }
          failure = 'PUBLISH_FAILED';
        },
      });
      // Record only grants that survived filtering and Kong readback.
      routes = legacy.routes.map(({ targetAppId, method, path, callerAppIds }) =>
        ({ targetAppId, method, path, callerAppIds }));
    } catch {
      // Report the stage even when a lost fence prevents persisting the error.
      // Never log upstream errors, snapshots, credentials or lease tokens.
      console.warn(JSON.stringify({
        event: 'direct_kong_failure', environmentId, generation: job.generation, jobId: job.id, errorCode: failure,
      }));
      // An uncertain write may still land later. A separate GET cannot release the SQL fence.
      if (mutation && deps.reader) {
        try {
          const reader = deps.reader();
          if (reader.environmentId===environmentId) {
            const names = await reader.listManaged('routes');
            console.warn(JSON.stringify({event:'direct_kong_fenced_readback',
              environmentId,generation,managedRouteCount:names.length}));
          }
        } catch { /* Leave the marker intact for quiesced recovery. */ }
      }
      // A stale lease or uncertain mutation prohibits even compensating writes.
      await current();
      // Registry publication already compensates its own opens. Do not remove
      // independent, unchanged routes when a new provider is still unavailable.
      if (!dynamic) await withdrawManagedKongRoutes(admin, current);
      await current();
      await rpc('finish', { ...lease, p_success: false, p_error_code: failure, p_snapshot_hash: null });
      throw Error('Kong publication failed');
    }
    const ack = { ...lease, p_success: true, p_snapshot_hash: hash, p_error_code: null, p_routes: routes };
    const accepted = admit
      ? await repo.finish(job.id,job.lease_token,hash,routes,confirmations)
      : await rpc('direct_finish', ack).catch(() => rpc('direct_finish', ack));
    if (accepted !== true) throw Error('Kong acknowledgment rejected');
    // Emit only non-secret fields. The lease, ACK input and snapshot contain protected values.
    console.info(JSON.stringify({
      event: 'direct_kong_ack', environmentId, generation: job.generation, jobId: job.id,
      snapshotHash: hash, routeCount: routes.length + scopedRouteCount,
    }));
  }
  return { runOnce };
}
