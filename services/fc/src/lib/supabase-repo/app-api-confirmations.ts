import { sealedCallerCandidates } from '../app-api/caller-credentials.js';
import { stageOneUuid } from '../app-api/stage-one.js';
import { ApiError } from '../http-utils.js';
import type { ConfirmationRepository } from '../repository-contract.js';

type Dependencies = { getCurrentUser: () => Promise<any>; serviceRoleClient: (purpose: string) => Promise<any> };

function project(row: any, teamId: string, actor: string, input: Record<string, unknown>, detail: boolean) {
  const { id, appId, action, status, expiresAt } = row;
  if (row.teamId !== teamId || (input.id && id !== input.id) || (input.appId && input.appId !== appId) ||
      (input.action && input.action !== action) ||
      !['pending','approved','rejected','expired'].includes(status) || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error('Invalid confirmation receipt');
  }
  const receipt = { id: stageOneUuid(id), teamId, appId: stageOneUuid(appId), action, status, expiresAt };
  if (!detail) return receipt;
  if (row.reviewerUserId !== actor || row.agentUserId === actor || row.gatewayEnvironmentId !== input.gatewayEnvironmentId ||
      !/^[a-f0-9]{64}$/.test(row.digest) || !row.input || !row.preview) throw new Error('Invalid review scope');
  if (input.digest && input.digest !== row.digest) throw new ApiError(409,'conflict','Refresh the proposal');
  return { ...receipt, reviewerUserId: actor, agentUserId: stageOneUuid(row.agentUserId),
    gatewayEnvironmentId: row.gatewayEnvironmentId, digest: row.digest, input: row.input, preview: row.preview };
}

export function makeConfirmationRepo({ getCurrentUser, serviceRoleClient }: Dependencies): ConfirmationRepository {
  return {
    async confirmation(action,teamId,input,controllerUnavailable) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401,'unauthorized','Verified user required');
      try {
        const db = await serviceRoleClient('review internal API changes');
        const rpc = async (verb, values, ciphertexts = {}) => {
          const result = await db.rpc('app_api_confirmations', { p_caller_user_id: actor, p_team_id: teamId,
            p_action: verb, p_input: values, p_ciphertexts: ciphertexts });
          if (result.error) throw result.error;
          return result.data;
        };
        let candidates = {};
        if (action === 'approve') {
          const { id, gatewayEnvironmentId } = input;
          const row = await rpc('get',{ id, gatewayEnvironmentId });
          project(row,teamId,actor,input,true);
          // Never use the caller or grant set from the reviewer's HTTP body.
          // SQL locks, checks the digest and revalidates the full proposal on consumption.
          if (row.status === 'pending' && (row.action === 'grant' ||
              (row.action === 'decision' && row.input.approvedOperationIds?.length))) {
            if (controllerUnavailable) throw new ApiError(503,'unavailable','Internal API controller is unavailable');
            const caller = stageOneUuid(row.input.callerAppId);
            candidates = await sealedCallerCandidates(db, stageOneUuid(gatewayEnvironmentId), [caller]);
          }
        }
        const data = await rpc(action,input,candidates);
        if (action === 'list') return { items: data.items.map(row => project(row,teamId,actor,input,true)) };
        return project(data,teamId,actor,input,action !== 'status' && action !== 'propose');
      } catch (e) {
        if (e instanceof ApiError) throw e;
        const {code, message} = (e ?? {}) as {code?:string, message?:unknown};
        if (code === 'PT403') throw new ApiError(403,'forbidden','Proposal access denied');
        if (code === 'PT404') throw new ApiError(404,'not_found','Proposal not found');
        if (code === 'PT409' && message === 'app_api_provider_limit' && action === 'approve') {
          throw new ApiError(409,'conflict','app_api_provider_limit');
        }
        if (code === 'PT409' && message === 'app_api_gateway_retired') {
          throw new ApiError(409,'conflict','app_api_gateway_retired');
        }
        if (code === 'PT409') throw new ApiError(409,'conflict','Proposal expired or state changed. Refresh before continuing.');
        if (code === 'PT422') throw new ApiError(422,'validation_failed','Invalid proposal');
        throw new ApiError(503,'unavailable','Proposal storage unavailable');
      }
    },
  };
}
