import { authenticateStageOneService, createStageOneFeature, type StageOneConfig } from './config.js';
import { buildPublisherSnapshot, readPublisherInventory } from './publisher-snapshot.js';
import { readStageOneManagementConfig } from './stage-one.js';
import { assertUuid, type JobLease, type RuntimeJob, type ServiceRpc } from './runtime-types.js';

export const PUBLISHER_BODY_LIMIT = 4096;
export const PUBLISHER_REQUEST_DEADLINE_MS = 5000;
export const PUBLISHER_OPERATIONS = ['claim', 'snapshot', 'prepare', 'renew', 'finish'] as const;
export type PublisherOperation = (typeof PUBLISHER_OPERATIONS)[number];
export class PublisherScopeViolation extends Error {}
const HASH = /^[a-f0-9]{64}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PUBLICATION_FAILURES = new Set(['PUBLISH_FAILED', 'SIGNING_KEY_UNAVAILABLE', 'SNAPSHOT_UNAVAILABLE']);
const PUBLISHER_INSTANCE = /^[A-Za-z0-9._-]{1,200}$/;

type PublisherInput = { environmentId: string; serviceId: string };
type PublisherResult =
  | { status: 200; body: Record<string, unknown> }
  | { status: 401 | 409 | 422 | 503; body: { error: string } };

export interface StageOnePublisher {
  acceptsBearer(authorization: string | undefined): boolean;
  execute(operation: PublisherOperation, authorization: string | undefined, body: unknown): Promise<PublisherResult>;
}

function failure(status: 401 | 409 | 422 | 503): PublisherResult {
  const codes = { 401: 'unauthorized', 409: 'stale_publication', 422: 'invalid_request', 503: 'publisher_unavailable' } as const;
  return { status, body: { error: codes[status] } };
}

function requireFields(value: Record<string, unknown>, fields: string[]) {
  if (Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) throw Error();
}

function seconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 300) throw Error();
  return value;
}

function readLease(value: Record<string, unknown>): JobLease {
  const { id, generation, leaseToken } = value;
  assertUuid(id); assertUuid(leaseToken);
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) throw Error();
  return { id, generation, lease_token: leaseToken };
}

function claimOutput(data: unknown, environmentId: string) {
  if (!Array.isArray(data) || data.length > 1) throw Error();
  if (!data.length) return { job: null };
  const row = data[0] as RuntimeJob;
  if (row.environment_id !== environmentId || row.state !== 'running') throw Error();
  const lease = readLease({ id: row.id, generation: row.generation, leaseToken: row.lease_token });
  return { job: {
    mode: 'stage-one-internal', requiredRoles: ['internal'], environmentId,
    id: lease.id, generation: lease.generation, leaseToken: lease.lease_token,
  } };
}

function operationParameters(operation: PublisherOperation, body: Record<string, unknown>): Record<string, unknown> {
  const base = ['environmentId', 'serviceId'];
  if (operation === 'claim') {
    requireFields(body, [...base, 'publisherInstance', 'leaseSeconds']);
    if (typeof body.publisherInstance !== 'string' || !PUBLISHER_INSTANCE.test(body.publisherInstance)) throw Error();
    return { p_owner: body.publisherInstance, p_lease_seconds: seconds(body.leaseSeconds) };
  }
  const leaseFields = [...base, 'id', 'generation', 'leaseToken'];
  const { id, generation, lease_token } = readLease(body);
  const lease = { p_job_id: id, p_generation: generation, p_lease_token: lease_token };
  if (operation === 'snapshot') {
    requireFields(body, leaseFields);
    return lease;
  }
  if (operation === 'renew') {
    requireFields(body, [...leaseFields, 'leaseSeconds']);
    return { ...lease, p_lease_seconds: seconds(body.leaseSeconds) };
  }
  if (operation === 'prepare' || body.success === true) {
    requireFields(body, [...leaseFields, 'snapshotHash', ...(operation === 'finish' ? ['success'] : [])]);
    if (typeof body.snapshotHash !== 'string' || !HASH.test(body.snapshotHash)) throw Error();
    return { ...lease, p_snapshot_hash: body.snapshotHash,
      ...(operation === 'finish' ? { p_success: true, p_error_code: null } : {}) };
  }
  requireFields(body, [...leaseFields, 'success', 'errorCode']);
  if (body.success !== false || typeof body.errorCode !== 'string' || !ERROR_CODE.test(body.errorCode)) throw Error();
  return { ...lease, p_success: false, p_error_code: PUBLICATION_FAILURES.has(body.errorCode) ? body.errorCode : 'PUBLISH_FAILED', p_snapshot_hash: null };
}

