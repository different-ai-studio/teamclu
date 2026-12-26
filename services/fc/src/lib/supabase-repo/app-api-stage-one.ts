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
  return {
    async listStageOneRoutes(targetAppId, environmentId) {
      return stageOneRouteCollection(await rpc('app_api_stage_one_list_routes', { p_target_app_id: targetAppId, p_environment_id: environmentId }));
    },
    async putStageOneRoute(targetAppId, routeId, input, expectedVersion, idempotencyKey, environmentId, appAllowlist) {
      return stageOnePutReceipt(await rpc('app_api_stage_one_put_route', {
        p_target_app_id: targetAppId, p_route_id: routeId, p_input: input,
        p_expected_version: expectedVersion, p_idempotency_key: idempotencyKey, p_environment_id: environmentId,
        ...(appAllowlist === undefined ? {} : { p_app_allowlist: appAllowlist }),
      }));
    },
  };
}
