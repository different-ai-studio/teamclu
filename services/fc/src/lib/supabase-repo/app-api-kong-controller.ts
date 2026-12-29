import { entryBinding, readEntryRows } from '../app-environments/entry.js';
import { validatePublicKeyMetadata } from '../app-api/public-keys.js';
import { assertUuid, type ServiceRpc } from '../app-api/runtime-types.js';
import { resolveAppFunctionName } from '../apps-function-identity.js';
import { createServiceRoleClient } from '../supabase.js';
import { appFunctionTargetFromRow } from './shared.js';

export function makeKongControllerRpc(): ServiceRpc {
  const client = createServiceRoleClient();
  const deadline = AbortSignal.timeout(5_000);
  return async (name, args) => {
    const { data, error } = await client.rpc(name, args).abortSignal(deadline);
    if (error) {
      const failure=Error('Kong controller RPC failed');
      if(['40001','55P03','40P01'].includes(error.code))throw Object.assign(failure,{code:error.code});
      throw failure;
    }
    return data;
  };
}

/** A restarted controller can refresh an existing route without replaying a publication or opening caller secrets. */
export async function readDirectKongDeployment(
  environmentId: string, appId: string, callerId: string, signal: AbortSignal,
  client = createServiceRoleClient(),
  expected?: {appRevision:string; functionName:string; appCode:string},
) {
  const route = await client.from('app_api_stage_one_routes')
    .select('team_id, app_api_stage_one_route_callers!inner(caller_app_id)')
    .eq('environment_id', environmentId).eq('target_app_id', appId).eq('enabled', true)
    .eq('app_api_stage_one_route_callers.caller_app_id', callerId).limit(1).abortSignal(signal).maybeSingle();
  if (route.error) throw Error('Kong grant lookup unavailable');
  if (!route.data) return null;
  const teamId = route.data.team_id;
  assertUuid(teamId);
  const [live, signing] = await Promise.all([
    readEntryRows(client,
      'id, slug, app_code, function_naming_mode, infra_profile, fc_region, fc_function_name, fc_endpoint, deployed_revision, app_links!inner(team_id)',
      q => q.eq('id', appId).eq('app_links.team_id', teamId).eq('fc_status', 'live').is('deploy_token', null)
        .abortSignal(signal).single()),
    client.from('app_api_signing_keys')
      .select('key_id, public_key_pem, revision, deployed_attempt_id, deployed_revision, deployed_app_revision')
      .eq('environment_id', environmentId).eq('app_id', appId).eq('team_id', teamId)
      .abortSignal(signal).single(),
  ]);
  const app = live.data, binding = signing.data;
  if (live.error || signing.error || !app || !binding || app.id !== appId ||
      !app.deployed_revision || binding.deployed_app_revision !== app.deployed_revision ||
      binding.deployed_revision !== 1 || (app.fc_region != null && app.fc_region !== 'cn-hangzhou') ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(app.fc_function_name ?? '')) throw Error('Kong deployment unavailable');
  if (expected && (app.deployed_revision!==expected.appRevision || app.fc_function_name!==expected.functionName ||
      app.app_code!==expected.appCode)) throw Error('Registry deployment mismatch');
  assertUuid(binding.deployed_attempt_id);
  // environmentId belongs to the gateway. Only the app's fixed binding selects the FC name.
  const target = { ...appFunctionTargetFromRow({ ...app, environment_code: entryBinding(app).environmentCode }), slug: app.slug, fcFunctionName: app.fc_function_name };
  if (resolveAppFunctionName(target) !== app.fc_function_name) throw Error('Invalid Kong function');
  const key = { environmentId, teamId, appId, keyId: binding.key_id, revision: binding.revision, publicKeyPem: binding.public_key_pem };
  const { thumbprint } = validatePublicKeyMetadata(key);
  const receipt = await client.from('app_api_stage_one_deploy_receipts')
    .select('function_name, app_revision, build_revision, signing_key_id, signing_key_revision, public_key_thumbprint')
    .eq('environment_id', environmentId).eq('app_id', appId).eq('team_id', teamId)
    .eq('attempt_id', binding.deployed_attempt_id).abortSignal(signal).single();
  const row = receipt.data;
  if (receipt.error || !row || row.function_name !== app.fc_function_name ||
      row.app_revision !== app.deployed_revision || row.build_revision !== app.deployed_revision ||
      row.signing_key_id !== key.keyId || row.signing_key_revision !== key.revision ||
      row.public_key_thumbprint !== thumbprint) throw Error('Kong deployment receipt unavailable');
  return { key, target, attemptId: binding.deployed_attempt_id, endpoint: app.fc_endpoint, profile: app.infra_profile };
}

/** One transaction per RPC. Never hold an environment lock while contacting the gateway. */
export function scopedControllerRepository(rpc: ServiceRpc, gateway: string, generation: string) {
  const scope = {p_gateway:gateway,p_generation:generation};
  return {
    manifest: () => rpc('app_api_scoped_manifest',scope),
    async record(a: import('../app-api/scoped-projection.js').ScopedAttempt) {
      for (const side of ['caller','provider'] as const) {
        const prefix = side==='caller' ? 'caller' : 'target';
        const evidence = {deploymentId:a[`${prefix}DeploymentId`],artifact:a[`${prefix}Artifact`],
          identity:a[`${side}Identity`],epoch:a[`${prefix}Epoch`]};
        if (await rpc('app_api_observe_scoped_deployment',{
          p_request:a.requestId,p_side:side,p_evidence:evidence,
        })!==true) throw Error('Deployment observation rejected');
      }
    },
    finish(job:string,lease:string,hash:string,routes:unknown[],confirmations:readonly {
      requestId:string; observedAt:string; probe:boolean;
    }[]) {
      const args = {...scope,p_job:job,p_lease:lease,p_hash:hash,p_routes:routes,p_confirmations:confirmations};
      const submit = () => rpc('app_api_finish_scoped_projection',args);
      // A transport failure may hide a successful commit. Replay the exact receipt once.
      return submit().catch(submit);
    },
  };
}
