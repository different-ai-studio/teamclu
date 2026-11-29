#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
temp_dir="$(mktemp -d /private/tmp/teamclu-ops-mcp-db.XXXXXX)"
db_dir="$temp_dir/pg"
port=55439
cleanup() {
  pg_ctl -D "$db_dir" stop -m immediate >/dev/null 2>&1 || true
  rm -rf "$temp_dir"
}
trap cleanup EXIT
initdb -D "$db_dir" -A trust -U ops_test_admin >/dev/null
pg_ctl -D "$db_dir" -o "-c listen_addresses='' -k $temp_dir -p $port" -l "$temp_dir/postgres.log" start >/dev/null
export PGHOST="$temp_dir" PGPORT="$port" PGUSER=ops_test_admin
createdb teamclu_test
psql -d teamclu_test -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE SCHEMA _selfhost;
CREATE SCHEMA amux;
CREATE TABLE _selfhost.schema_migrations(filename text PRIMARY KEY, applied_at timestamptz DEFAULT now(), private_note text);
INSERT INTO _selfhost.schema_migrations(filename, private_note) VALUES ('20261128_first.sql', 'must stay hidden');
CREATE TABLE _selfhost.other_private(value text);
INSERT INTO _selfhost.other_private VALUES ('hidden');
CREATE ROLE studio_test NOLOGIN;
GRANT USAGE ON SCHEMA _selfhost TO studio_test;
GRANT SELECT ON _selfhost.schema_migrations TO studio_test;
SQL
psql -d teamclu_test -v ON_ERROR_STOP=1 -f "$root/services/ops-mcp/sql/ledger-reader-forward.sql" >/dev/null
psql -d teamclu_test -v ON_ERROR_STOP=1 -f "$root/services/ops-mcp/sql/ledger-reader-forward.sql" >/dev/null
reader_settings="$(PGUSER=teamclu_mcp_reader psql -d teamclu_test -Atc "SELECT current_user, current_setting('default_transaction_read_only')")"
[[ "$reader_settings" == "teamclu_mcp_reader|on" ]]
createdb -T teamclu_test teamclu_mcp_restricted_test
psql -d teamclu_mcp_restricted_test -v ON_ERROR_STOP=1 -c "UPDATE _selfhost.schema_migrations SET filename = '20261128_restricted.sql'" >/dev/null
psql -d teamclu_mcp_restricted_test -v ON_ERROR_STOP=1 -f "$root/services/ops-mcp/sql/ledger-reader-forward.sql" >/dev/null
PGUSER=teamclu_mcp_reader node --input-type=module <<'JS' >/dev/null
import postgres from 'postgres';
import { verifyReader } from './dist/server.js';
import { callTool } from './dist/tools.js';
const connect = (database) => postgres({ host: process.env.PGHOST,
  port: Number(process.env.PGPORT), username: process.env.PGUSER, database, max: 1 });
const db = connect('teamclu_test');
const restricted = connect('teamclu_mcp_restricted_test');
try {
  await verifyReader(db, 'teamclu_test');
  await verifyReader(restricted, 'teamclu_mcp_restricted_test');
  const result = await callTool(
    { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1 },
    'list_teamclu_migrations',
    { environment: 'isolated', prefix: '20261128_', limit: 10 },
    { members: [{ corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1, roles: ['maintainer'] }] },
    { isolated: db },
  );
  if (result.length !== 1 || result[0].filename !== '20261128_first.sql') {
    throw new Error('fixed ledger query returned unexpected rows');
  }
  const operator = { corpId: 'wwcorpa', userId: 'bob', subject: 'wecom:wwcorpa:bob', authEpoch: 1 };
  const operatorRows = await callTool(operator, 'list_teamclu_migrations',
    { environment: 'restricted_test' }, { members: [{ ...operator, roles: ['prod_ops'] }] },
    { isolated: db, restricted_test: restricted });
  if (operatorRows.length !== 1 || operatorRows[0].filename !== '20261128_restricted.sql') {
    throw new Error('restricted query did not use the separate fixture database');
  }
} finally { await Promise.all([db.end(), restricted.end()]); }
JS
reader_query="SET ROLE teamclu_mcp_reader; SELECT filename, applied_at FROM _selfhost.schema_migrations"
psql -d teamclu_test -v ON_ERROR_STOP=1 -Atc "$reader_query" | grep -q '20261128_first.sql'
for denied in   "SET ROLE teamclu_mcp_reader; SELECT private_note FROM _selfhost.schema_migrations"   "SET ROLE teamclu_mcp_reader; SELECT * FROM _selfhost.other_private"   "SET ROLE teamclu_mcp_reader; INSERT INTO _selfhost.schema_migrations(filename) VALUES ('bad.sql')"   "SET ROLE teamclu_mcp_reader; UPDATE _selfhost.schema_migrations SET filename = 'bad.sql'"; do
  if psql -d teamclu_test -v ON_ERROR_STOP=1 -Atc "$denied" >/dev/null 2>&1; then
    echo "unexpected reader permission" >&2
    exit 1
  fi
done
psql -d teamclu_test -v ON_ERROR_STOP=1 -Atc "SET ROLE studio_test; SELECT private_note FROM _selfhost.schema_migrations" | grep -q 'must stay hidden'
dropdb teamclu_mcp_restricted_test
psql -d teamclu_test -v ON_ERROR_STOP=1 -f "$root/services/ops-mcp/sql/ledger-reader-rollback.sql" >/dev/null
echo "isolated PostgreSQL ledger ACL: passed"
