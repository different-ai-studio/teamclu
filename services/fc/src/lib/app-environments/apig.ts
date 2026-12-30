import { isDeepStrictEqual } from 'node:util';
import { readApigConfig } from '../app-api/apig-controller.js';
import { b1ServingReader } from '../app-api/b1-serving-runtime.js';
import { buildScopedDeployment } from '../app-api/deploy-receipt.js';
import { assertUuid, type ServiceRpc } from '../app-api/runtime-types.js';
import { resolveAppPlatform } from '../app-platform/index.js';
import { probeOriginHealth, type OriginHealthResult } from '../app-api/origin-health.js';
import { ORIGIN_KEY } from '../app-api/internal-variables.js';
import { infraEnv } from '../app-platform/infra.js';
import { readAppsOriginAuthConfig, usesPrivateFcOrigin } from '../apps-origin-auth.js';
import { verifyApigOriginTrigger, verifyFunctionReceipt } from '../provisioning/app-runtime-info.js';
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
          !live?.apigTargets?.includes(gatewayEnvironmentId) || live.originSecret ||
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

type OriginClaim = {
  appId: string; appEnvironmentId: string; gatewayEnvironmentId: string;
  lease: string; attemptId: string; secretId: string; credentialRevision: number;
};
type Result = OriginHealthResult | { status: 'unknown'; failure: 'binding' | 'trigger' };

/** Consume one event. Idle ticks never probe applications. An expired lease
 * leaves retry to SQL; no worker can revive a superseded deployment. */
export async function runOriginAcceptance(
  rpc: ServiceRpc, env: NodeJS.ProcessEnv, shutdown: AbortSignal,
  adapters = { verify: verifyApigOriginTrigger, probe: probeOriginHealth },
) {
  if (shutdown.aborted || env.APP_API_APIG_ADMISSION_ENABLED !== 'true' || !usesPrivateFcOrigin(env)) return;
  const config = readApigConfig(env);
  if (!config) return;
  const { gatewayEnvironmentId, region, accountId } = config;
  const job = await rpc('app_api_origin_next', { p_gateway: gatewayEnvironmentId, p_seconds: 90 }) as OriginClaim | null;
  if (!job) return;
  const { appId, appEnvironmentId, lease, attemptId, secretId, credentialRevision } = job;
  for (const id of [appId, appEnvironmentId, lease, attemptId, secretId]) assertUuid(id);
  if (job.gatewayEnvironmentId !== gatewayEnvironmentId) return;
  const params = { p_environment: appEnvironmentId, p_lease: lease };
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(75_000)]);
  const current = async () => !signal.aborted && await rpc('app_api_origin_current', params) === true && !signal.aborted;
  const scope = { appId, appEnvironmentId, gatewayEnvironmentId };
  const read = b1ServingReader(rpc, env);
  let result: Result = { status: 'unknown', failure: 'binding' };
  try {
    if (!await current()) return;
    if (!Object.hasOwn(config.domainIds, appEnvironmentId + '.' + config.privateSuffix)) throw Error();
    const live = await read(scope, signal);
    if (!live?.originSecret || live.originGatewayEnvironmentId !== gatewayEnvironmentId ||
        live.deploymentId !== attemptId || live.region !== region || !live.triggerId ||
        live.originSecret.id !== secretId || !Number.isSafeInteger(credentialRevision) ||
        credentialRevision < 1 || live.originSecret.credential_revision !== credentialRevision) throw Error();
    const expected = buildScopedDeployment(
      { teamId: live.teamId, appId, appEnvironmentId, attemptId, revision: live.artifact[1]! },
      live.callers, live.providers, env, live.apigTargets, live.originSecret);
    const same = async () => isDeepStrictEqual(live, await read(scope, signal)) && await current();
    const probe = {
      target: { ...live.target, usesAppCodeDomain: live.usesAppCodeDomain }, appEnvironmentId, region,
      endpoint: live.upstreamOrigin, originKey: expected[ORIGIN_KEY], current, signal, env,
    };
    result = { status: 'unknown', failure: 'trigger' };
    // Reserve only the mutation, after the preflight. An unconfirmed FC
    // write leaves this short fence to expire, independent of check status.
    let writing = false;
    const reserve = async () => {
      if (!await same()) return false;
      writing = await rpc('app_api_origin_writing', params) === true;
      return writing && !signal.aborted;
    };
    const verified = await adapters.verify(live, accountId, expected, signal, async () => {
      const preflight = readAppsOriginAuthConfig(infraEnv(live.profile, env));
      const check = await adapters.probe({ ...probe, preflight });
      if (check.status !== 'passed') {
        result = check;
        throw Error('Origin preflight declined');
      }
      if (!await same()) throw Error('Origin changed');
    }, env, reserve);
    if (!verified.exempt || verified.endpoint !== live.upstreamOrigin || verified.triggerId !== live.triggerId ||
        !await same()) throw Error();
    if (writing && await rpc('app_api_origin_written', params) !== true) throw Error();
    // A JWT-assisted preflight can never count as final acceptance.
    const formal = await adapters.probe(probe);
    if (await same()) result = formal;
  } catch {
    // Never persist provider responses or credential-bearing exception text.
  }
  if (await current()) {
    await rpc('app_api_origin_finish', { ...params, p_status: result.status, p_failure: result.failure });
  }
}
