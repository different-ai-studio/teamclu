import { assertRegistrySource, loadRegistry, type RegistryTarget } from './kong-registry.js';
import { validatePublicKeyMetadata } from './public-keys.js';
import { randomUUID } from 'node:crypto';
import { buildKongSnapshot, readKongInventory } from './kong-snapshot.js';
import { publishApprovedKongSnapshot, withdrawManagedKongRoutes, type KongPublicationAdmin } from './kong-publication.js';
import { readStageOneManagementConfig } from './stage-one.js';
import { assertUuid, type RuntimeJob, type ServiceRpc } from './runtime-types.js';
import type { ApprovedRoute } from './kong-route-spec.js';
import type { PublicKeyMetadata } from './public-keys.js';

interface Dependencies {
  rpc: ServiceRpc;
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

    let hash: string;
    let routes: Pick<ApprovedRoute, 'targetAppId' | 'method' | 'path' | 'callerAppIds'>[];
    let failure = 'SNAPSHOT_UNAVAILABLE';
    try {
      const source = await rpc('snapshot', lease);
      const registry = dynamic ? await loadRegistry(config, job.generation, deps.rpc) : undefined;
      if (registry && config.disabled && registry.size) throw Error('Registry shutdown incomplete');
      const registryRows = registry && assertRegistrySource(source, registry);
      const origins = registry ? new Map([...registry].map(([id,target]) => [id, {
        upstreamOrigin:target.fcEndpoint, gatewayHost:target.gatewayHost, attemptId:target.attemptId,
      }])) : inventory;
      const { snapshot, signingKeys } = buildKongSnapshot(environmentId, job.generation, source, origins, env,
        registry ? { registry } : appAllowlist!);
      if (registry && registryRows) {
        const rows = registryRows;
        if (rows.length!==snapshot.routes.length || rows.some((row,index)=>{
          const callers=snapshot.routes[index].callerAppIds;
          return !Array.isArray(row.callerAppIds) || row.callerAppIds.length!==callers.length ||
            row.callerAppIds.some((id,i)=>id!==callers[i]);
        })) throw Error('Incomplete registry grants');
        for (const key of signingKeys) {
          const binding = registry.get(key.appId);
          const actual = new Set(snapshot.routes.filter(r=>r.targetAppId===key.appId).flatMap(r=>r.callerAppIds));
          if (!binding || binding.teamId!==key.teamId || binding.thumbprint!==validatePublicKeyMetadata(key).thumbprint ||
              actual.size!==binding.callerAppIds.length || binding.callerAppIds.some(id=>!actual.has(id))) {
            throw Error('Registry snapshot mismatch');
          }
        }
        if (registry.size!==signingKeys.length) throw Error('Incomplete registry snapshot');
      }
      hash = snapshot.snapshotHash;
      if (await rpc('prepare', { ...lease, p_snapshot_hash: hash }) !== true) throw Error('Snapshot rejected');
      failure = 'PUBLISH_FAILED';
      await publishApprovedKongSnapshot(snapshot, () => admin, {
        async withExclusivePublication(id, generation, run) {
          if (id !== environmentId || generation !== job.generation) throw Error('Scope mismatch');
          return run(current);
        },
      }, {
        incremental:dynamic,
        async beforeOpeningRoutes() {
          failure = 'SIGNING_KEY_UNAVAILABLE';
          await deps.checkKeys(signingKeys,registry,current);
          failure = 'PUBLISH_FAILED';
        },
      });
      // Record only grants that survived filtering and Kong readback.
      routes = snapshot.routes.map(({ targetAppId, method, path, callerAppIds }) =>
        ({ targetAppId, method, path, callerAppIds }));
    } catch {
      // Report the stage even when a lost fence prevents persisting the error.
      // Never log upstream errors, snapshots, credentials or lease tokens.
      console.warn(JSON.stringify({
        event: 'direct_kong_failure', environmentId, generation: job.generation, jobId: job.id, errorCode: failure,
      }));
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
    const accepted = await rpc('direct_finish', ack).catch(() => rpc('direct_finish', ack));
    if (accepted !== true) throw Error('Kong acknowledgment rejected');
    // Emit only non-secret fields. The lease, ACK input and snapshot contain protected values.
    console.info(JSON.stringify({
      event: 'direct_kong_ack', environmentId, generation: job.generation, jobId: job.id,
      snapshotHash: hash, routeCount: routes.length,
    }));
  }
  return { runOnce };
}
