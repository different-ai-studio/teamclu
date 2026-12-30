import { ApiError } from '../http-utils.js';
import { resolveApiEdge, type ApiEdgeInput, type ApiEdgeInventory } from './environment-scope.js';
import { operationView } from './operation-routes.js';
import { stageOneUuid, isInternalApiRoute } from './stage-one.js';

type FcLocation = { accountId: string; region: string };

/** Service-only reads in one consistent snapshot. The grant must be joined on
 * both environments, never reconstructed from an App-level caller list. */
export type ApigRouteContext = {
  inventory: ApiEdgeInventory;
  grant: (ApiEdgeInput & {
    gatewayEnvironmentId: string; teamId: string;
    state: string; granted: boolean; bindingVersion: number; routeVersion: number;
  }) | null;
  gateway: (FcLocation & {
    gatewayEnvironmentId: string; privateSuffix: string;
    quotaVerified: boolean; privateDnsVerified: boolean;
  }) | null;
  serving: (FcLocation & {
    teamId: string; appId: string; appEnvironmentId: string;
    currentDeploymentId: string | null; deploymentId: string; state: string;
    functionName: string; qualifier: string;
  }) | null;
};

const conflict = () => new ApiError(409, 'app_api_context_conflict', 'Internal API route unavailable');
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A shared route identifies a provider operation. Consumer rules stay separate. */
export function compileApigRoute(input: ApiEdgeInput, context: ApigRouteContext) {
  const { inventory, grant, gateway, serving } = context;
  const edge = resolveApiEdge(input, inventory);
  if (!grant || !gateway || !serving) throw conflict();

  for (const key of ['teamId', 'gatewayEnvironmentId', 'callerAppId', 'callerAppEnvironmentId',
    'targetAppId', 'targetAppEnvironmentId', 'operationId', 'method', 'path'] as const) {
    if (grant[key] !== edge[key]) throw conflict();
  }
  const operation = operationView('own', grant, edge.operationId);
  if (operation.state !== 'active' || grant.granted !== true) throw conflict();

  if (serving.state !== 'serving') throw conflict();
  return compileBoundApigRoute(edge, gateway, serving, serving.currentDeploymentId);
}

/** Use only after membership, deployment and grant checks in the same snapshot or RPC lease. */
export function compileBoundApigRoute(
  edge: ApiEdgeInput & { teamId: string; gatewayEnvironmentId: string },
  gateway: NonNullable<ApigRouteContext['gateway']>,
  serving: Omit<NonNullable<ApigRouteContext['serving']>, 'currentDeploymentId' | 'state'>,
  currentDeploymentId: string,
) {
  const { gatewayEnvironmentId, targetAppEnvironmentId, method, path } = edge;
  if (!isInternalApiRoute(method, path) || path === '/internal/api/v1/teamclu-readiness') throw conflict();
  const { privateSuffix } = gateway;
  if (gateway.gatewayEnvironmentId !== gatewayEnvironmentId || gateway.quotaVerified !== true ||
      gateway.privateDnsVerified !== true || typeof privateSuffix !== 'string' ||
      !privateSuffix.split('.').every(label => dnsLabel.test(label))) throw conflict();
  const host = targetAppEnvironmentId + '.' + privateSuffix;
  if (host.length > 253) throw conflict();

  const { accountId, region, functionName, qualifier } = serving;
  if (serving.teamId !== edge.teamId || serving.appId !== edge.targetAppId ||
      serving.appEnvironmentId !== targetAppEnvironmentId ||
      currentDeploymentId !== stageOneUuid(serving.deploymentId) ||
      accountId !== gateway.accountId || typeof accountId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(accountId) ||
      region !== gateway.region || region !== 'cn-hangzhou' ||
      typeof functionName !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(functionName) ||
      typeof qualifier !== 'string' || !/^(?:[1-9][0-9]{0,19}|[a-zA-Z][a-zA-Z0-9_-]{0,127})$/.test(qualifier) ||
      qualifier.toUpperCase() === 'LATEST') throw conflict();

  // Canonical UUIDs and the stage-one method/path grammar cannot contain ':'.
  return {
    routeKey: [gatewayEnvironmentId, targetAppEnvironmentId, method, path].join(':'),
    gatewayEnvironmentId, targetAppEnvironmentId, host, method, path,
    backend: { accountId, region, functionName, qualifier, serviceTls: 'SIMPLE' as const },
  };
}

export type ApigRoute = ReturnType<typeof compileApigRoute>;

/** Compare the raw request target before any URL parsing or path normalization. */
export function matchesApigRoute(route: ApigRoute, host: string, method: string, requestTarget: string) {
  return route.host === host && route.method === method && route.path === requestTarget.split('?', 1)[0];
}
