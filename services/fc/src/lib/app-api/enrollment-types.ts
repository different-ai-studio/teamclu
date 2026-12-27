import { ApiError } from '../http-utils.js';
import { stageOneEnvironment, stageOneUuid, type StageOneManagementConfig } from './stage-one.js';

export type EnrollmentCommand = {
  environmentId: string;
  appId: string;
  role: 'caller' | 'provider';
  idempotencyKey: string;
  teamAllowlist: readonly string[];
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
  if (!body || typeof body !== 'object' || Array.isArray(body) || !config.teamAllowlist?.size) throw invalid();
  const environmentId = stageOneEnvironment(body.environmentId, config);
  const scope = { environmentId, appId, idempotencyKey, teamAllowlist: [...config.teamAllowlist] };
  const count = Object.keys(body).length;
  if (operation !== 'actions') {
    if (count !== 1) throw invalid();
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
