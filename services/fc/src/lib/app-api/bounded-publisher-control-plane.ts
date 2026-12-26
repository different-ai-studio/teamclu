import { Hono } from 'hono';
import { registerStageOnePublisher } from '../routes/app-api-stage-one-publisher.js';
import { createStageOnePublisher, PublisherScopeViolation } from './publisher-control-plane.js';
import { readPublisherInventory } from './publisher-snapshot.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';

const QA_PATH = '/internal/api/v1/stage-one-qa';
const MAX_WINDOW_MS = 12 * 60_000;
const CLAIM = 'app_api_stage_one_publisher_claim';
const SNAPSHOT = 'app_api_stage_one_publisher_snapshot';
const PREPARE = 'app_api_stage_one_publisher_prepare';
const FINISH = 'app_api_stage_one_publisher_finish';

interface BoundedPublisherScope {
  environmentId: string;
  runId: string;
  callerAppId: string;
  targetAppId: string;
  method: 'GET';
  path: typeof QA_PATH;
  generations: readonly [number, number];
  cutoff: string;
}

interface BoundedPublisherOptions {
  env: NodeJS.ProcessEnv;
  createRpc: () => ServiceRpc;
  scope: BoundedPublisherScope;
}

interface ClaimedLease {
  id: string;
  token: string;
  blocked?: boolean;
  snapshotHash?: string;
  preparedHash?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Mount only on the private Job listener with its own credentials and database.
 * Its claim adapter must check the environment and generation under the same
 * transaction lock as the native claim and roll back any out-of-scope claim.
 * This HTTP boundary independently rejects scoped response mismatches. RPCs
 * dispatched before cutoff may settle; each subsequent dispatch checks again.
 */
export function createBoundedPublisherControlPlane(options: BoundedPublisherOptions): Hono {
  const { createRpc } = options;
  const env = { ...options.env };
  const { environmentId, runId, callerAppId, targetAppId, method, path, generations, cutoff } = options.scope;
  const [first, second] = generations;
  const expires = Date.parse(cutoff);
  let upstreamOrigin: string;
  try {
    assertUuid(environmentId);
    assertUuid(runId);
    assertUuid(callerAppId);
    assertUuid(targetAppId);
    const remaining = expires - Date.now();
    if (options.env === process.env || env.APP_API_GATEWAY_ENVIRONMENT_ID !== environmentId || callerAppId === targetAppId ||
        method !== 'GET' || path !== QA_PATH || new Date(expires).toISOString() !== cutoff ||
        remaining <= 0 || remaining > MAX_WINDOW_MS || generations.length !== 2 ||
        !Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(second) || second !== first + 1) throw Error();
    const inventory = readPublisherInventory(env.APP_API_STAGE_ONE_PUBLISHER_INVENTORY, environmentId);
    const target = inventory.get(targetAppId);
    if (!target || inventory.size !== 1) throw Error();
    upstreamOrigin = target.upstreamOrigin;
  } catch {
    throw Error('Invalid bounded Stage 1 publisher configuration');
  }

  function withinWindow() {
    return Date.now() < expires;
  }

  const leases = new Map<number, ClaimedLease>();
  function requireLease(generation: unknown, id: unknown, token: unknown) {
    if (generation !== first && generation !== second) throw new PublisherScopeViolation();
    const lease = leases.get(generation);
    if (!lease || lease.id !== id || lease.token !== token || lease.blocked) throw new PublisherScopeViolation();
    return lease;
  }

  function snapshotInScope(rows: unknown, generation: unknown): boolean {
    if (!isRecord(rows) || !Array.isArray(rows.routes) || !Array.isArray(rows.callers)) return false;
    if (rows.routes.length === 0 && rows.callers.length === 0) return true;
    if (generation !== first || rows.routes.length !== 1 || rows.callers.length !== 1) return false;
    const [route] = rows.routes;
    const [caller] = rows.callers;
    return isRecord(route) && route.targetAppId === targetAppId && route.method === method &&
      route.path === path && route.fcEndpoint === upstreamOrigin &&
      Array.isArray(route.callerAppIds) && route.callerAppIds.length === 1 && route.callerAppIds[0] === callerAppId &&
      isRecord(caller) && caller.appId === callerAppId && caller.environmentId === environmentId &&
      caller.teamId === route.teamId;
  }

  const scopedRpc: ServiceRpc = async (name, args) => {
    const dispatch = () => {
      if (!withinWindow()) throw Error();
      const rpc = createRpc();
      if (!withinWindow()) throw Error();
      return rpc(name, args);
    };

    if (name === CLAIM) {
      if (args.p_owner !== runId) throw new PublisherScopeViolation();
      const rows = await dispatch();
      if (Array.isArray(rows) && rows.length === 0) return rows;
      if (!Array.isArray(rows) || rows.length !== 1 || !isRecord(rows[0])) throw new PublisherScopeViolation();
      const { generation, environment_id, app_id, lease_owner, state, id, lease_token } = rows[0];
      if ((generation !== first && generation !== second) || environment_id !== environmentId ||
          app_id !== targetAppId || lease_owner !== runId || state !== 'running') throw new PublisherScopeViolation();
      assertUuid(id);
      assertUuid(lease_token);
      leases.set(generation, { id, token: lease_token });
      return rows;
    }

    const { p_generation: generation, p_job_id: id, p_lease_token: token, p_snapshot_hash: hash } = args;
    const lease = requireLease(generation, id, token);
    if (name === PREPARE && (!lease.snapshotHash || lease.snapshotHash !== hash)) throw new PublisherScopeViolation();
    if (name === FINISH && args.p_success === true && (!lease.preparedHash || lease.preparedHash !== hash)) {
      throw new PublisherScopeViolation();
    }
    const result = await dispatch();
    if (name === SNAPSHOT && result !== null && !snapshotInScope(result, generation)) {
      lease.blocked = true;
      throw new PublisherScopeViolation();
    }
    if (name === PREPARE && result === true && typeof hash === 'string') lease.preparedHash = hash;
    return result;
  };

  const publisher = createStageOnePublisher(env, () => scopedRpc);
  if (!publisher) throw Error('Invalid bounded Stage 1 publisher configuration');
  const app = new Hono();
  registerStageOnePublisher(app, {
    acceptsBearer: authorization => withinWindow() && publisher.acceptsBearer(authorization),
    async execute(operation, authorization, body) {
      if (!withinWindow()) return { status: 503, body: { error: 'publisher_unavailable' } };
      const result = await publisher.execute(operation, authorization, body);
      if (operation === 'snapshot' && result.status === 200 && isRecord(body) && typeof body.generation === 'number') {
        const snapshot = result.body.snapshot;
        const lease = leases.get(body.generation);
        if (lease && lease.id === body.id && lease.token === body.leaseToken && isRecord(snapshot) &&
            Array.isArray(snapshot.routes) && typeof snapshot.snapshotHash === 'string') {
          // Let the worker see an empty G1 as a readiness failure. Only the
          // grant in G1 and the empty withdrawal in G2 may be pinned.
          lease.snapshotHash = body.generation === second || snapshot.routes.length === 1 ? snapshot.snapshotHash : undefined;
        }
      }
      return result;
    },
  });
  return app;
}
