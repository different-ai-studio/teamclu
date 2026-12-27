import { sealedCallerCandidate } from '../app-api/caller-credentials.js';
import { enrollmentView } from '../app-api/enrollment-types.js';
import { ApiError } from '../http-utils.js';
import { stageOneRouteCollection, stageOnePutReceipt } from '../app-api/stage-one.js';
import type { StageOneManagementRepository } from '../repository-contract.js';

type Deps = {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (what: string) => Promise<any>;
};
/** The SQL RPC owns current provider-admin, delegation and same-team checks. */
export function makeStageOneManagementRepo({ getCurrentUser, serviceRoleClient }: Deps): StageOneManagementRepository {
  async function rpc(name: string, args: Record<string, unknown>) {
    let identity: any;
    try { identity = await getCurrentUser(); } catch { /* Treat failed verification as unauthenticated. */ }
    if (identity?.error || !identity?.data?.user?.id) throw new ApiError(401, 'unauthorized', 'Verified user required');
    // Resolve the authenticated user BEFORE constructing any privileged client.
    let result: any;
    try {
      const service = await serviceRoleClient('manage internal API authorizations');
      result = await service.rpc(name, { ...args, p_caller_user_id: identity.data.user.id });
      if (result.error) throw result.error;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'PT403') throw new ApiError(403, 'forbidden', 'Internal API authorization denied');
      if (code === 'PT404') throw new ApiError(404, 'not_found', 'App not found');
      if (code === 'PT409') throw new ApiError(409, 'conflict', 'Internal API authorization conflict');
      if (code === 'PT422') throw new ApiError(422, 'validation_failed', 'Invalid internal API authorization input');
      // Do not pass raw RPC messages, details, tokens or secrets to shared error logging.
      throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable');
    }
    return result.data;
  }
  const scope = (appId: string, environmentId: string, teamAllowlist: readonly string[]) => ({
    p_app_id: appId, p_environment_id: environmentId, p_team_allowlist: teamAllowlist,
  });
  return {
    async getEnrollment(appId, environmentId, teams) {
      return enrollmentView(await rpc('app_api_get_enrollment', scope(appId, environmentId, teams)), appId, environmentId);
    },
    async enrollAppRole({ appId, environmentId, teamAllowlist, role, idempotencyKey }) {
      return enrollmentView(await rpc('app_api_enroll_role', {
        ...scope(appId, environmentId, teamAllowlist), p_role: role, p_idempotency_key: idempotencyKey,
        p_ciphertext: role === 'caller' ? sealedCallerCandidate(environmentId, appId) : null, p_provider_limit: 4,
      }), appId, environmentId);
    },
    async applyEnrollmentAction({ appId, environmentId, teamAllowlist, role, idempotencyKey, expectedVersion, action, attemptId }) {
      return enrollmentView(await rpc('app_api_enrollment_action', {
        ...scope(appId, environmentId, teamAllowlist), p_role: role, p_idempotency_key: idempotencyKey,
        p_action: action, p_expected_version: expectedVersion, p_attempt_id: attemptId ?? null,
      }), appId, environmentId);
    },
    async listStageOneRoutes(targetAppId, environmentId, teams) {
      if (teams) return stageOneRouteCollection(await rpc('app_api_registry_list_routes', {
        p_target_app_id: targetAppId, p_environment_id: environmentId, p_team_allowlist: teams,
      }));
      return stageOneRouteCollection(await rpc('app_api_stage_one_list_routes', { p_target_app_id: targetAppId, p_environment_id: environmentId }));
    },
    async putStageOneRoute(targetAppId, routeId, input, expectedVersion, idempotencyKey, environmentId, appAllowlist, teams) {
      return stageOnePutReceipt(await rpc(teams ? 'app_api_registry_put_route' : 'app_api_stage_one_put_route', {
        ...(teams && { p_team_allowlist: teams }),
        p_target_app_id: targetAppId, p_route_id: routeId, p_input: input,
        p_expected_version: expectedVersion, p_idempotency_key: idempotencyKey, p_environment_id: environmentId,
        ...(appAllowlist === undefined ? {} : { p_app_allowlist: appAllowlist }),
      }));
    },
  };
}
