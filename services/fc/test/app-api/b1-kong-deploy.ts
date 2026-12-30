import type { WithdrawalKey } from '../../src/lib/app-api/b1-withdrawal.js';

// The caller owns this transaction and loads app_api_b1_joint.psql on the same connection.
type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export async function deployPair(query: Query, edgeId: string, label: 'prod' | 'test'): Promise<void> {
  await query('select pg_temp.b1_joint_deploy($1, $2)', [edgeId, label]);
}

export async function startUndeploy(query: Query, envId: string): Promise<WithdrawalKey> {
  const { rows } = await query('select pg_temp.b1_joint_start($1) as fence', [envId]);
  return rows[0].fence;
}

export async function finishUndeploy(query: Query, key: WithdrawalKey): Promise<void> {
  await query('select pg_temp.b1_joint_finish($1::jsonb)', [JSON.stringify(key)]);
}
