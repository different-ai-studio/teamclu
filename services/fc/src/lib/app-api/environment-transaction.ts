import { isDeepStrictEqual } from 'node:util';
import {
  lockEnvironmentSnapshots, readEnvironmentSnapshot, type EnvironmentSnapshot, type SnapshotTransaction,
} from '../app-environments/snapshot.js';
import { ApiError } from '../http-utils.js';
import { resolveApiEdge, type ApiEdgeInput, type ResolvedApiEdge } from './environment-scope.js';
import { stageOneUuid } from './stage-one.js';

export type ApiGrantContext = Readonly<ResolvedApiEdge & {
  routeId: string;
  bindingVersion: number;
  callerBindingRevision: string;
  targetBindingRevision: string;
  callerGeneration: string;
  targetGeneration: string;
  callerDeploymentId: string | null;
  targetDeploymentId: string | null;
  /** Only B1 enrollment status. Neither deployment receipts nor permission to invoke. */
  gatewaysReady: boolean;
}>;

const conflict = () => new ApiError(409, 'app_api_context_conflict', 'Internal API context unavailable');

function preparationFacts(snapshot: EnvironmentSnapshot, gatewayEnvironmentId: string) {
  const { appId, appEnvironmentId, teamId, revision, frozen, lifecycle } = snapshot;
  return {
    appId, appEnvironmentId, teamId, revision, frozen, protected: snapshot.protected,
    environmentAdmin: snapshot.effectiveRole === 'admin',
    // Grant preparation can precede the first deployment. Never use this view for invocation.
    active: lifecycle === 'active',
    deleted: lifecycle === 'recycled' || lifecycle === 'purging' || lifecycle === 'purged',
    gatewayEnvironmentIds: [gatewayEnvironmentId],
    operations: [],
  };
}

/** For delayed writes pass the previous server context. SQL rechecks the full result at prepare. */
export async function resolveApiGrantInTransaction(
  tx: SnapshotTransaction & { readonly teamId: string }, input: ApiEdgeInput, expected?: ApiGrantContext,
): Promise<ApiGrantContext> {
  const request = { ...input };
  const callerKey = {
    appId: stageOneUuid(request.callerAppId), appEnvironmentId: stageOneUuid(request.callerAppEnvironmentId),
  };
  const targetKey = {
    appId: stageOneUuid(request.targetAppId), appEnvironmentId: stageOneUuid(request.targetAppEnvironmentId),
  };
  const operationId = stageOneUuid(request.operationId);
  await lockEnvironmentSnapshots(tx, [callerKey, targetKey]);
  const caller = await readEnvironmentSnapshot(tx, tx.actorId, callerKey.appId, callerKey.appEnvironmentId);
  const target = await readEnvironmentSnapshot(tx, tx.actorId, targetKey.appId, targetKey.appEnvironmentId);

  // SQL resolves exactly one common platform candidate and verifies an active operation assignment.
  // B1's ready associations cannot prove eligibility, even if they overlap.
  const { rows } = await tx.query(
    'select amux.app_api_resolve_environment_edge($1,$2,$3,$4,$5,$6,$7,$8) as scope',
    [tx.actorId, caller.appId, caller.appEnvironmentId, target.appId, target.appEnvironmentId,
      operationId, request.method, request.path],
  );
  const scope = rows[0]?.scope as ApiGrantContext;
  if (rows.length !== 1 || !scope || !Number.isSafeInteger(scope.bindingVersion) || scope.bindingVersion <= 0) {
    throw conflict();
  }
  const gateway = stageOneUuid(scope.gatewayEnvironmentId);
  const operation = { operationId: scope.operationId, method: scope.method, path: scope.path,
    gatewayEnvironmentId: gateway, active: true };
  const provider = { ...preparationFacts(target, gateway), operations: [operation] };
  const edge = resolveApiEdge(request, {
    userId: tx.actorId, teamId: tx.teamId,
    environments: caller.appEnvironmentId === target.appEnvironmentId
      ? [provider] : [preparationFacts(caller, gateway), provider],
  });
  const context = Object.freeze({
    ...edge, routeId: stageOneUuid(scope.routeId), bindingVersion: scope.bindingVersion,
    callerBindingRevision: caller.bindingRevision, targetBindingRevision: target.bindingRevision,
    callerGeneration: caller.generation, targetGeneration: target.generation,
    callerDeploymentId: caller.currentDeploymentId, targetDeploymentId: target.currentDeploymentId,
    gatewaysReady: caller.gatewayEnvironmentIds.includes(gateway) && target.gatewayEnvironmentIds.includes(gateway),
  });
  if (!isDeepStrictEqual(context, scope) || (expected !== undefined && !isDeepStrictEqual(context, expected))) {
    throw conflict();
  }
  return context;
}
