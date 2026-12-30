import { sealedCallerCandidates } from '../app-api/caller-credentials.js';
import { operationView, requestView } from '../app-api/operation-routes.js';
import { ApiError } from '../http-utils.js';
import type { CatalogAccessRepository, OperationAction, RequestAction } from '../repository-contract.js';

const conflicts = new Set([
  'app_api_gateway_retired', 'app_api_version_conflict', 'app_api_idempotency_conflict', 'app_api_ambiguous_environment',
  'app_api_origin_not_passed', 'app_api_binding_required', 'app_api_operation_inactive', 'app_api_route_managed',
  'app_api_removal_blocked', 'app_api_provider_limit', 'app_api_registry_migration_required',
]);

function isRequest(action: OperationAction | RequestAction): action is RequestAction {
  return ['create','list','cancel','inbox','decision'].includes(action);
}

export function makeCatalogAccessRepo({ getCurrentUser, serviceRoleClient }: {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (purpose: string) => Promise<any>;
}): CatalogAccessRepository {
  return {
    async catalogAccess(action, appId, input) {
      let identity;
      try { identity = await getCurrentUser(); } catch { /* Fail closed before privileged access. */ }
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401, 'unauthorized', 'Verified user required');
      try {
        const client = await serviceRoleClient('manage internal API access');
        // Only the transaction may persist the candidate, after validating current admin rights,
        // request ownership, operation generation, deployment scope and idempotency.
        const caller = action === 'grant' || (action === 'decision' && input.approvedOperationIds?.length)
          ? input.callerAppId : undefined;
        const { data, error } = await client.rpc(isRequest(action) ? 'app_api_requests' : 'app_api_operation', {
          p_caller_user_id: actor, p_app_id: appId, p_action: action, p_input: input,
          p_ciphertexts: caller ? await sealedCallerCandidates(client, input.gatewayEnvironmentId, [caller]) : {},
        });
        if (error) throw error;
        return isRequest(action) ? requestView(action, data, appId, input) : operationView(action, data, input.operationId);
      } catch (error) {
        const { code, message } = (error ?? {}) as { code?: string, message?: string };
        if (code === 'PT403') throw new ApiError(403, 'forbidden', 'Internal API authorization denied');
        if (code === 'PT404') throw new ApiError(404, 'not_found', 'Internal API resource not found');
        if (code === 'PT409') throw new ApiError(409, 'conflict', conflicts.has(message) ? message : 'Refresh the access preview');
        if (code === 'PT422') throw new ApiError(422, 'validation_failed', 'Invalid internal API access request');
        throw new ApiError(503, 'unavailable', 'Internal API access management unavailable');
      }
    },
  };
}
