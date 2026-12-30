import { createHash } from 'node:crypto';
import type { SnapshotTransaction } from '../../src/lib/app-environments/snapshot.js';
import { ApiError } from '../../src/lib/http-utils.js';
import { issueEnvironmentCaller } from '../../src/lib/app-api/environment-issuance.js';
import type { ApiEdgeInput } from '../../src/lib/app-api/environment-scope.js';
import { resolveApiGrantInTransaction, type ApiGrantContext } from '../../src/lib/app-api/environment-transaction.js';
import { findScopedBinding, prepareScopedGrantInTransaction } from '../../src/lib/app-api/scoped-bindings.js';
import { reserveScopedKey } from '../../src/lib/app-api/scoped-key-jobs.js';
import { stageOneUuid } from '../../src/lib/app-api/stage-one.js';

export type GrantTx = SnapshotTransaction & { readonly teamId: string };
const conflict = () => new ApiError(409, 'app_api_context_conflict', 'Internal API context unavailable');

// The pending SQL slot is shared by all grants to this provider at this version.
// Use a deterministic UUIDv8 for the reservation only. The writer owns key generation.
function pendingReservation(scope: ApiGrantContext): string {
  const digest = createHash('sha256').update(JSON.stringify([
    'b1-provider-v1', scope.gatewayEnvironmentId, scope.teamId, scope.targetAppId,
    scope.targetAppEnvironmentId, scope.targetGeneration, scope.targetBindingRevision,
  ])).digest();
  digest[6] = 0x80 | (digest[6] & 0x0f);
  digest[8] = 0x80 | (digest[8] & 0x3f);
  return digest.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Service-only open transaction. Roll back on any failure. An intent is never a serving receipt. */
export async function prepareB1Grant(
  tx: GrantTx, input: ApiEdgeInput, requestId: string, expected?: ApiGrantContext,
): Promise<string> {
  const request = { ...input };
  const edgeId = await prepareScopedGrantInTransaction(tx, request, requestId, expected);
  // Preparation returns only the ID. Resolve again under the same pair of snapshot locks.
  const scope = await resolveApiGrantInTransaction(tx, request, expected);
  const { gatewayEnvironmentId, teamId, targetAppId: appId, targetAppEnvironmentId: appEnvironmentId } = scope;
  // Validate an existing provider before issuing any credentials on a retry.
  const binding = await findScopedBinding(tx, gatewayEnvironmentId, appId, appEnvironmentId, 'provider');
  if (binding && binding.revision !== 1) throw conflict();
  await issueEnvironmentCaller(tx, {
    gatewayEnvironmentId, appId: scope.callerAppId, appEnvironmentId: scope.callerAppEnvironmentId,
    expectedGeneration: scope.callerGeneration, requestId: edgeId,
  });

  await reserveScopedKey(tx, {
    gatewayEnvironmentId, teamId, appId, appEnvironmentId, role: 'provider', revision: 1,
    reservationId: binding?.reservationId ?? pendingReservation(scope),
    keyId: binding?.keyId, expectedGeneration: scope.targetGeneration, expectedBindingRevision: scope.targetBindingRevision,
  });
  return edgeId;
}

/** SQL locks the immutable target and checks current admin and protection even on retries. */
export async function revokeB1Grant(tx: GrantTx, edgeId: string): Promise<boolean> {
  const { rows } = await tx.query(
    'select amux.app_api_revoke_environment_edge($1,$2) as revoked where amux.actor_team_id($1) = $3::uuid',
    [stageOneUuid(tx.actorId), stageOneUuid(edgeId), stageOneUuid(tx.teamId)],
  );
  if (rows.length !== 1 || typeof rows[0].revoked !== 'boolean') throw conflict();
  return rows[0].revoked;
}
