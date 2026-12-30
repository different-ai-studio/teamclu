import { originCandidate } from '../provisioning/environment-secrets.js';
import { admittedApigGateway } from '../app-api/apig-controller.js';
import { ApiError } from '../http-utils.js';
import type { CatalogRepository } from '../repository-contract.js';

type Dependencies = {
  env?: NodeJS.ProcessEnv;
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (purpose: string) => Promise<any>;
};

export function makeCatalogRepo({ getCurrentUser, serviceRoleClient, env = process.env }: Dependencies): CatalogRepository {
  return {
    async catalog(action, scope, input) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401, 'unauthorized', 'Verified user required');
      try {
        const client = await serviceRoleClient('manage internal API documents');
        const write = action === 'draft' || action === 'publish';
        const appEnvironmentId = 'appId' in scope ? scope.appEnvironmentId : undefined;
        let candidate = null;
        if ('appId' in scope && appEnvironmentId !== undefined) {
          const gatewayEnvironmentId = admittedApigGateway(env, appEnvironmentId);
          if (!gatewayEnvironmentId) throw Error();
          input = { ...input, gatewayEnvironmentId };
          if (action === 'draft') candidate = originCandidate({ appId: scope.appId, appEnvironmentId }, env);
        }
        // Discovery resolves each environment's latest publication. Even an
        // unscoped detail or diff must detect ambiguity before returning data.
        const originCatalog = action !== 'validate' || appEnvironmentId !== undefined;
        const { data, error } = await client.rpc(originCatalog ? 'app_api_origin_catalog' : 'app_api_catalog', {
          ...(originCatalog && { p_app_environment_id: appEnvironmentId ?? null, p_candidate: candidate }),
          p_caller_user_id: actor, p_action: action, p_input: input,
          p_team_id: 'teamId' in scope ? scope.teamId : null,
          p_app_id: 'appId' in scope ? scope.appId : null,
        });
        if (error) throw error;
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid RPC result');
        if (write && appEnvironmentId) {
          const { documentId, digest, version, baseVersion } = data;
          return { documentId, digest, version, baseVersion };
        }
        return data;
      } catch (error) {
        const { code, message } = error as { code?: string, message?: string } ?? {};
        if (code === 'PT403') throw new ApiError(403, 'forbidden', 'Catalog permission required');
        if (code === 'PT404') throw new ApiError(404, 'not_found', 'Catalog resource not found');
        if (code === 'PT409') {
          const reasons = new Set(['app_api_gateway_retired','app_api_idempotency_conflict','app_api_version_conflict','app_api_removal_blocked',
            'app_api_deployment_stale','app_api_ambiguous_environment','app_api_binding_required','app_api_operation_inactive','app_api_origin_not_passed']);
          throw new ApiError(409, 'conflict', reasons.has(message) ? message : 'Refresh the document preview');
        }
        if (code === 'PT422') throw new ApiError(422, 'validation_failed', 'Invalid catalog request or cursor');
        throw new ApiError(503, 'unavailable', 'API catalog unavailable');
      }
    },
  };
}
