import type { ApprovedKongSnapshot } from './kong-publisher.js';
/** Future business DTOs only. No management routes are registered by this foundation. */
export type StageOneRouteInput = {
  method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'|'OPTIONS';
  path: string; callerAppIds: string[]; enabled: boolean;
};
export type StageOneRouteView = StageOneRouteInput & {
  id: string; targetAppId: string; version: number; desiredGeneration: number;
  appliedGeneration: number|null;
  state: 'disabled'|'waiting_caller_deploy'|'waiting_provider_deploy'|'waiting_keys'|'pending'|'applying'|'applied'|'failed';
  riskCodes: string[]; errorCode: string|null;
};
/** Service-only snapshot carries credentials. Never use as a business DTO. */
export type StageOneSnapshot = ApprovedKongSnapshot;
