/** Public management input and publication status. */
export type StageOneRouteInput = {
  method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'|'OPTIONS';
  path: string; callerAppIds: string[]; enabled: boolean;
};
type StageOneRoute = StageOneRouteInput & {
  id: string; targetAppId: string; version: number; desiredGeneration: number;
};
export type StageOnePutReceipt = StageOneRoute & {
  state: 'pending'; appliedGeneration: null; riskCodes: ['publication_pending']; errorCode: null;
};
export const preparationStates = [
  'waiting_key', 'waiting_deploy', 'verifying', 'publishing', 'failed', 'suspended', 'partial', 'ready', 'disabled',
] as const;
export const enrollmentErrorCodes = [
  'projection_pending', 'projection_timeout', 'origin_unreachable', 'guard_unverified',
  'key_mismatch', 'KEY_CONFLICT', 'KEY_CAPACITY', 'KEY_WRITE_FAILED', 'KEY_UNPROVEN',
] as const;
type PreparationEvidence = {
  preparationErrorCode?: typeof enrollmentErrorCodes[number] | 'caller_failed' | null;
  effectiveCallerAppIds: string[];
  preparationState: typeof preparationStates[number];
};
type Publication = StageOnePutReceipt | (StageOneRoute & (
  | { state: 'failed'; appliedGeneration: null; riskCodes: ['publication_failed']; errorCode: 'PUBLISH_FAILED' | 'ROUTE_NOT_PUBLISHED' }
  | { state: 'applied'; enabled: true; appliedGeneration: number; riskCodes: []; errorCode: null }
  | { state: 'disabled'; enabled: false; appliedGeneration: number; riskCodes: []; errorCode: null }
));
export type StageOneRouteView = Publication &
  (PreparationEvidence | { effectiveCallerAppIds?: never; preparationState?: never; preparationErrorCode?: never });
