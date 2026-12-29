import { ApiError } from '../http-utils.js';
import type { CatalogRepository } from '../repository-contract.js';

type Dependencies = {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (purpose: string) => Promise<any>;
};

export function makeCatalogRepo({ getCurrentUser, serviceRoleClient }: Dependencies): CatalogRepository {
  return {
    async catalog(action, scope, input) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401, 'unauthorized', 'Verified user required');
      try {
        const client = await serviceRoleClient('manage internal API documents');
        const { data, error } = await client.rpc('app_api_catalog', {
          p_caller_user_id: actor, p_action: action, p_input: input,
          p_team_id: 'teamId' in scope ? scope.teamId : null,
          p_app_id: 'appId' in scope ? scope.appId : null,
        });
        if (error) throw error;
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid RPC result');
        return data;
      } catch (error) {
        const { code, message } = error as { code?: string, message?: string } ?? {};
        if (code === 'PT403') throw new ApiError(403, 'forbidden', 'Catalog permission required');
        if (code === 'PT404') throw new ApiError(404, 'not_found', 'Catalog resource not found');
        if (code === 'PT409') {
          const reasons = new Set(['app_api_idempotency_conflict','app_api_version_conflict','app_api_removal_blocked',
            'app_api_deployment_stale','app_api_ambiguous_environment','app_api_binding_required','app_api_operation_inactive']);
          throw new ApiError(409, 'conflict', reasons.has(message) ? message : 'Refresh the document preview');
        }
        if (code === 'PT422') throw new ApiError(422, 'validation_failed', 'Invalid catalog request or cursor');
        throw new ApiError(503, 'unavailable', 'API catalog unavailable');
      }
    },
  };
}
