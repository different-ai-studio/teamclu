import { grantReceipt } from '../app-api/b1-runtime.js';
import { isDeepStrictEqual } from 'node:util';
import { projectEntryEvidence } from '../app-api/entry-evidence.js';
import { assertUuid } from '../app-api/runtime-types.js';
import { entryBinding, readEntryRows } from '../app-environments/entry.js';
import { readAppOriginSecurity as defaultReader } from '../provisioning/app-runtime-info.js';
import { diagnosticReceipt } from '../app-api/diagnostics.js';
import { ApiError } from '../http-utils.js';
import { admittedApigGateway } from '../app-api/apig-controller.js';
import { resetOriginKey } from '../provisioning/environment-secrets.js';
import type { DiagnosticRepository, EnvironmentApiOrigin } from '../repository-contract.js';

const conflict = () => new ApiError(409,'conflict','Entry context changed or ambiguous');
const unavailable = () => new ApiError(503,'unavailable','Entry evidence unavailable');

function originReceipt(data): EnvironmentApiOrigin {
  const { revision, deploymentId, status, checkedAt, failure } = data;
  if (deploymentId !== null) assertUuid(deploymentId);
  if ((revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) ||
      !['unconfigured','pending_deployment','pending','passed','failed','unknown'].includes(status) ||
      (revision === null) !== (status === 'unconfigured') ||
      (deploymentId === null) !== ['unconfigured','pending_deployment'].includes(status) ||
      ![null,'binding','trigger','public','missing','wrong','positive','unavailable'].includes(failure) ||
      (checkedAt !== null && (typeof checkedAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(checkedAt) ||
        !Number.isFinite(Date.parse(checkedAt))))) throw unavailable();
  return { revision, deploymentId, status, checkedAt, failure };
}

type Dependencies = { env?: NodeJS.ProcessEnv; readAppOriginSecurity?: typeof defaultReader; getCurrentUser: () => Promise<any>; serviceRoleClient: (purpose: string) => Promise<any> };

