import { ApiError } from '../http-utils.js';
import type {
  EnvironmentApiCaller, EnvironmentApiKeyRotation, EnvironmentApiKeyStatus,
  EnvironmentApiGrantKey as Key, EnvironmentApiGrantReceipt as Receipt, EnvironmentApiGrantRepository,
} from '../repository-contract.js';
import { makeControllerRpc } from '../supabase-repo/app-api-controller.js';
import { readApigConfig } from './apig-controller.js';
import { grantArguments } from './b1-grants.js';
import type { ApiEdgeInput } from './environment-scope.js';
import type { ServiceRpc } from './runtime-types.js';
import { stageOneUuid } from './stage-one.js';

type Identity = () => Promise<{ error?: unknown; data?: { user?: { id?: string } } }>;
const unavailable = () => new ApiError(503, 'unavailable', 'Environment grant service unavailable');

export function grantReceipt(value: unknown): Receipt {
  const { edgeId, status } = value as Receipt;
  switch (status) {
    case 'accepted': case 'pending_deployment': case 'publication_confirmed':
    case 'revoking': case 'denial_verified': case 'revocation_confirmed':
      return { edgeId: stageOneUuid(edgeId), status };
    default: throw unavailable();
  }
}

export function makeB1GrantRepo(
  getCurrentUser: Identity, rpc?: ServiceRpc, env: NodeJS.ProcessEnv = process.env,
): EnvironmentApiGrantRepository {
  async function verifiedUser() {
    const identity = await getCurrentUser().catch(() => null);
    if (identity?.error || !identity?.data?.user?.id) throw new ApiError(401, 'unauthorized', 'Verified user required');
    return identity.data.user.id;
  }

  async function callerKey<T>(caller: EnvironmentApiCaller, run: (call: ServiceRpc, scope: Record<string, string>) => Promise<T>) {
    const user = await verifiedUser();
    try {
      const config = readApigConfig(env);
      if (!config || env.APP_API_APIG_ADMISSION_ENABLED !== 'true') throw unavailable();
      return await run(rpc ?? makeControllerRpc(), {
        p_user: stageOneUuid(user), p_app: stageOneUuid(caller.callerAppId),
        p_env: stageOneUuid(caller.callerAppEnvironmentId), p_gateway: config.gatewayEnvironmentId,
      });
    } catch (error) {
      switch ((error as { code?: string })?.code) {
        case 'PT403': throw new ApiError(403, 'forbidden', 'Caller environment administrator required');
        case 'PT404': throw new ApiError(404, 'not_found', 'Caller credential not found');
        case 'PT409': case '23505': case '40001': case '40P01':
          throw new ApiError(409, 'app_api_context_conflict', 'Caller credential conflict');
        case 'PT422': throw new ApiError(422, 'validation_failed', 'Invalid caller credential request');
        default: throw unavailable();
      }
    }
  }

  async function execute(action: 'get' | 'grant' | 'revoke', key: Key, input?: ApiEdgeInput): Promise<Receipt> {
    const user = await verifiedUser();
    try {
      const args = {
        p_action: action, p_user: stageOneUuid(user), p_target: stageOneUuid(key.targetAppId),
        p_te: stageOneUuid(key.targetAppEnvironmentId), p_edge: stageOneUuid(key.edgeId),
        ...(input ? grantArguments(input, env) : { p_gateway: null, p_input: null, p_secret: null, p_ciphertext: null }),
      };
      const result = await (rpc ?? makeControllerRpc())('app_api_apig_manage', args);
      const receipt = grantReceipt(result);
      if (receipt.edgeId !== key.edgeId || (action === 'revoke' &&
          !['revoking','denial_verified','revocation_confirmed'].includes(receipt.status))) throw unavailable();
      return receipt;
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
    getEnvironmentApiKeyStatus: caller => callerKey(caller, async (call, scope) => {
      const { reservationId, status, affectedEdges } = await call('app_api_apig_key_status', scope) as EnvironmentApiKeyStatus;
      if (!Number.isSafeInteger(affectedEdges) || affectedEdges < 0 ||
          !['available', 'disabling', 'pending_deployment'].includes(status)) throw unavailable();
      return { reservationId: stageOneUuid(reservationId), status, affectedEdges };
    }),
    reauthorizeEnvironmentApiKey: input => callerKey(input, async (call, scope) => {
      const { requestId, status, affectedEdges } = await call('app_api_apig_rotate', {
        ...scope, p_request: stageOneUuid(input.requestId), p_reservation: stageOneUuid(input.reservationId),
      }) as EnvironmentApiKeyRotation;
      if (requestId !== input.requestId || !Number.isSafeInteger(affectedEdges) || affectedEdges < 0 ||
          !['disabling', 'pending_deployment'].includes(status)) throw unavailable();
      return { requestId, status, affectedEdges };
    }),
    prepareEnvironmentApiGrant: (input, edgeId) => execute('grant', { ...input, edgeId }, input),
    getEnvironmentApiGrant: key => execute('get', key),
    revokeEnvironmentApiGrant: key => execute('revoke', key),
  };
}
