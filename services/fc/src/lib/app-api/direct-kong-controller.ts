import { randomUUID } from 'node:crypto';
import { buildPublisherSnapshot, readPublisherInventory } from './publisher-snapshot.js';
import { publishApprovedKongSnapshot, withdrawManagedKongRoutes, type KongPublicationAdmin } from './kong-publisher.js';
import { readStageOneManagementConfig } from './stage-one.js';
import { assertUuid, type RuntimeJob, type ServiceRpc } from './runtime-types.js';
import type { ApprovedRoute } from './kong-route-spec.js';
import type { PublicKeyMetadata } from './public-keys.js';

interface Dependencies {
  rpc: ServiceRpc;
  admin(hooks: { beforeMutation(): Promise<void>; afterMutation(): Promise<void> }): KongPublicationAdmin;
  checkKeys(keys: PublicKeyMetadata[]): Promise<void>;
}

export function createDirectController(env: NodeJS.ProcessEnv, deps: Dependencies) {
  if (!env.APP_API_DIRECT_KONG_ENABLED || env.APP_API_DIRECT_KONG_ENABLED === 'false') return null;
  const config = readStageOneManagementConfig(env);
  if (env.APP_API_DIRECT_KONG_ENABLED !== 'true' || !config?.appAllowlist?.size ||
      (env.APP_API_STAGE_ONE_PUBLISHER_ENABLED ?? 'false') !== 'false') {
    throw Error('Invalid direct Kong configuration');
  }
  const { environmentId, appAllowlist } = config;
  const inventory = readPublisherInventory(env.APP_API_STAGE_ONE_PUBLISHER_INVENTORY, environmentId);
  if ([...inventory.keys()].some(id => !appAllowlist.has(id))) throw Error('Unlisted Kong target');
  const identity = { environmentId, serviceId: 'cloud-api' };
  const leaseSeconds = 60;
  const rpc = (operation: string, args: Record<string, unknown>) =>
    deps.rpc('app_api_stage_one_publisher_' + operation, { p_environment_id: environmentId, ...args });

  async function runOnce() {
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
      const { snapshot, signingKeys } = buildPublisherSnapshot(identity, job.generation, source, inventory, env, appAllowlist);
      hash = snapshot.snapshotHash;
      if (await rpc('prepare', { ...lease, p_snapshot_hash: hash }) !== true) throw Error('Snapshot rejected');
      failure = 'PUBLISH_FAILED';
      await publishApprovedKongSnapshot(snapshot, () => admin, {
        async withExclusivePublication(id, generation, run) {
          if (id !== environmentId || generation !== job.generation) throw Error('Scope mismatch');
          return run(current);
        },
      }, {
        retainInactiveEntities: true,
        async beforeOpeningRoutes() {
          failure = 'SIGNING_KEY_UNAVAILABLE';
          await deps.checkKeys(signingKeys);
          failure = 'PUBLISH_FAILED';
        },
      });
      // Record only grants that survived filtering and Kong readback.
      routes = snapshot.routes.map(({ targetAppId, method, path, callerAppIds }) =>
        ({ targetAppId, method, path, callerAppIds }));
    } catch {
      // A stale lease or uncertain mutation prohibits even compensating writes.
      await current();
      await withdrawManagedKongRoutes(admin, current);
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