export function makeDiagnosticRepo({ getCurrentUser, serviceRoleClient, readAppOriginSecurity = defaultReader, env = process.env }: Dependencies): DiagnosticRepository {
  async function origin(scope: { appId: string; appEnvironmentId: string }, action: 'status' | 'recheck' | 'reset') {
    const identity = await getCurrentUser().catch(() => null);
    const userId = identity?.data?.user?.id;
    if (!userId || identity.error) throw new ApiError(401, 'unauthorized', 'Verified user required');
    try {
      // Closed admission still checks the administrator before revealing the conflict.
      const admitted = action === 'status' || !!admittedApigGateway(env, scope.appEnvironmentId);
      const db = await serviceRoleClient('manage internal API origin');
      const { data, error } = await db.rpc('app_api_origin_status', {
        p_app: scope.appId, p_environment: scope.appEnvironmentId, p_user: userId,
        p_action: admitted && action === 'recheck' ? 'recheck' : 'status',
      });
      if (error) throw error;
      return { db, userId, admitted, receipt: originReceipt(data) };
    } catch (error) {
      switch ((error as { code?: string })?.code) {
        case 'PT403': throw new ApiError(403, 'forbidden', 'Target environment administrator required');
        case 'PT404': throw new ApiError(404, 'not_found', 'Environment not found');
        case 'PT409': case '40001': case '40P01': throw conflict();
        default: throw unavailable();
      }
    }
  }
  return {
    async environmentApiOrigin(scope, action) {
      const { admitted, receipt } = await origin(scope, action);
      if (!admitted) throw conflict();
      return receipt;
    },
    async resetEnvironmentApiOrigin(scope, expectedRevision) {
      const { db, userId, admitted, receipt } = await origin(scope, 'reset');
      if (!admitted || receipt.revision === null) throw conflict();
      // SQL rechecks the actor and original CAS under lock, including lost-response retries.
      return resetOriginKey(db, { ...scope, userId, expectedRevision }, env);
    },
    async diagnoseEnvironmentApiGrant(input) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401, 'unauthorized', 'Verified user required');
      try {
        const db = await serviceRoleClient('check internal API environment grant');
        const { data, error } = await db.rpc('app_api_apig_diagnose', {
          p_user: actor, p_target: input.targetAppId, p_te: input.targetAppEnvironmentId,
          p_caller: input.callerAppId, p_ce: input.callerAppEnvironmentId, p_op: input.operationId,
        });
        if (error) throw error;
        return { grant: data.grant === null ? null : grantReceipt(data.grant) };
      } catch (error) {
        switch ((error as { code?: string })?.code) {
          case 'PT403': throw new ApiError(403, 'forbidden', 'Target environment administrator required');
          case 'PT404': throw new ApiError(404, 'not_found', 'Environment pair or operation not found');
          case 'PT409': case '40001': case '40P01':
            throw new ApiError(409, 'app_api_context_conflict', 'Environment grant conflict');
          default: throw new ApiError(503, 'unavailable', 'Environment grant evidence unavailable');
        }
      }
    },
    async readEntryEvidence(appId, gatewayEnvironmentId) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401,'unauthorized','Verified user required');
      try {
        const db = await serviceRoleClient('read internal API entry configuration');
        async function snapshot() {
          const { data, error } = await db.rpc('app_api_entry_evidence', {
            p_caller_user_id: actor, p_app_id: appId, p_environment_id: gatewayEnvironmentId,
          });
          if (error) {
            if (error.code === 'PT403') throw new ApiError(403,'forbidden','Provider admin required');
            if (error.code === 'PT404') throw new ApiError(404,'not_found','App not found');
            if (error.code === 'PT409') throw conflict();
            throw unavailable();
          }
          assertUuid(data.teamId);
          if (data.appEnvironmentId !== null) assertUuid(data.appEnvironmentId);
          if (typeof data.version !== 'string' || !data.version ||
              ![true,false,null].includes(data.namespaceReserved) ||
              ![null,'probe_passed','unverified','risk_accepted'].includes(data.guardStatus)) throw unavailable();
          return data;
        }
        async function target(teamId: string, appEnvironmentId: string | null) {
          const result = await readEntryRows(db,
            'id, slug, app_code, function_naming_mode, infra_profile, fc_region, fc_function_name, fc_endpoint, fc_status, deployed_revision',
            q => q.eq('id',appId).eq('team_id',teamId).maybeSingle());
          if (result.error) throw unavailable();
          const row = result.data;
          if (!row || row.id !== appId || row.multi_environment_enabled_at) throw conflict();
          const binding = entryBinding(row);
          if ((binding.environmentId ?? null) !== appEnvironmentId) throw conflict();
          return {...row, environment_code:binding.environmentCode};
        }
        // Never hold database locks across cloud management calls. Check permissions
        // last as well, even when the provider operation failed or timed out.
        const before = await snapshot();
        const app = await target(before.teamId, before.appEnvironmentId);
        let origin;
        if (app.fc_status === 'live' && app.fc_function_name && app.fc_endpoint) {
          const signal = AbortSignal.timeout(5000);
          try {
            origin = await readAppOriginSecurity(app, undefined, signal);
            if (signal.aborted) origin = undefined;
          } catch { origin = undefined; }
        }
        const current = await target(before.teamId, before.appEnvironmentId);
        const after = await snapshot();
        if (!isDeepStrictEqual(before, after) || !isDeepStrictEqual(app, current)) throw conflict();
        return projectEntryEvidence(after, origin);
      } catch (error) {
        if (error instanceof ApiError && ['forbidden','not_found','conflict'].includes(error.code)) throw error;
        throw unavailable();
      }
    },
    async diagnoseAccess(appId,operationId,gatewayEnvironmentId) {
      const identity = await getCurrentUser().catch(() => null);
      const actor = identity?.data?.user?.id;
      if (!actor || identity.error) throw new ApiError(401,'unauthorized','Verified user required');
      try {
        const db = await serviceRoleClient('diagnose internal API access');
        const { data,error } = await db.rpc('app_api_diagnose_single', { p_caller_user_id:actor,
          p_app_id:appId, p_operation_id:operationId, p_environment_id:gatewayEnvironmentId });
        if (error) throw error;
        return diagnosticReceipt(data,operationId);
      } catch (e) {
        const code = (e as {code?:string})?.code;
        if (code === 'PT403') throw new ApiError(403,'forbidden','Caller admin required');
        if (code === 'PT404') throw new ApiError(404,'not_found','Operation not found');
        if (code === 'PT409') throw new ApiError(409,'conflict','Explicit environments required or ambiguous gateway');
        throw new ApiError(503,'unavailable','Gateway evidence unavailable');
      }
    },
  };
}
