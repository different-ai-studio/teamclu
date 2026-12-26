import postgres from 'postgres';
import { PublisherScopeViolation } from './publisher-control-plane.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';

const ROLE = 'teamclu_stage_one_qa_publisher';
const DATABASE_PREFIX = 'teamclu_stage_one_qa_';

export function parseBoundedPublisherDatabaseUrl(dsn: string | undefined, environmentId: string) {
  assertUuid(environmentId);
  const database = DATABASE_PREFIX + environmentId.replaceAll('-', '');
  const match = /^postgresql?:\/\/teamclu_stage_one_qa_publisher:([A-Za-z0-9._~-]{20,256})@127\.0\.0\.1:([1-9][0-9]{0,4})\/([a-z0-9_]+)$/.exec(dsn ?? '');
  if (!match || match[3] !== database || Number(match[2]) > 65535) {
    throw Error('Invalid bounded publisher database configuration');
  }
  return { database, password: match[1], port: Number(match[2]) };
}

interface DatabaseScope {
  environmentId: string;
  runId: string;
  callerAppId: string;
  targetAppId: string;
  cutoff: string;
  generations: readonly [number, number];
}

export async function openBoundedPublisherDatabase(dsn: string | undefined, scope: DatabaseScope) {
  const { environmentId, runId, targetAppId, callerAppId, cutoff } = scope;
  const [first, second] = scope.generations;
  const { database, password, port } = parseBoundedPublisherDatabaseUrl(dsn, environmentId);
  const sql = postgres({
    host: '127.0.0.1', port, database, user: ROLE, password, ssl: false, target_session_attrs: 'read-write',
    fetch_types: false, prepare: false, debug: false, max: 1, connect_timeout: 3, onnotice: () => {},
    connection: { application_name: 'teamclu-stage-one-qa-publisher', statement_timeout: 5000, lock_timeout: 3000 },
  });
  const expires = Date.parse(cutoff);
  function requireOpen() {
    if (!(Date.now() < expires)) throw Error('Bounded publisher cutoff reached');
  }
  try {
    requireOpen();
    const [seed] = await sql<{ ok: boolean }[]>`
      select exists (
        select from teamclu_stage_one_qa.run_scope s
        join pg_catalog.pg_roles r on r.rolname = current_user
        where current_database() = ${database} and current_user = ${ROLE} and session_user = ${ROLE}
          and inet_server_addr() = '127.0.0.1'::inet
          and not (r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls)
          and not has_database_privilege(current_user, current_database(), 'CREATE')
          and r.rolvaliduntil = s.cutoff
          and not exists (select from pg_catalog.pg_auth_members m where m.member = r.oid)
          and s.environment_id = ${environmentId}::uuid and s.run_id = ${runId}::uuid
          and s.caller_app_id = ${callerAppId}::uuid and s.target_app_id = ${targetAppId}::uuid
          and s.first_generation = ${first}::bigint and s.second_generation = ${second}::bigint
          and s.cutoff = ${cutoff}::timestamptz and s.cutoff > clock_timestamp()
      ) as ok
    `;
    if (!seed?.ok) throw Error();
    requireOpen();
  } catch {
    await sql.end({ timeout: 1 });
    throw Error('Bounded publisher database scope unavailable');
  }

  const rpc: ServiceRpc = async (name, args) => {
    requireOpen();
    if (args.p_environment_id !== environmentId) throw new PublisherScopeViolation();
    const operation = name.slice('app_api_stage_one_publisher_'.length);
    if (name !== `app_api_stage_one_publisher_${operation}` ||
        !['claim', 'snapshot', 'prepare', 'renew', 'finish'].includes(operation)) throw new PublisherScopeViolation();

    const { p_generation: generation, p_job_id: id, p_lease_token: lease } = args;
    if (operation === 'claim') {
      if (args.p_owner !== runId) throw new PublisherScopeViolation();
    } else {
      if (generation !== first && generation !== second) throw new PublisherScopeViolation();
      assertUuid(id);
      assertUuid(lease);
    }

    try {
      const [row] = await sql`select teamclu_stage_one_qa.publisher_rpc(
        ${environmentId}::uuid, ${runId}::uuid, ${operation}::text,
        ${(id ?? null) as string | null}::uuid, ${(generation ?? null) as number | null}::bigint,
        ${(lease ?? null) as string | null}::uuid, ${(args.p_lease_seconds ?? null) as number | null}::integer,
        ${(args.p_snapshot_hash ?? null) as string | null}::text, ${(args.p_success ?? null) as boolean | null}::boolean,
        ${(args.p_error_code ?? null) as string | null}::text
      ) as value`;
      return row.value;
    } catch (error) {
      if (error instanceof postgres.PostgresError && error.code === 'PQA01') throw new PublisherScopeViolation();
      throw error;
    }
  };

  return { rpc, close: () => sql.end({ timeout: 6 }) };
}
