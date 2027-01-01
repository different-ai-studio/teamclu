import { createHash } from 'node:crypto';
import { errors, type AdapterFactory, type AdapterPayload } from 'oidc-provider';
import postgres from 'postgres';
import { wecomLoginTtlSeconds, type OAuthState } from './oauth-state.js';

const RECORD_CAPACITY = 4096;
const WECOM_STATE_CAPACITY = 256;
const BEARER_MODELS = new Set(['AccessToken', 'AuthorizationCode', 'RefreshToken']);

interface PostgresOAuthState extends OAuthState {
  checkReady(): Promise<void>;
  close(): Promise<void>;
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function openDatabase(databaseUrl: string) {
  try {
    const url = new URL(databaseUrl);
    const { protocol } = url;
    if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
      throw new Error('Unsupported database protocol');
    }
    const username = decodeURIComponent(url.username);
    const database = decodeURIComponent(url.pathname.slice(1));
    const sql = postgres(databaseUrl, {
      max: 4,
      connect_timeout: 5,
      idle_timeout: 20,
      debug: false,
      onnotice: () => {},
      connection: { application_name: 'teamclu-ops-mcp-oauth', statement_timeout: 5000 },
    });
    return { sql, username, database };
  } catch {
    throw new Error('OAuth state database configuration is invalid');
  }
}

async function databaseOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    // Driver errors can include connection details and query parameters.
    throw new Error('OAuth state database operation failed');
  }
}

export function createPostgresOAuthState(databaseUrl: string, expectedRole?: string): PostgresOAuthState {
  const { sql, username, database } = openDatabase(databaseUrl);
  const role = expectedRole ?? username;
  const adapter: AdapterFactory = (model) => ({
    async upsert(id, payload, ttl) {
      const idHash = hash(id);
      // oidc-provider repeats the opaque credential in jti for these models.
      const storedPayload = BEARER_MODELS.has(model) && payload.jti === id ? { ...payload, jti: idHash } : payload;
      const written = await databaseOperation(() => sql.begin('isolation level read committed', async (transaction) => {
        // Serialize capacity checks and writes across processes using this table's OID.
        await transaction`select pg_advisory_xact_lock('ops_mcp.oauth_records'::regclass::oid::bigint)`;
        await transaction`delete from ops_mcp.oauth_records where expires_at <= statement_timestamp()`;
        const rows = await transaction`
          insert into ops_mcp.oauth_records (model, id_hash, payload, expires_at)
          select ${model}, ${idHash}, ${JSON.stringify(storedPayload)}::text::jsonb,
                 statement_timestamp() + make_interval(secs => ${ttl ?? 600})
          where (select count(*) from ops_mcp.oauth_records) < ${RECORD_CAPACITY}
             or exists (select 1 from ops_mcp.oauth_records where model = ${model} and id_hash = ${idHash})
          on conflict (model, id_hash) do update
            set payload = excluded.payload, expires_at = excluded.expires_at
          returning id_hash
        `;
        return rows.length === 1;
      }));
      if (!written) throw new Error('OAuth state capacity reached');
    },
    async find(id) {
      const idHash = hash(id);
      const [row] = await databaseOperation(() => sql<{ payload: AdapterPayload }[]>`
        select payload from ops_mcp.oauth_records
        where model = ${model} and id_hash = ${idHash} and expires_at > statement_timestamp()
      `);
      const payload = row?.payload;
      if (payload && BEARER_MODELS.has(model) && payload.jti === idHash) return { ...payload, jti: id };
      return payload;
    },
    async findByUid(uid) {
      const [row] = await databaseOperation(() => sql<{ payload: AdapterPayload }[]>`
        select payload from ops_mcp.oauth_records
        where model = ${model} and payload ->> 'uid' = ${uid} and expires_at > statement_timestamp()
        limit 1
      `);
      return row?.payload;
    },
    async findByUserCode(userCode) {
      const [row] = await databaseOperation(() => sql<{ payload: AdapterPayload }[]>`
        select payload from ops_mcp.oauth_records
        where model = ${model} and payload ->> 'userCode' = ${userCode} and expires_at > statement_timestamp()
        limit 1
      `);
      return row?.payload;
    },
    async destroy(id) {
      await databaseOperation(() => sql`
        delete from ops_mcp.oauth_records where model = ${model} and id_hash = ${hash(id)}
      `);
    },
    async consume(id) {
      const rows = await databaseOperation(() => sql`
        update ops_mcp.oauth_records
        set payload = jsonb_set(payload, '{consumed}', to_jsonb(floor(extract(epoch from statement_timestamp()))::bigint))
        where model = ${model} and id_hash = ${hash(id)} and expires_at > statement_timestamp()
          and coalesce(payload -> 'consumed', 'null'::jsonb) in ('null'::jsonb, '0'::jsonb)
        returning id_hash
      `);
      if (rows.length === 0) throw new errors.InvalidGrant();
    },
    async revokeByGrantId(grantId) {
      await databaseOperation(() => sql`
        delete from ops_mcp.oauth_records where model = ${model} and payload ->> 'grantId' = ${grantId}
      `);
    },
  });

  return {
    adapter,
    async issueWeComState(state, uid) {
      return databaseOperation(() => sql.begin('isolation level read committed', async (transaction) => {
        await transaction`select pg_advisory_xact_lock('ops_mcp.oauth_wecom_states'::regclass::oid::bigint)`;
        await transaction`delete from ops_mcp.oauth_wecom_states where expires_at <= statement_timestamp()`;
        const rows = await transaction`
          insert into ops_mcp.oauth_wecom_states (state_hash, uid, expires_at)
          select ${hash(state)}, ${uid}, statement_timestamp() + make_interval(secs => ${wecomLoginTtlSeconds})
          where (select count(*) from ops_mcp.oauth_wecom_states) < ${WECOM_STATE_CAPACITY}
          on conflict (state_hash) do nothing
          returning state_hash
        `;
        return rows.length === 1;
      }));
    },
    async consumeWeComState(state, uid) {
      const rows = await databaseOperation(() => sql`
        delete from ops_mcp.oauth_wecom_states
        where state_hash = ${hash(state)} and uid = ${uid} and expires_at > statement_timestamp()
        returning state_hash
      `);
      return rows.length === 1;
    },
    async checkReady() {
      const [row] = await databaseOperation(() => sql<{ ready: boolean }[]>`
        select current_user = ${role} and session_user = current_user
          and current_database() = ${database}
          and current_setting('transaction_read_only') = 'off'
          and has_schema_privilege('ops_mcp', 'USAGE') and bool_and(has_table_privilege(relation, privilege))
          as ready
        from (values
          ('ops_mcp.oauth_records', 'SELECT'),
          ('ops_mcp.oauth_records', 'INSERT'),
          ('ops_mcp.oauth_records', 'UPDATE'),
          ('ops_mcp.oauth_records', 'DELETE'),
          ('ops_mcp.oauth_wecom_states', 'SELECT'),
          ('ops_mcp.oauth_wecom_states', 'INSERT'),
          ('ops_mcp.oauth_wecom_states', 'DELETE')
        ) as required(relation, privilege)
      `);
      if (!row?.ready) throw new Error('OAuth state database permissions are incomplete');
    },
    async close() {
      await databaseOperation(() => sql.end({ timeout: 5 }));
    },
  };
}
