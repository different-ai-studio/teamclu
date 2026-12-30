import { normalizeAppCode } from '../apps-public-host.js';
import { ApiError } from '../http-utils.js';
import { DEV_KONG_ADMIN_ORIGIN } from './direct-kong-admin.js';
import { enrollmentErrorCodes, preparationStates, type StageOnePutReceipt, type StageOneRouteInput, type StageOneRouteView } from './stage-one-types.js';

export const STAGE_ONE_MAX_BODY_BYTES = 65536;
export type StageOneManagementConfig = {
  environmentId: string;
  defaultAccess?: boolean;
  disabled?: boolean;
  catalogDisabled?: boolean;
  catalogAccessDisabled?: boolean;
  controllerUnavailable?: boolean;
  appAllowlist?: ReadonlySet<string>;
  teamAllowlist?: ReadonlySet<string>;
};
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
  if (enabled !== 'true' && enabled !== 'false' && enabled !== undefined) throw new Error('APP_API_STAGE_ONE_ENABLED must be true or false');
  if (enabled !== 'true' && !env.APP_API_GATEWAY_ENVIRONMENT_ID) return null;
  if (!env.APP_API_GATEWAY_ENVIRONMENT_ID || !UUID.test(env.APP_API_GATEWAY_ENVIRONMENT_ID)) {
    throw new Error('APP_API_GATEWAY_ENVIRONMENT_ID must be a canonical UUID when Stage One is enabled');
  }
  const environmentId = env.APP_API_GATEWAY_ENVIRONMENT_ID;
  const hasApps = env.APP_API_STAGE_ONE_APP_ALLOWLIST !== undefined;
  const hasTeams = env.APP_API_KONG_TEAM_ALLOWLIST !== undefined;
  // Preserve the original App-scoped static rollout. An incomplete registry
  // scope or an explicitly empty list must never become unrestricted access.
  const mode = env.APP_API_KONG_MODE ?? (hasApps && !hasTeams ? 'static' : 'registry');
  // The retired worker cannot service static or allowlisted deployments either.
  const availability = env.APP_API_DIRECT_KONG_ENABLED === 'true' &&
    env.APP_API_DIRECT_KONG_ADMIN_ORIGIN === DEV_KONG_ADMIN_ORIGIN ? {} : { controllerUnavailable: true };
  if (mode === 'registry' && !hasApps && !hasTeams) {
    return { environmentId, defaultAccess: true,
      ...(env.APP_API_CATALOG_ACCESS_ENABLED !== undefined && env.APP_API_CATALOG_ACCESS_ENABLED !== 'true' && { catalogAccessDisabled: true }),
      ...(env.APP_API_CATALOG_ENABLED !== undefined && env.APP_API_CATALOG_ENABLED !== 'true' && { catalogDisabled: true }), ...(enabled === 'false' && { disabled: true }),
      ...availability };
  }
  if (enabled === 'false') return null;
  if (mode !== 'static' && mode !== 'registry') throw Error('Invalid APP_API_KONG_MODE');
  function allowlist(name: string) {
    const ids = env[name] ? env[name]!.split(',') : [];
    const scope = new Set(ids);
    if ((mode === 'registry' && !scope.size) || ids.some(id => !UUID.test(id)) || scope.size !== ids.length) {
      throw Error(name + ' must contain distinct canonical UUIDs separated by commas');
    }
    return scope;
  }
  if (mode === 'static' && env.APP_API_STAGE_ONE_APP_ALLOWLIST === undefined) return { environmentId, ...availability };
  const appAllowlist = allowlist('APP_API_STAGE_ONE_APP_ALLOWLIST');
  if (mode === 'static') return { environmentId, ...availability, appAllowlist };
  return { environmentId, ...availability, appAllowlist, teamAllowlist: allowlist('APP_API_KONG_TEAM_ALLOWLIST') };
}

