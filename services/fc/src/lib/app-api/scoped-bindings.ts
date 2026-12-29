import type { SnapshotTransaction } from '../app-environments/snapshot.js';
import { privateFcTriggerUrl } from '../apps-origin-auth.js';
import { ApiError } from '../http-utils.js';
import type { ApiEdgeInput } from './environment-scope.js';
import { prepareApiGrantInTransaction, type ApiGrantContext } from './environment-transaction.js';
import { isInternalApiRoute, stageOneUuid } from './stage-one.js';

export type ScopedBinding = Readonly<{
  gatewayEnvironmentId: string;
  teamId: string;
  appId: string;
  appEnvironmentId: string;
  reservationId: string;
  role: 'caller' | 'provider';
  revision: number;
  secretId?: string;
  keyId?: string;
  thumbprint?: string;
}>;

type Placement = Readonly<{ appId: string; appEnvironmentId: string; gatewayEnvironmentIds: readonly string[] }>;
export type ScopedPlacement = Readonly<{ caller: Placement; target: Placement }>;
export type ScopedOrigin = Readonly<{ gatewayHost: string; upstreamOrigin: string; attemptId: string }>;

const conflict = () => new ApiError(409, 'app_api_context_conflict', 'Internal API context unavailable');

function endpoint(value: Placement, appId: string, appEnvironmentId: string): Placement {
  if (value?.appId !== appId || value.appEnvironmentId !== appEnvironmentId ||
      !Array.isArray(value.gatewayEnvironmentIds)) throw conflict();
  const ids = value.gatewayEnvironmentIds.map(stageOneUuid);
  if (new Set(ids).size !== ids.length) throw conflict();
  return Object.freeze({ appId, appEnvironmentId, gatewayEnvironmentIds: Object.freeze(ids) });
}

/** SQL locks both B1 snapshots and checks admin, team and publication before reading policy. */
export async function resolveScopedPlacement(tx: SnapshotTransaction, input: ApiEdgeInput): Promise<ScopedPlacement> {
  const { callerAppId, callerAppEnvironmentId, targetAppId, targetAppEnvironmentId, operationId, method, path } = input;
  if (path === '/internal/api/v1/teamclu-readiness' || !isInternalApiRoute(method, path)) throw conflict();
  const { rows } = await tx.query('select amux.app_api_scoped_placement($1,$2,$3,$4,$5,$6,$7,$8) as placement',
    [stageOneUuid(tx.actorId), stageOneUuid(callerAppId), stageOneUuid(callerAppEnvironmentId),
      stageOneUuid(targetAppId), stageOneUuid(targetAppEnvironmentId), stageOneUuid(operationId), method, path]);
  const placement = rows[0]?.placement as ScopedPlacement;
  if (rows.length !== 1 || !placement) throw conflict();
  const caller = endpoint(placement.caller, callerAppId, callerAppEnvironmentId);
  const target = endpoint(placement.target, targetAppId, targetAppEnvironmentId);
  const shared = caller.gatewayEnvironmentIds.filter(id => target.gatewayEnvironmentIds.includes(id));
  if (shared.length !== 1) throw conflict();
  return Object.freeze({ caller, target });
}

/** Roll back the transaction on any failure, including post-bootstrap confirmation mismatches. */
export async function prepareScopedGrantInTransaction(
  tx: SnapshotTransaction & { readonly teamId: string }, input: ApiEdgeInput, requestId: string, expected?: ApiGrantContext,
): Promise<string> {
  const request = { ...input };
  const placement = await resolveScopedPlacement(tx, request);
  return prepareApiGrantInTransaction(tx, request, placement, requestId, expected);
}

export async function readScopedBinding(
  tx: SnapshotTransaction & { readonly teamId?: string }, gatewayEnvironmentId: string, appId: string,
  appEnvironmentId: string, role: ScopedBinding['role'],
): Promise<ScopedBinding> {
  const binding = await findScopedBinding(tx, gatewayEnvironmentId, appId, appEnvironmentId, role);
  if (!binding) throw conflict();
  return binding;
}

/** Only a single SQL NULL indicates an absent binding during grant preparation. */
export async function findScopedBinding(
  tx: SnapshotTransaction & { readonly teamId?: string }, gatewayEnvironmentId: string, appId: string,
  appEnvironmentId: string, role: ScopedBinding['role'],
): Promise<ScopedBinding | null> {
  const { rows } = await tx.query('select amux.app_api_scoped_binding($1,$2,$3,$4) as binding',
    [stageOneUuid(gatewayEnvironmentId), stageOneUuid(appId), stageOneUuid(appEnvironmentId), role]);
  if (rows.length === 1 && rows[0].binding === null) return null;
  const b = rows[0]?.binding as ScopedBinding;
  if (rows.length !== 1 || !b || b.gatewayEnvironmentId !== gatewayEnvironmentId || b.appId !== appId ||
      b.appEnvironmentId !== appEnvironmentId || b.role !== role || !Number.isSafeInteger(b.revision) ||
      b.revision < 1 || (tx.teamId !== undefined && tx.teamId !== b.teamId)) throw conflict();
  const base = { gatewayEnvironmentId, appId, appEnvironmentId, role, revision: b.revision,
    reservationId: stageOneUuid(b.reservationId), teamId: stageOneUuid(b.teamId) };
  if (role === 'caller') {
    if (b.keyId !== undefined || b.thumbprint !== undefined) throw conflict();
    return Object.freeze({ ...base, secretId: stageOneUuid(b.secretId) });
  }
  if (role !== 'provider' || b.secretId !== undefined || typeof b.keyId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(b.keyId) || typeof b.thumbprint !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(b.thumbprint)) throw conflict();
  return Object.freeze({ ...base, keyId: b.keyId, thumbprint: b.thumbprint });
}

const gatewayHostPattern = /^e-[0-9a-f]{32}\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Address evidence only. An independent deployment and gateway ACK is still required. */
export async function readScopedOrigin(
  tx: SnapshotTransaction, gatewayEnvironmentId: string, appId: string, appEnvironmentId: string,
): Promise<ScopedOrigin> {
  const { rows } = await tx.query('select amux.app_api_scoped_origin($1,$2,$3) as origin',
    [stageOneUuid(gatewayEnvironmentId), stageOneUuid(appId), stageOneUuid(appEnvironmentId)]);
  const origin = rows[0]?.origin as ScopedOrigin;
  if (rows.length !== 1 || !origin) throw conflict();
  const { gatewayHost, upstreamOrigin, attemptId } = origin;
  if (typeof gatewayHost !== 'string' || gatewayHost.length > 253 || !gatewayHostPattern.test(gatewayHost) ||
      typeof upstreamOrigin !== 'string' ||
      privateFcTriggerUrl(upstreamOrigin, upstreamOrigin.split('.')[1]?.replace(/-vpc$/, '')) !== upstreamOrigin) {
    throw conflict();
  }
  return Object.freeze({ gatewayHost, upstreamOrigin, attemptId: stageOneUuid(attemptId) });
}
