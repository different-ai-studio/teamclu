import { isDeepStrictEqual } from "node:util";
import type { EnvironmentRole } from "../app-permission.js";
import { ApiError } from "../http-utils.js";
import { isBindingRevision, isEnvironmentRole } from "./access.js";
import { uuid } from "./inventory.js";
import { environmentUnavailable } from "./resolve.js";

const lifecycles = ["provisioning", "active", "recycled", "purging", "purged"] as const;
export type EnvironmentSnapshot = Readonly<{
  appId: string;
  appEnvironmentId: string;
  teamId: string;
  effectiveRole: EnvironmentRole;
  lifecycle: typeof lifecycles[number];
  frozen: boolean;
  protected: boolean;
  bindingRevision: string;
  generation: string;
  currentDeploymentId: string | null;
  gatewayEnvironmentIds: readonly string[];
  revision: string;
}>;

// A single authenticated, open SQL transaction. Never a pool or a REST client.
// RPC-based writers call the SQL helpers inside their own server-side transaction.
export type SnapshotTransaction = {
  readonly actorId: string;
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

function isId(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

function valid(value: unknown, appId: string, environmentId: string): value is EnvironmentSnapshot {
  if (!value || typeof value !== "object") return false;
  const s = value as EnvironmentSnapshot;
  return s.appId === appId && s.appEnvironmentId === environmentId && isId(s.teamId) &&
    isEnvironmentRole(s.effectiveRole) && lifecycles.includes(s.lifecycle) &&
    typeof s.frozen === "boolean" && typeof s.protected === "boolean" &&
    isBindingRevision(s.bindingRevision) && isBindingRevision(s.generation) &&
    (s.currentDeploymentId === null || isId(s.currentDeploymentId)) &&
    Array.isArray(s.gatewayEnvironmentIds) &&
    s.gatewayEnvironmentIds.every((id, i, ids) => isId(id) && (!i || ids[i - 1] < id)) &&
    s.revision === JSON.stringify([1, appId, environmentId, s.bindingRevision, s.generation, s.currentDeploymentId]);
}

/** Lock both endpoints together before any read/assert in a multi-app transaction. */
export async function lockEnvironmentSnapshots(
  tx: SnapshotTransaction, pairs: readonly Pick<EnvironmentSnapshot, "appId" | "appEnvironmentId">[],
): Promise<void> {
  await tx.query("select amux.lock_environment_snapshots($1::uuid[], $2::uuid[])", [
    pairs.map(p => p.appId), pairs.map(p => p.appEnvironmentId),
  ]);
}

export async function readEnvironmentSnapshot(
  tx: SnapshotTransaction, actorId: string, appId: string, appEnvironmentId: string,
): Promise<EnvironmentSnapshot> {
  if (actorId !== tx.actorId || ![actorId, appId, appEnvironmentId].every(isId)) environmentUnavailable();
  const { rows } = await tx.query("select amux.read_environment_snapshot($1, $2, $3) as snapshot",
    [actorId, appId, appEnvironmentId]);
  if (rows.length !== 1 || !valid(rows[0].snapshot, appId, appEnvironmentId)) environmentUnavailable();
  return rows[0].snapshot;
}

export async function assertSnapshotCurrent(tx: SnapshotTransaction, previous: EnvironmentSnapshot): Promise<void> {
  const current = await readEnvironmentSnapshot(tx, tx.actorId, previous.appId, previous.appEnvironmentId);
  if (!isDeepStrictEqual(current, previous)) {
    throw new ApiError(409, "app_environment_conflict", "Environment facts changed");
  }
}