export function registryGatewayHost(appId: string, appCode: string): string {
  if (appId === '3bfbd199-a447-4f56-888a-b5b838211225') return 'qa-app-api.dev.teamclu.cn';
  const label = normalizeAppCode(appCode);
  if (!label) throw Error('Invalid registry App code');
  return label + '.qa-app-api.dev.teamclu.cn';
}
export function stageOneAppAllowed(config: StageOneManagementConfig, appId: string): boolean {
  return config.appAllowlist?.has(appId) ?? config.teamAllowlist === undefined;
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
export function isInternalApiRoute(method: string, path: string): boolean {
  // Keep the literal grammar in sync with kong-route-spec.ts and the transactional SQL.
  return METHODS.has(method) && typeof path === 'string' && /^\/internal\/api\/v1\/[A-Za-z0-9_~-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(path) && !path.split('/').some(s => s === '.' || s === '..');
}
function stageOneInput(body: any): StageOneRouteInput {
  if (!isInternalApiRoute(body.method, body.path)) throw invalid();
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
    const { version, desiredGeneration, appliedGeneration, state, riskCodes, errorCode } = value;
    if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(desiredGeneration) ||
        desiredGeneration < 1 || !Array.isArray(riskCodes)) throw Error();
    const route = { id, targetAppId, ...input, version, desiredGeneration };
    if (state === 'pending' && appliedGeneration === null && errorCode === null &&
        riskCodes.length === 1 && riskCodes[0] === 'publication_pending') {
      return { ...route, state, appliedGeneration: null, riskCodes: ['publication_pending'], errorCode: null };
    }
    if (state === 'failed' && appliedGeneration === null &&
        (errorCode === 'PUBLISH_FAILED' || errorCode === 'ROUTE_NOT_PUBLISHED') &&
        riskCodes.length === 1 && riskCodes[0] === 'publication_failed') {
      return { ...route, state, appliedGeneration: null, riskCodes: ['publication_failed'], errorCode };
    }
    if (!Number.isSafeInteger(appliedGeneration) || appliedGeneration < desiredGeneration ||
        errorCode !== null || riskCodes.length !== 0) throw Error();
    if (state === 'applied' && input.enabled) {
      return { ...route, enabled: true, state, appliedGeneration, riskCodes: [], errorCode: null };
    }
    if (state === 'disabled' && !input.enabled) {
      return { ...route, enabled: false, state, appliedGeneration, riskCodes: [], errorCode: null };
    }
    throw Error();
  } catch { throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable'); }
}
export function stageOnePutReceipt(value: unknown): StageOnePutReceipt {
  const view = stageOneRouteView(value);
  if (view.state !== 'pending') throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable');
  return view;
}
export function stageOneRouteCollection(value: unknown, defaultTarget?: string): StageOneRouteView[] {
  if (!Array.isArray(value) || value.length > 1000) throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable');
  return value.map(row => {
    const route = stageOneRouteView(row);
    if (!defaultTarget) return route;
    const { preparationState, preparationErrorCode, effectiveCallerAppIds: ids } = row;
    const invalidEvidence = () => new ApiError(503, 'unavailable', 'Internal API authorization evidence is unavailable');
    if (route.targetAppId !== defaultTarget || !preparationStates.includes(preparationState) ||
        !Array.isArray(ids) || ids.length > route.callerAppIds.length || new Set(ids).size !== ids.length ||
        ids.some(id => !route.callerAppIds.includes(id))) throw invalidEvidence();
    if (preparationErrorCode !== undefined && preparationErrorCode !== null &&
        preparationErrorCode !== 'caller_failed' && !enrollmentErrorCodes.includes(preparationErrorCode)) throw invalidEvidence();
    const complete = route.enabled && ids.length === route.callerAppIds.length;
    const partial = route.enabled && ids.length > 0 && !complete;
    if ((!route.enabled && ids.length > 0) || complete !== (route.state === 'applied') ||
        complete !== (preparationState === 'ready') || partial !== (preparationState === 'partial') ||
        (route.state === 'failed') !== (preparationState === 'failed') ||
        (route.state === 'disabled') !== (preparationState === 'disabled')) throw invalidEvidence();
    return { ...route, preparationState, effectiveCallerAppIds: ids,
      ...(preparationErrorCode !== undefined && { preparationErrorCode }) };
  });
}