export function createStageOnePublisher(env: NodeJS.ProcessEnv, createRpc: () => ServiceRpc): StageOnePublisher | null {
  if (env.APP_API_STAGE_ONE_ENABLED !== 'true' || env.APP_API_STAGE_ONE_PUBLISHER_ENABLED === undefined ||
      env.APP_API_STAGE_ONE_PUBLISHER_ENABLED === 'false') return null;
  // Deployment-only QA stays disconnected from the shared gateway by default.
  const scoped = env.APP_API_STAGE_ONE_APP_ALLOWLIST !== undefined;
  const scopedPublication = env.APP_API_STAGE_ONE_SCOPED_PUBLISHER_ENABLED;
  if (scopedPublication !== undefined && !['true', 'false'].includes(scopedPublication)) {
    throw Error('Invalid Stage 1 scoped publisher flag');
  }
  if (scoped && scopedPublication !== 'true') return null;
  if (env.APP_API_STAGE_ONE_PUBLISHER_ENABLED !== 'true') throw Error('Invalid Stage 1 publisher flag');
  const appAllowlist = readStageOneManagementConfig(env)?.appAllowlist;
  if (scopedPublication === 'true' && !appAllowlist?.size) {
    throw Error('Stage 1 scoped publisher requires a nonempty App allowlist');
  }
  return createStageOneFeature(env, (config: StageOneConfig) => {
    const inventory = readPublisherInventory(env.APP_API_STAGE_ONE_PUBLISHER_INVENTORY, config.environmentId);
    if (appAllowlist && [...inventory.keys()].some(appId => !appAllowlist.has(appId))) {
      throw Error('Stage 1 publisher inventory exceeds the App allowlist');
    }
    return {
      acceptsBearer(authorization) {
        try {
          authenticateStageOneService(config, authorization, config.environmentId, config.serviceId);
          return true;
        } catch { return false; }
      },
      async execute(operation, authorization, input) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return failure(422);
        const body = input as PublisherInput & Record<string, unknown>;
        let identity;
        try {
          identity = authenticateStageOneService(config, authorization, body.environmentId, body.serviceId);
        } catch { return failure(401); }

        let args;
        try {
          args = { p_environment_id: identity.environmentId, ...operationParameters(operation, body) };
        } catch { return failure(422); }

        try {
          const rpc = createRpc();
          if (operation === 'snapshot' || operation === 'prepare') {
            const { id, generation, lease_token } = readLease(body);
            const rows = await rpc('app_api_stage_one_publisher_snapshot', {
              p_environment_id: identity.environmentId, p_job_id: id, p_generation: generation, p_lease_token: lease_token,
            });
            if (rows === null) return failure(409);
            const projection = buildPublisherSnapshot(identity, generation, rows, inventory, env, appAllowlist);
            if (operation === 'snapshot') return { status: 200, body: projection };
            if (projection.snapshot.snapshotHash !== args.p_snapshot_hash) return failure(409);
          }
          const data = await rpc(`app_api_stage_one_publisher_${operation}`, args);
          if (operation === 'claim') return { status: 200, body: claimOutput(data, identity.environmentId) };
          if (data === false) return failure(409);
          if (data !== true) return failure(503);
          return { status: 200, body: { ok: true } };
        } catch (error) {
          if (error instanceof PublisherScopeViolation) return failure(409);
          return failure(503);
        }
      },
    };
  });
}
