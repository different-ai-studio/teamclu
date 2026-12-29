import { ApiError } from '../http-utils.js';
import type {
  EnvironmentApiGrantKey as Key, EnvironmentApiGrantReceipt as Receipt, EnvironmentApiGrantRepository,
} from '../repository-contract.js';
import { makeControllerRpc } from '../supabase-repo/app-api-controller.js';
import { grantArguments } from './b1-grants.js';
import type { ApiEdgeInput } from './environment-scope.js';
import type { ServiceRpc } from './runtime-types.js';
import { stageOneUuid } from './stage-one.js';

type Identity = () => Promise<{ error?: unknown; data?: { user?: { id?: string } } }>;
const unavailable = () => new ApiError(503, 'unavailable', 'Environment grant service unavailable');

export function makeB1GrantRepo(
  getCurrentUser: Identity, rpc?: ServiceRpc, env: NodeJS.ProcessEnv = process.env,
): EnvironmentApiGrantRepository {
  async function execute(action: 'get' | 'grant' | 'revoke', key: Key, input?: ApiEdgeInput): Promise<Receipt> {
    const identity = await getCurrentUser().catch(() => null);
    if (identity?.error || !identity?.data?.user?.id) throw new ApiError(401, 'unauthorized', 'Verified user required');
    try {
      const args = {
        p_action: action, p_user: stageOneUuid(identity.data.user.id), p_target: stageOneUuid(key.targetAppId),
        p_te: stageOneUuid(key.targetAppEnvironmentId), p_edge: stageOneUuid(key.edgeId),
        ...(input ? grantArguments(input, env) : { p_gateway: null, p_input: null, p_secret: null, p_ciphertext: null }),
      };
      const { edgeId, status } = await (rpc ?? makeControllerRpc())('app_api_apig_manage', args) as Receipt;
      if (edgeId !== key.edgeId) throw unavailable();
      switch (status) {
        case 'accepted': case 'pending_deployment': case 'publication_confirmed':
          if (action === 'revoke') throw unavailable();
          return { edgeId, status };
        case 'revoking': case 'denial_verified': case 'revocation_confirmed':
          return { edgeId, status };
        default: throw unavailable();
      }
    } catch (error) {
      switch ((error as { code?: string })?.code) {
        case 'PT403': throw new ApiError(403, 'forbidden', 'Target environment administrator required');
        case 'PT404': throw new ApiError(404, 'not_found', 'Environment grant not found');
        case 'PT409': case '23505': case '40001': case '40P01':
          throw new ApiError(409, 'app_api_context_conflict', 'Environment grant conflict');
        case 'PT422': throw new ApiError(422, 'validation_failed', 'Invalid environment grant');
        default: throw unavailable();
      }
    }
  }
  return {
    prepareEnvironmentApiGrant: (input, edgeId) => execute('grant', { ...input, edgeId }, input),
    getEnvironmentApiGrant: key => execute('get', key),
    revokeEnvironmentApiGrant: key => execute('revoke', key),
  };
}
