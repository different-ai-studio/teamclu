import { sealedCallerCandidates } from '../app-api/caller-credentials.js';
import { enrollmentView, type RegistryScope } from '../app-api/enrollment-types.js';
import { ApiError } from '../http-utils.js';
import { stageOneRouteCollection, stageOnePutReceipt } from '../app-api/stage-one.js';
import type { StageOneManagementRepository } from '../repository-contract.js';

type Deps = {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (what: string) => Promise<any>;
};
/** The SQL RPC owns current provider-admin, delegation and same-team checks. */
export function makeStageOneManagementRepo({ getCurrentUser, serviceRoleClient }: Deps): StageOneManagementRepository {
  async function rpc(name: string, args: Record<string, unknown>, candidates?: (service: any) => Promise<Record<string, unknown>>) {
    let identity: any;
    try { identity = await getCurrentUser(); } catch { /* Treat failed verification as unauthenticated. */ }
    if (identity?.error || !identity?.data?.user?.id) throw new ApiError(401, 'unauthorized', 'Verified user required');
    // Resolve the authenticated user BEFORE constructing any privileged client.
    let result: any;
    try {
      const service = await serviceRoleClient('manage internal API authorizations');
      result = await service.rpc(name, { ...args, p_caller_user_id: identity.data.user.id,
        ...await candidates?.(service) });
      if (result.error) throw result.error;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'PT403') throw new ApiError(403, 'forbidden', 'Internal API authorization denied');
      if (code === 'PT404') throw new ApiError(404, 'not_found', 'App not found');
      if (name === 'app_api_default_put_route' && code === 'PT409' &&
          (error as { message?: unknown }).message === 'app_api_provider_limit') {
        console.error('[fc] Internal API provider capacity reached');
        throw new ApiError(409, 'conflict', 'Internal API provider capacity reached');
      }
      if (code === 'PT409' && (error as { message?: unknown }).message === 'app_api_route_managed') {
        throw new ApiError(409, 'conflict', 'app_api_route_managed');
      }
      if (code === 'PT409') throw new ApiError(409, 'conflict', 'Internal API authorization conflict');
      if (code === 'PT422') throw new ApiError(422, 'validation_failed', 'Invalid internal API authorization input');
      // Do not pass raw RPC messages, details, tokens or secrets to shared error logging.
      throw new ApiError(503, 'unavailable', 'Internal API authorization storage is unavailable');
    }
    return result.data;
  }
  const scope = (appId: string, environmentId: string, registry: RegistryScope) => ({
    p_app_id: appId, p_environment_id: environmentId, ...(registry !== 'default' && { p_team_allowlist: registry }),
  });
  return {
    async getEnrollment(appId, environmentId, registry) {
      return enrollmentView(await rpc(registry === 'default' ? 'app_api_default_get_enrollment' : 'app_api_get_enrollment', scope(appId, environmentId, registry)), appId, environmentId);
    },
    async enrollAppRole({ appId, environmentId, scope: registry, role, idempotencyKey }) {
      if (registry === 'default') throw new ApiError(404, 'not_found', 'Manual enrollment is unavailable');
      return enrollmentView(await rpc('app_api_enroll_role', {
        ...scope(appId, environmentId, registry), p_role: role, p_idempotency_key: idempotencyKey,
        p_provider_limit: 4,
      }, async service => ({
        // Explicit null preserves PostgREST argument resolution. SQL checks
        // access first and fences legacy issuance when the V2 candidate is absent.
        p_ciphertext: role === 'caller'
          ? (await sealedCallerCandidates(service, environmentId, [appId]))[appId] ?? null
          : null,
      })), appId, environmentId);
    },
    async applyEnrollmentAction({ appId, environmentId, scope: registry, role, idempotencyKey, expectedVersion, action, attemptId }) {
      return enrollmentView(await rpc(registry === 'default' ? 'app_api_default_enrollment_action' : 'app_api_enrollment_action', {
        ...scope(appId, environmentId, registry), p_role: role, p_idempotency_key: idempotencyKey,
        p_action: action, p_expected_version: expectedVersion, p_attempt_id: attemptId ?? null,
      }), appId, environmentId);
    },
    async listStageOneRoutes(targetAppId, environmentId, registry) {
      if (registry === 'default') return stageOneRouteCollection(await rpc('app_api_default_list_routes', {
        p_target_app_id: targetAppId, p_environment_id: environmentId,
      }), targetAppId);
      if (registry) return stageOneRouteCollection(await rpc('app_api_registry_list_routes', {
        p_target_app_id: targetAppId, p_environment_id: environmentId, p_team_allowlist: registry,
      }));
      return stageOneRouteCollection(await rpc('app_api_stage_one_list_routes', { p_target_app_id: targetAppId, p_environment_id: environmentId }));
    },
    async putStageOneRoute(targetAppId, routeId, input, expectedVersion, idempotencyKey, environmentId, appAllowlist, registry) {
      const fields = {
        p_target_app_id: targetAppId, p_route_id: routeId, p_input: input,
        p_expected_version: expectedVersion, p_idempotency_key: idempotencyKey, p_environment_id: environmentId,
      };
      if (registry === 'default') {
        // Generate after authentication. Only SQL can persist a missing identity
        // after checking current ownership, version and idempotency under lock.
        return stageOnePutReceipt(await rpc('app_api_default_put_route', fields, async service => ({
          p_ciphertexts: await sealedCallerCandidates(service, environmentId, input.enabled ? input.callerAppIds : []),
        })));
      }
      return stageOnePutReceipt(await rpc(registry ? 'app_api_registry_put_route' : 'app_api_stage_one_put_route', {
        ...fields,
        ...(registry && { p_team_allowlist: registry }),
        ...(appAllowlist === undefined ? {} : { p_app_allowlist: appAllowlist }),
      }));
    },
  };
}
