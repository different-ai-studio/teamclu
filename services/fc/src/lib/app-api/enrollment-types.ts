import { ApiError } from '../http-utils.js';
import { registryGatewayHost, stageOneEnvironment, stageOneUuid, type StageOneManagementConfig } from './stage-one.js';

export type RegistryScope = readonly string[] | 'default';
export type EnrollmentCommand = {
  environmentId: string;
  appId: string;
  role: 'caller' | 'provider';
  idempotencyKey: string;
  scope: RegistryScope;
};
export type EnrollmentAction = EnrollmentCommand & { expectedVersion: number } & (
  { action: 'retry' | 'suspend'; attemptId?: never } |
  { action: 'acknowledge_guard_risk'; role: 'provider'; attemptId: string }
);

export type GuardStatus = 'unverified' | 'probe_passed' | 'verified' | 'risk_accepted';
type CallerState = 'waiting_deploy' | 'ready' | 'failed' | 'suspended';
type ProviderState = CallerState | 'provisioning_key' | 'waiting_projection' | 'verifying';
type EnrollmentRole<State> = {
  version: number;
  state: State;
  revision: 1;
  deployedRevision: 1 | null;
  attemptId: string | null;
  riskCodes: 'guard_unverified'[];
  errorCode: string | null;
  updatedAt: string;
};
export type EnrollmentView = {
  appId: string;
  environmentId: string;
  caller: EnrollmentRole<CallerState> | null;
  provider: (EnrollmentRole<ProviderState> & {
    thumbprint: string | null;
    guardStatus: GuardStatus;
    gatewayHost: string;
  }) | null;
};

const invalid = () => new ApiError(422, 'validation_failed', 'Invalid internal API enrollment');

export function parseEnrollment(raw: Buffer, config: StageOneManagementConfig, appId: string,
  idempotencyKey: string, operation: 'caller' | 'provider' | 'actions'): EnrollmentCommand | EnrollmentAction {
  let body: any;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { throw invalid(); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const environmentId = stageOneEnvironment(body.environmentId, config);
  const registry: RegistryScope | undefined = config.defaultAccess ? 'default' :
    config.teamAllowlist?.size ? [...config.teamAllowlist] : undefined;
  if (!registry) throw invalid();
  const scope = { environmentId, appId, idempotencyKey, scope: registry };
  const count = Object.keys(body).length;
  if (operation !== 'actions') {
    if (count !== 1 || registry === 'default') throw invalid();
    return { ...scope, role: operation };
  }
  const { role, action, expectedVersion } = body;
  if ((role !== 'provider' && role !== 'caller') || !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 1 || expectedVersion > 2147483647) throw invalid();
  if (action === 'acknowledge_guard_risk' && role === 'provider' && count === 5) {
    return { ...scope, role, action, expectedVersion, attemptId: stageOneUuid(body.attemptId) };
  }
  if ((action !== 'retry' && action !== 'suspend') || count !== 4) throw invalid();
  return { ...scope, role, action, expectedVersion };
}

const errorCodes = new Set(['projection_pending', 'projection_timeout', 'origin_unreachable', 'guard_unverified',
  'key_mismatch', 'KEY_CONFLICT', 'KEY_CAPACITY', 'KEY_WRITE_FAILED', 'KEY_UNPROVEN']);
const commonStates = ['waiting_deploy', 'ready', 'failed', 'suspended'];

function roleView(value: any, provider: boolean) {
  const { version, state, revision, deployedRevision, attemptId, riskCodes, errorCode, updatedAt } = value;
  if (!Number.isSafeInteger(version) || version < 1 || revision !== 1 ||
      (deployedRevision !== null && deployedRevision !== 1) ||
      (!commonStates.includes(state) && !(provider && ['provisioning_key', 'waiting_projection', 'verifying'].includes(state))) ||
      !Array.isArray(riskCodes) || riskCodes.some(code => code !== 'guard_unverified') ||
      (errorCode !== null && !errorCodes.has(errorCode)) ||
      typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) throw Error();
  if (attemptId !== null) stageOneUuid(attemptId);
  return { version, state, revision, deployedRevision, attemptId, riskCodes, errorCode, updatedAt };
}

/** Explicit public projection. Never return an RPC object or accept client attestations. */
export function enrollmentView(value: any, appId: string, environmentId: string): EnrollmentView {
  try {
    if (value.appId !== appId || value.environmentId !== environmentId) throw Error();
    const caller = value.caller === null ? null : roleView(value.caller, false);
    if (value.provider === null) return { appId, environmentId, caller, provider: null };
    const { thumbprint, guardStatus, appCode } = value.provider;
    if ((thumbprint !== null && (typeof thumbprint !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(thumbprint))) ||
        !['unverified', 'probe_passed', 'risk_accepted'].includes(guardStatus)) throw Error();
    return { appId, environmentId, caller, provider: {
      ...roleView(value.provider, true), thumbprint, guardStatus, gatewayHost: registryGatewayHost(appId, appCode),
    } };
  } catch {
    throw new ApiError(503, 'unavailable', 'Internal API enrollment unavailable');
  }
}
