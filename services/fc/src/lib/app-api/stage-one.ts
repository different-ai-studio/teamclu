import { ApiError } from '../http-utils.js';
import type { StageOneRouteInput, StageOneRouteView } from './stage-one-types.js';

export const STAGE_ONE_MAX_BODY_BYTES = 65536;
export type StageOneManagementConfig = { environmentId: string; appAllowlist?: ReadonlySet<string> };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const invalid = () => new ApiError(422, 'validation_failed', 'Invalid internal API authorization input');
export function stageOneUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid();
  return value;
}
/** Trusted deployment configuration only; never inferred from request fields. */
export function readStageOneManagementConfig(env: NodeJS.ProcessEnv = process.env): StageOneManagementConfig | null {
  const enabled = env.APP_API_STAGE_ONE_ENABLED;
  if (enabled === undefined || enabled === 'false') return null;
  if (enabled !== 'true') throw new Error('APP_API_STAGE_ONE_ENABLED must be true or false');
  if (!env.APP_API_GATEWAY_ENVIRONMENT_ID || !UUID.test(env.APP_API_GATEWAY_ENVIRONMENT_ID)) {
    throw new Error('APP_API_GATEWAY_ENVIRONMENT_ID must be a canonical UUID when Stage One is enabled');
  }
  const allowlist = env.APP_API_STAGE_ONE_APP_ALLOWLIST;
  if (allowlist === undefined) return { environmentId: env.APP_API_GATEWAY_ENVIRONMENT_ID };
  const ids = allowlist === '' ? [] : allowlist.split(',');
  const appAllowlist = new Set(ids);
  if (ids.some(id => !UUID.test(id)) || appAllowlist.size !== ids.length) {
    throw new Error('APP_API_STAGE_ONE_APP_ALLOWLIST must contain distinct canonical UUIDs separated by commas');
  }
  return { environmentId: env.APP_API_GATEWAY_ENVIRONMENT_ID, appAllowlist };
}
export function stageOneAppAllowed(config: StageOneManagementConfig, appId: string): boolean {
  return config.appAllowlist === undefined || config.appAllowlist.has(appId);
}
export function stageOneEnvironment(value: unknown, trusted: StageOneManagementConfig): string {
  if (stageOneUuid(value) !== trusted.environmentId) throw invalid();
  return trusted.environmentId;
}
export function parseStageOnePut(rawBody: Buffer, trusted: StageOneManagementConfig) {
  let body: any;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)); } catch { throw invalid(); }
  const fields = ['method', 'path', 'callerAppIds', 'enabled', 'expectedVersion', 'environmentId'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== fields.length || fields.some(key => !Object.hasOwn(body, key))) throw invalid();
  const environmentId = stageOneEnvironment(body.environmentId, trusted);
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0 || body.expectedVersion > 2147483647) throw invalid();
  return { input: stageOneInput(body), expectedVersion: body.expectedVersion as number, environmentId };
}
function stageOneInput(body: any): StageOneRouteInput {
  // Keep the literal grammar in sync with kong-route-spec.ts and the transactional SQL.
  if (!METHODS.has(body.method) || typeof body.path !== 'string' || !/^\/internal\/api\/v1\/[A-Za-z0-9_~-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(body.path) || body.path.split('/').some(s => s === '.' || s === '..')) throw invalid();
  if (typeof body.enabled !== 'boolean' || !Array.isArray(body.callerAppIds) || body.callerAppIds.length > 100 || (body.enabled && !body.callerAppIds.length)) throw invalid();
  const callerAppIds = body.callerAppIds.map(stageOneUuid);
  if (new Set(callerAppIds).size !== callerAppIds.length) throw invalid();
  return { method: body.method, path: body.path, callerAppIds, enabled: body.enabled };
}
export function stageOneIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw invalid();
  return value;
}
/** Allowlist the management DTO. Credentials and trusted deployment fields never escape. */
export function stageOneRouteView(value: any): StageOneRouteView {
  try {
    const input = stageOneInput(value);
    const id = stageOneUuid(value.id), targetAppId = stageOneUuid(value.targetAppId);
    if (!Number.isSafeInteger(value.version) || value.version < 1 || !Number.isSafeInteger(value.desiredGeneration) || value.desiredGeneration < 1 || value.appliedGeneration !== null || value.state !== 'pending' || value.errorCode !== null || !Array.isArray(value.riskCodes) || value.riskCodes.length !== 1 || value.riskCodes[0] !== 'publication_pending') throw Error();
    return { id, targetAppId, ...input, version: value.version, desiredGeneration: value.desiredGeneration, appliedGeneration: null, state: 'pending', riskCodes: ['publication_pending'], errorCode: null };
  } catch { throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable'); }
}
export function stageOneRouteCollection(value: unknown): StageOneRouteView[] {
  if (!Array.isArray(value) || value.length > 1000) throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable');
  return value.map(stageOneRouteView);
}
