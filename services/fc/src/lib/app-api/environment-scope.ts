import { ApiError } from '../http-utils.js';
import { resolveApiScope } from './catalog-scope.js';
import { operationValidator } from './catalog-input.js';
import { stageOneUuid } from './stage-one.js';

type Operation = { operationId: string; method: string; path: string };
export type ApiEdgeInput = Operation & {
  callerAppId: string;
  callerAppEnvironmentId: string;
  targetAppId: string;
  targetAppEnvironmentId: string;
};

type Environment = {
  appId: string;
  appEnvironmentId: string;
  teamId: string;
  active: boolean;
  frozen: boolean;
  deleted: boolean;
  protected: boolean;
  environmentAdmin: boolean;
  revision: string;
  gatewayEnvironmentIds: readonly string[];
  operations: readonly (Operation & { gatewayEnvironmentId: string; active: boolean })[];
};

/** Server-only snapshot for an authenticated member of teamId. Revisions are opaque. */
export type ApiEdgeInventory = { userId: string; teamId: string; environments: readonly Environment[] };
export type ResolvedApiEdge = ApiEdgeInput & {
  teamId: string;
  gatewayEnvironmentId: string;
  callerRevision: string;
  targetRevision: string;
};

const conflict = () => new ApiError(409, 'app_api_context_conflict', 'Internal API context unavailable');

function environment(inventory: ApiEdgeInventory, appId: string, appEnvironmentId: string) {
  const matches = inventory.environments.filter(env => env.teamId === inventory.teamId &&
    env.appId === appId && env.appEnvironmentId === appEnvironmentId);
  if (!matches.length) throw new ApiError(404, 'app_api_not_found', 'Internal API resource not found');
  if (matches.length !== 1) throw conflict();
  return matches[0];
}

/** Preflight for new provider grants only. Recheck the snapshot in the eventual write transaction. */
export function resolveApiEdge(input: ApiEdgeInput, inventory: ApiEdgeInventory, mode: 'kong' | 'apig' = 'kong'): ResolvedApiEdge {
  const { callerAppId, callerAppEnvironmentId, targetAppId, targetAppEnvironmentId, operationId, method, path } = input;
  if (!callerAppEnvironmentId || !targetAppEnvironmentId) throw conflict();
  const caller = environment(inventory, callerAppId, callerAppEnvironmentId);
  const target = environment(inventory, targetAppId, targetAppEnvironmentId);
  if (target.environmentAdmin !== true) {
    throw new ApiError(403, 'app_api_forbidden', 'Target environment administrator required');
  }
  // Protected grants must wait for the C2 configuration change workflow.
  if (target.protected !== false) throw conflict();
  for (const env of [caller, target]) {
    if (env.active !== true || env.deleted !== false || env.frozen !== false || typeof env.revision !== 'string' || !env.revision.trim()) {
      throw conflict();
    }
  }

  const { teamId, gatewayEnvironmentId } = resolveApiScope(
    { userId: inventory.userId, teamIds: [inventory.teamId] },
    {
      caller: { appId: caller.appId, teamId: caller.teamId, environments: [caller] },
      target: { appId: target.appId, teamId: target.teamId, environments: [target] },
    },
    { callerAppEnvironmentId, targetAppEnvironmentId },
  );
  const matches = target.operations.filter(op =>
    op.operationId === operationId && op.gatewayEnvironmentId === gatewayEnvironmentId);
  const [operation] = matches;
  if (matches.length !== 1 || operation.active !== true || operation.method !== method ||
      operation.path !== path || !operationValidator(mode)(method, path)) throw conflict();

  return {
    callerAppId, callerAppEnvironmentId, targetAppId, targetAppEnvironmentId,
    operationId: stageOneUuid(operationId), method, path, teamId, gatewayEnvironmentId,
    callerRevision: caller.revision, targetRevision: target.revision,
  };
}
