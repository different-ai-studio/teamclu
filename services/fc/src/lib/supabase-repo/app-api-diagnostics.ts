import { grantReceipt } from '../app-api/b1-runtime.js';
import { isDeepStrictEqual } from 'node:util';
import { projectEntryEvidence } from '../app-api/entry-evidence.js';
import { assertUuid } from '../app-api/runtime-types.js';
import { entryBinding, readEntryRows } from '../app-environments/entry.js';
import { readAppOriginSecurity as defaultReader } from '../provisioning/app-runtime-info.js';
import { diagnosticReceipt } from '../app-api/diagnostics.js';
import { ApiError } from '../http-utils.js';
import type { DiagnosticRepository } from '../repository-contract.js';

const conflict = () => new ApiError(409,'conflict','Entry context changed or ambiguous');
const unavailable = () => new ApiError(503,'unavailable','Entry evidence unavailable');

type Dependencies = { readAppOriginSecurity?: typeof defaultReader; getCurrentUser: () => Promise<any>; serviceRoleClient: (purpose: string) => Promise<any> };

export function makeDiagnosticRepo({ getCurrentUser, serviceRoleClient, readAppOriginSecurity = defaultReader }: Dependencies): DiagnosticRepository {
  return {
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
