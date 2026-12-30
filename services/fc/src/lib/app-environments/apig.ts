import { isDeepStrictEqual } from 'node:util';
import { readApigConfig } from '../app-api/apig-controller.js';
import { b1ServingReader } from '../app-api/b1-serving-runtime.js';
import { buildScopedDeployment } from '../app-api/deploy-receipt.js';
import { assertUuid, type ServiceRpc } from '../app-api/runtime-types.js';
import { resolveAppPlatform } from '../app-platform/index.js';
import { verifyFunctionReceipt } from '../provisioning/app-runtime-info.js';
import { isBindingRevision } from './access.js';

type Version = { appId: string; appEnvironmentId: string; qualifier: string };

// An operator pin is only a lookup key. Never infer a version from a release,
// use a mutable alias, or substitute the unqualified function after a miss.
export async function verifyApigDeployment(rpc: ServiceRpc, env: NodeJS.ProcessEnv, shutdown: AbortSignal) {
  if (env.APP_API_APIG_VERSIONS === undefined) return;
  try {
    const config = readApigConfig(env);
    const pins: Version[] = JSON.parse(env.APP_API_APIG_VERSIONS);
    if (!config || !Array.isArray(pins) || pins.length > Object.keys(config.domainIds).length) throw Error();
    const { gatewayEnvironmentId, accountId, region } = config;
    const seen = new Set<string>();
    for (const { appId, appEnvironmentId, qualifier } of pins) {
      assertUuid(appId);
      assertUuid(appEnvironmentId);
      if (
        seen.has(appEnvironmentId) ||
        typeof qualifier !== 'string' ||
        !/^[1-9][0-9]{0,19}$/.test(qualifier) ||
        !Object.hasOwn(config.domainIds, appEnvironmentId + '.' + config.privateSuffix)
      )
        throw Error();
      seen.add(appEnvironmentId);
    }
    const serving = b1ServingReader(rpc, env);
    let failed = false;
    for (const { appId, appEnvironmentId, qualifier } of pins) {
      shutdown.throwIfAborted();
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(12000)]);
      try {
        const scope = { appId, appEnvironmentId, gatewayEnvironmentId };
        const live = await serving(scope, signal);
        if (
          !live?.apigTargets?.includes(gatewayEnvironmentId) ||
          !isBindingRevision(live.apiServingEpoch) ||
          live.region !== region
        )
          throw Error();
        const { deploymentId: attemptId, artifact, target, receipt, teamId, profile } = live;
        const expected = buildScopedDeployment(
          { teamId, appId, appEnvironmentId, attemptId, revision: artifact[1]! },
          live.callers,
          live.providers,
          env,
          live.apigTargets,
          live.originSecret,
        );
        const { platform } = resolveAppPlatform(profile);
        if (platform?.region !== region || !platform.compute.getFunctionVersion) throw Error();
        const name = target.fcFunctionName;
        const actual = (await platform.compute.getFunctionVersion(name, region, qualifier, signal)) as {
          functionArn?: string;
        };
        if (actual?.functionArn !== 'acs:fc:' + region + ':' + accountId + ':functions/' + name) throw Error();
        verifyFunctionReceipt(actual, name, receipt, expected, 'exact-internal-api');
        if (!isDeepStrictEqual(live, await serving(scope, signal))) throw Error();
        signal.throwIfAborted();
        const bindingRevision = JSON.parse(live.snapshotRevision)[3];
        if (
          (await rpc('app_api_apig_verified', {
            p_gateway: gatewayEnvironmentId,
            p_environment: appEnvironmentId,
            p_attempt: attemptId,
            p_qualifier: qualifier,
            p_epoch: live.apiServingEpoch,
            p_binding_revision: bindingRevision,
          })) !== true
        )
          throw Error();
      } catch {
        // An undeployed or stale sibling must not starve the other environments.
        failed = true;
      }
    }
    if (failed) throw Error();
  } catch {
    throw Error('APIG deployment unverified');
  }
}
