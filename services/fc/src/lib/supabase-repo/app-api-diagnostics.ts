import { diagnosticReceipt } from '../app-api/diagnostics.js';
import { ApiError } from '../http-utils.js';
import type { DiagnosticRepository } from '../repository-contract.js';

type Dependencies = { getCurrentUser: () => Promise<any>; serviceRoleClient: (purpose: string) => Promise<any> };

export function makeDiagnosticRepo({ getCurrentUser, serviceRoleClient }: Dependencies): DiagnosticRepository {
  return {
    async diagnoseAccess(appId,operationId,gatewayEnvironmentId) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401,'unauthorized','Verified user required');
      try {
        const db = await serviceRoleClient('diagnose internal API access');
        const { data,error } = await db.rpc('app_api_diagnose', { p_caller_user_id:actor,
          p_app_id:appId, p_operation_id:operationId, p_environment_id:gatewayEnvironmentId });
        if (error) throw error;
        return diagnosticReceipt(data,operationId);
      } catch (e) {
        const code = (e as {code?:string})?.code;
        if (code === 'PT403') throw new ApiError(403,'forbidden','Caller admin required');
        if (code === 'PT404') throw new ApiError(404,'not_found','Operation not found');
        if (code === 'PT409') throw new ApiError(409,'conflict','Ambiguous gateway');
        throw new ApiError(503,'unavailable','Gateway evidence unavailable');
      }
    },
  };
}
