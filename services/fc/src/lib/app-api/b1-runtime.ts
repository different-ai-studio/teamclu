import postgres from 'postgres';
import { ApiError } from '../http-utils.js';
import type {
  EnvironmentApiGrantKey as Key, EnvironmentApiGrantReceipt as Receipt, EnvironmentApiGrantRepository,
} from '../repository-contract.js';
import { b1Enabled, requireB1Evidence } from './b1-gate.js';
import { prepareB1Grant, revokeB1Grant, type GrantTx } from './b1-grants.js';
import { resolveScopedPlacement } from './scoped-bindings.js';
import { readStageOneManagementConfig, stageOneUuid } from './stage-one.js';

type Transaction = (url: string, run: (query: GrantTx['query']) => Promise<Receipt>) => Promise<Receipt>;
type Identity = () => Promise<{ error?: unknown; data?: { user?: { id?: string } } }>;
const unavailable = () => new ApiError(503, 'unavailable', 'Environment grant service unavailable');
const forbidden = () => new ApiError(403, 'forbidden', 'Target environment administrator required');

// One physical connection, including the credential issuance and final receipt.
// Dedicated platform DSN only. Never fall back to an application database or admin URL.
const transaction: Transaction = async (url, run) => {
  const db = postgres(url, {
    max: 1, prepare: false, connect_timeout: 5, onnotice: () => {},
    // SnapshotTransaction already supplies serialized JSON. The default postgres.js
    // jsonb serializer would encode the snapshot a second time as a JSON string.
    types: { encodedJsonb: { to: 3802, from: [3802], serialize: (value: string) => value, parse: JSON.parse } },
  });
  try {
    return await db.begin(async sql => {
      await sql`set local role service_role`;
      await sql`set local statement_timeout = '10s'`;
      return run(async (statement, values) => {
        // Grant helpers supply static SQL. Array parameters are exclusively uuid[].
        const params = values.map(value => {
          if (Array.isArray(value)) return sql.array(value.map(stageOneUuid), 2950);
          if (typeof value === 'string' || typeof value === 'number') return value;
          throw unavailable();
        });
        return { rows: await sql.unsafe(statement, params) };
      });
    });
  } finally {
    await db.end({ timeout: 2 });
  }
};

async function receipt(tx: GrantTx, { targetAppId, targetAppEnvironmentId, edgeId }: Key): Promise<Receipt> {
  const { rows } = await tx.query('select amux.app_api_b1_grant_status($1,$2,$3,$4) as status',
    [tx.actorId, targetAppId, targetAppEnvironmentId, edgeId]);
  if (rows.length !== 1) throw unavailable();
  const { status } = rows[0];
  switch (status) {
    case 'accepted': case 'pending_deployment': case 'publication_confirmed': case 'revoking': case 'denial_verified':
      return { edgeId, status };
    default: throw unavailable();
  }
}

export function makeB1GrantRepo(
  getCurrentUser: Identity, transact: Transaction = transaction, env: NodeJS.ProcessEnv = process.env,
): EnvironmentApiGrantRepository {
  async function execute(targetAppId: string, write: boolean, run: (tx: GrantTx) => Promise<Receipt>) {
    const identity = await getCurrentUser().catch(() => null);
    if (identity?.error || !identity?.data?.user?.id) throw new ApiError(401, 'unauthorized', 'Verified user required');
    const userId = stageOneUuid(identity.data.user.id);
    const url = env.APP_API_B1_DATABASE_URL?.trim();
    if (!url || (write && !b1Enabled(env))) throw unavailable();
    try {
      return await transact(url, async query => {
        if (write) {
          // Pair with the install/restore exclusive lock. Check both definitions
          // after acquiring it, before any credential generation or probe.
          const lock = await query(`select pg_catalog.pg_try_advisory_xact_lock_shared(
            'amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure::oid::bigint) as ready`, []);
          if (lock.rows[0]?.ready !== true) throw unavailable();
          const check = await query(`select
            md5(pg_get_functiondef('amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure))
              = '7880aecd7635176b8381a60c68bcab7c' and
            md5(pg_get_functiondef('amux.assert_environment_fence(uuid,uuid,uuid,bigint)'::regprocedure))
              = 'a32635ab00efbddaaa4e963d57137681' as ready`, []);
          if (check.rows[0]?.ready !== true) throw unavailable();
        }
        const { rows } = await query(`
          select x.id as actor_id, x.team_id
          from amux.apps a join amux.actors x on x.team_id=a.team_id
          where a.id=$1 and x.user_id=$2 and x.actor_type='member'`, [targetAppId, userId]);
        if (rows.length !== 1) throw forbidden();
        const actorId = stageOneUuid(rows[0].actor_id), teamId = stageOneUuid(rows[0].team_id);
        return run({ actorId, teamId, query });
      });
    } catch (error) {
      // Driver diagnostics can include credential parameters. Never forward or log them.
      if (error instanceof ApiError) throw error;
      switch ((error as { code?: string })?.code) {
        case 'PT403': throw forbidden();
        case 'PT404': throw new ApiError(404, 'not_found', 'Environment grant not found');
        case 'PT409': case '23505': case '40001': case '40P01':
          throw new ApiError(409, 'app_api_context_conflict', 'Environment grant conflict');
        case 'PT422': throw new ApiError(422, 'validation_failed', 'Invalid environment grant');
        default: throw unavailable();
      }
    }
  }
  return {
    prepareEnvironmentApiGrant(input, requestId) {
      return execute(input.targetAppId, true, async tx => {
        const management = readStageOneManagementConfig(env);
        if (!management?.defaultAccess || management.disabled || management.controllerUnavailable) throw unavailable();
        // Authorize first. The placement RPC locks both snapshots and rejects
        // ambiguous intersections. Never probe a gateway chosen by the client.
        const { caller, target } = await resolveScopedPlacement(tx, input);
        const gateway = management.environmentId;
        if (!caller.gatewayEnvironmentIds.includes(gateway) || !target.gatewayEnvironmentIds.includes(gateway)) {
          throw unavailable();
        }
        await requireB1Evidence(gateway, env.APP_API_SCOPED_EVIDENCE_TOKEN!, async nonce => {
          const { rows } = await tx.query('select amux.app_api_b1_claim_nonce($1) as claimed', [nonce]);
          return rows.length === 1 && rows[0].claimed === true;
        });
        const edgeId = await prepareB1Grant(tx, input, requestId);
        return receipt(tx, { ...input, edgeId });
      });
    },
    getEnvironmentApiGrant(key) {
      return execute(key.targetAppId, false, tx => receipt(tx, key));
    },
    revokeEnvironmentApiGrant(key) {
      return execute(key.targetAppId, false, async tx => {
        // The status RPC checks the immutable target pair before the edge-only revoke RPC.
        await receipt(tx, key);
        if (!await revokeB1Grant(tx, key.edgeId)) throw unavailable();
        const result = await receipt(tx, key);
        if (result.status !== 'revoking' && result.status !== 'denial_verified') throw unavailable();
        return result;
      });
    },
  };
}
