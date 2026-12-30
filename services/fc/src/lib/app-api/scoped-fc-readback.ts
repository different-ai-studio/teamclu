import { ORIGIN_KEY } from './internal-variables.js';
import { isDeepStrictEqual } from 'node:util';
import type { FunctionDeployEvidence, InfraProfile } from '../app-platform/index.js';
import { isBindingRevision } from '../app-environments/access.js';
import { privateFcTriggerUrl, type OriginAuthConfig, type OriginTarget } from '../apps-origin-auth.js';
import { validateAppOrigin, verifyPrivateDeployment } from '../provisioning/app-runtime-info.js';
import { buildScopedDeployment } from './deploy-receipt.js';
import { assertUuid } from './runtime-types.js';
import type { DeploymentReadback, Scope } from './scoped-observer.js';

/** Independent serving registry only. The receipt and complete deployed credential
 * set must be from the same immutable deployment, never the desired manifest. */
export type ServingBinding = Omit<DeploymentReadback, 'variables' | 'upstreamOrigin'> & {
  state: 'serving';
  initial: boolean;
  triggerId?: string;
  upstreamOrigin: string;
  region: 'cn-hangzhou';
  profile: InfraProfile;
  target: OriginTarget & { fcFunctionName: string };
  receipt: FunctionDeployEvidence;
  apigTargets?: string[];
  originGatewayEnvironmentId?: string;
  usesAppCodeDomain?: boolean;
  originSecret?: Parameters<typeof buildScopedDeployment>[5];
  apiServingEpoch?: string;
  callers: Parameters<typeof buildScopedDeployment>[1];
  providers: Parameters<typeof buildScopedDeployment>[2];
};

export function createScopedFcReadback(
  serving: (scope: Scope, signal: AbortSignal) => Promise<ServingBinding | null>,
  env = process.env,
  originConfig?: (profile: InfraProfile) => OriginAuthConfig,
) {
  return async (scope: Scope, signal: AbortSignal): Promise<DeploymentReadback> => {
    try {
      signal.throwIfAborted();
      const { appId, appEnvironmentId, gatewayEnvironmentId } = scope;
      for (const id of [appId, appEnvironmentId, gatewayEnvironmentId]) assertUuid(id);
      const lookup = () => serving({ appId, appEnvironmentId, gatewayEnvironmentId }, signal);
      const live = structuredClone(await lookup());
      if (!live) throw Error();
      const {
        teamId,
        deploymentId,
        snapshotRevision,
        artifact,
        upstreamOrigin,
        target,
        region,
        profile,
        receipt,
      } = live;
      const [, , , bindingRevision, generation] = JSON.parse(snapshotRevision);
      if (
        !isBindingRevision(bindingRevision) ||
        !isBindingRevision(generation) ||
        snapshotRevision !==
          JSON.stringify([1, appId, appEnvironmentId, bindingRevision, generation, deploymentId])
      )
        throw Error();
      if (
        live.state !== 'serving' ||
        live.appId !== appId ||
        live.appEnvironmentId !== appEnvironmentId ||
        target.appId !== appId ||
        typeof live.initial !== 'boolean' ||
        target.originEnvironmentId !== (live.initial ? undefined : appEnvironmentId) ||
        typeof target.fcFunctionName !== 'string' ||
        !target.fcFunctionName.trim() ||
        region !== 'cn-hangzhou' ||
        typeof upstreamOrigin !== 'string' ||
        privateFcTriggerUrl(upstreamOrigin, region) !== upstreamOrigin ||
        !Array.isArray(artifact) ||
        artifact.length !== 4 ||
        !isBindingRevision(artifact[0]) ||
        !artifact.every((x) => x === null || typeof x === 'string') ||
        typeof receipt.functionId !== 'string' ||
        !receipt.functionId.trim() ||
        typeof receipt.artifactIdentity !== 'string' ||
        typeof receipt.deployMarker !== 'string'
      )
        throw Error();
      const revision = artifact[1] ?? artifact[3];
      if (!revision || !/^(sha256:[a-f0-9]{64}|[a-f0-9]{40})$/.test(revision)) throw Error();
      const variables = buildScopedDeployment(
        { teamId, appId, appEnvironmentId, attemptId: deploymentId, revision },
        live.callers,
        live.providers,
        env,
        live.apigTargets,
        live.originSecret,
      );
      const group = JSON.parse(variables.TEAMCLU_INTERNAL_API_GATEWAYS)[gatewayEnvironmentId];
      if (!group || group.caller?.mode === 'apig' || group.provider?.mode === 'apig') throw Error();
      const { config } = validateAppOrigin(target, originConfig ? () => originConfig(profile) : profile);
      signal.throwIfAborted();
      // This performs fresh protected-trigger + GetFunction reads and compares
      // every expected variable byte-for-byte before we project a single gateway.
      await verifyPrivateDeployment(
        upstreamOrigin,
        target,
        config,
        region,
        profile,
        receipt,
        variables,
        signal,
        'exact-internal-api',
        live.triggerId,
      );
      signal.throwIfAborted();
      if (!isDeepStrictEqual(live, await lookup())) throw Error();
      signal.throwIfAborted();
      delete variables[ORIGIN_KEY];
      variables.TEAMCLU_INTERNAL_API_GATEWAYS = JSON.stringify({ [gatewayEnvironmentId]: group });
      return {
        teamId,
        appId,
        appEnvironmentId,
        deploymentId,
        snapshotRevision,
        artifact,
        upstreamOrigin,
        variables,
      };
    } catch {
      throw Error('Scoped deployment unavailable');
    }
  };
}
