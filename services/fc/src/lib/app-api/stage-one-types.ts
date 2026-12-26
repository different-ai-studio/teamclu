import type { ApprovedKongSnapshot } from './kong-publisher.js';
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
export type StageOneRouteView = StageOnePutReceipt | (StageOneRoute & (
  | { state: 'failed'; appliedGeneration: null; riskCodes: ['publication_failed']; errorCode: 'PUBLISH_FAILED' | 'ROUTE_NOT_PUBLISHED' }
  | { state: 'applied'; enabled: true; appliedGeneration: number; riskCodes: []; errorCode: null }
  | { state: 'disabled'; enabled: false; appliedGeneration: number; riskCodes: []; errorCode: null }
));
/** Service-only snapshot carries credentials. Never use as a business DTO. */
export type StageOneSnapshot = ApprovedKongSnapshot;
