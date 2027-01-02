#!/bin/bash
# Host integration test. Only disposable PG17 private sockets, no cloud credentials.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d /tmp/unified.XXXXXX)
unset PGHOSTADDR PGSERVICE PGPASSWORD PGOPTIONS PGSERVICEFILE
export PGHOST=$work PGPORT=55323 PGUSER=teamclu_platform_admin PGDATABASE=teamclu_platform
export EXPECTED_DB_NAME=$PGDATABASE EXPECTED_DB_USER=$PGUSER MIGRATION_DB_ROLE=teamclu_migration_owner
export EXPECTED_LEDGER_COUNT=1
export FIXTURE_SOCKET=$work FIXTURE_PSQL=$(command -v psql)
initdb --no-locale -E UTF8 -D "$work/db" -U alicloud_rds_admin -A trust >/dev/null
pg_ctl -D "$work/db" -l "$work/log" -w -o "-h '' -k $work -p $PGPORT -c unix_socket_permissions=0700" start
trap 'pg_ctl -D "$work/db" -w -m fast stop && rm -rf "$work"' EXIT
sql() { "$FIXTURE_PSQL" -XqAt -U alicloud_rds_admin -v ON_ERROR_STOP=1 "$@"; }
cat > "$work/psql" <<'SH'
#!/bin/sh
set -eu
unset PGHOSTADDR
export PGHOST="${FIXTURE_SOCKET:?}"
exec "$FIXTURE_PSQL" "$@"
SH
chmod 700 "$work/psql"
image=$work/image
if [[ -n ${FIXTURE_IMAGE:-} ]]; then
  # The checksum rejection test edits only the disposable copy.
  cp -R "$FIXTURE_IMAGE" "$image"
  chmod u+w "$image/unified/20270102000000_a.sql.json"
else
  bash "$here/tests/stage-unified.sh" "$image"
fi
export MIGRATION_PLAN_FILE=$work/plan
run() {
  PATH="$work:$PATH" PGHOSTADDR=127.0.0.1 PGHOST="$EXPECTED_DB_HOST" sh ./image-entrypoint.sh "$1" > "$work/run" 2>&1 ||
    { cat "$work/run"; return 1; }
}
deny() {
  if run "$1" > "$work/error"; then echo "unexpected success: $2"; exit 1; fi
  grep -Fq "$2" "$work/error" || { cat "$work/error"; exit 1; }
}
assert() { [[ $(sql -c "select ($1)") == t ]] || { echo "failed: $1"; exit 1; }; }
sql -d postgres <<'SQL'
create role teamclu_platform_admin login;
create role teamclu_migration_owner nologin;
grant teamclu_migration_owner to teamclu_platform_admin with set true, inherit false;
create role teamclu_studio_reader;
create role teamclu_ops_mcp_reader;
create role service_role;
SQL
export EXPECTED_LEDGER_MD5=$(sql -d postgres -c "select md5('seed.sql')")
a=20270102000000_a.sql
b=20270102000000_b.sql
cd "$image"
(cd migrations && sha256sum "$a" "$b" > "$work/plan")
grep -q "$b.json" unified/outputs.sha256
for env in dev prod; do
  if [[ $env == dev ]]; then
    owner=teamclu_dev_platform_function_owner
    export DB_VERIFY_DEV_FINAL_LEDGER=1 EXPECTED_DB_HOST=pgm-bp1611o8377gf3x6.rwlb.rds.aliyuncs.com
  else
    owner=teamclu_platform_function_owner
    export DB_VERIFY_DEV_FINAL_LEDGER=0 EXPECTED_DB_HOST=pgm-bp1n4sjje3fnz86a.rwlb.rds.aliyuncs.com
  fi
  createdb -U alicloud_rds_admin "$PGDATABASE"
  sql -v owner="$owner" <<'SQL'
create role :owner nologin bypassrls;
create schema amux authorization teamclu_migration_owner;
grant usage on schema amux to :owner,service_role,teamclu_studio_reader,teamclu_ops_mcp_reader;
grant create on schema public to teamclu_migration_owner;
create schema _selfhost;
create table _selfhost.schema_migrations(filename text primary key,who name default current_user);
insert into _selfhost.schema_migrations(filename) values ('seed.sql');
grant usage on schema _selfhost to teamclu_platform_admin;
grant select,insert(filename) on _selfhost.schema_migrations to teamclu_platform_admin;
create schema ops_mcp_reader_admin;
create table ops_mcp_reader_admin.frozen_read_scope(blocked boolean);
grant usage on schema ops_mcp_reader_admin to teamclu_migration_owner;
grant select,insert,update,delete on ops_mcp_reader_admin.frozen_read_scope to teamclu_migration_owner;
create function ops_mcp_reader_admin.reconcile_business_reads() returns void language plpgsql as $$
begin
  if session_user <> 'teamclu_platform_admin' or current_user <> 'teamclu_migration_owner'
      or exists(select from ops_mcp_reader_admin.frozen_read_scope) then raise exception 'reconcile rejected'; end if;
  if to_regclass('amux.example') is not null then
    grant select on amux.example to teamclu_studio_reader,teamclu_ops_mcp_reader;
  end if;
end $$;
create table amux.amuxc_document_trash(id uuid);
create table amux.amuxc_files(id uuid);
create function amux.call_helper(i int) returns int security definer language sql as 'select 0';
alter function amux.call_helper(int) owner to :owner;
create function amux.call_helper(t text) returns text language sql as 'select t';
alter function amux.call_helper(text) owner to teamclu_migration_owner;
SQL
  cp "unified/$a.json" "$work/saved"
  echo ' ' >> "unified/$a.json"
  deny preflight 'invalid unified plan'
  cp "$work/saved" "unified/$a.json"
  # PG17 stores one membership per grantor. Model the Dev inherited
  # access and Prod ADMIN/SET edges separately, without granting MIG either.
  if [[ $env == dev ]]; then
    sql -c "create role teamclu_dev_dms_admin; grant $owner to teamclu_dev_dms_admin with admin true, inherit false, set false"
    sql -c "grant $owner to teamclu_platform_admin with inherit true, set false granted by teamclu_dev_dms_admin"
    deny preflight 'invalid SET'
    sql -c "grant $owner to teamclu_platform_admin with set true granted by teamclu_dev_dms_admin"
    assert "pg_has_role('teamclu_platform_admin','$owner','USAGE')"
  else
    sql -c "grant $owner to teamclu_platform_admin with admin true, inherit false, set false"
    deny preflight 'invalid SET'
    sql -c "grant $owner to teamclu_platform_admin with set true, inherit false granted by teamclu_platform_admin"
  fi
  deny preflight 'function missing'
  deny apply 'function missing'
  assert "to_regclass('amux.example') is null"
  sql -c "create function amux.amuxc_restore_document_trash(p_team_id uuid,p_trash_id uuid,p_actor_id uuid,p_dest_path text) returns table(path text, version integer, change_seq bigint) language sql security definer as 'select null::text,0,0::bigint'; alter function amux.amuxc_restore_document_trash(uuid,uuid,uuid,text) owner to $owner"
  if [[ $env == prod ]]; then
    # Exercise the frozen adapter, then restore the synthetic function stub.
    sql <<'SQL'
create schema auth;
grant usage on schema auth to teamclu_platform_admin;
create table auth.users(id uuid);
grant select(id) on auth.users to teamclu_platform_function_owner;
create schema app_api_writer authorization teamclu_migration_owner;
create schema extensions;
create extension btree_gist with schema extensions;
SQL
    grep '  20261231105000_document_trash_restore_scope.sql$' migrations/migrations.sha256 > "$work/legacy"
    MIGRATION_PLAN_FILE=$work/legacy run preflight
    MIGRATION_PLAN_FILE=$work/legacy run apply
    assert "(select prosrc like '%wrong team%' from pg_proc where oid='amux.amuxc_restore_document_trash(uuid,uuid,uuid,text)'::regprocedure)"
    assert "not has_schema_privilege('$owner','amux','CREATE')"
    echo 'PASS: original restore via frozen Prod adapter'
    export EXPECTED_LEDGER_COUNT=2
    export EXPECTED_LEDGER_MD5=$(sql -c "select md5(string_agg(filename,chr(10) order by filename collate \"C\")) from _selfhost.schema_migrations")
    sql -c "create or replace function amux.amuxc_restore_document_trash(p_team_id uuid,p_trash_id uuid,p_actor_id uuid,p_dest_path text) returns table(path text, version integer, change_seq bigint) language sql security definer as 'select null::text,0,0::bigint'"
  fi
  run preflight
  sql -c "grant $owner to service_role with set true, inherit false"
  deny preflight 'invalid SET'
  sql -c "revoke $owner from service_role"
  if [[ $env == dev ]]; then
    sql -c "grant $owner to teamclu_platform_admin with admin true granted by teamclu_dev_dms_admin"
    deny preflight 'invalid SET'
    sql -c "revoke admin option for $owner from teamclu_platform_admin granted by teamclu_dev_dms_admin"
    sql -c "grant $owner to teamclu_platform_admin with set true, inherit false"
    deny preflight 'invalid SET'
    sql -c "revoke $owner from teamclu_platform_admin granted by alicloud_rds_admin"
  else
    sql -c "grant $owner to teamclu_platform_admin with inherit true granted by teamclu_platform_admin"
    deny preflight 'invalid SET'
    sql -c "grant $owner to teamclu_platform_admin with inherit false granted by teamclu_platform_admin"
  fi
  sql -c "grant $owner to teamclu_migration_owner with set true, inherit false"
  deny preflight 'invalid SET'
  sql -c "revoke $owner from teamclu_migration_owner"
  sql -c "grant create on schema amux to $owner"
  deny preflight 'invalid SET'
  sql -c "revoke create on schema amux from $owner"
  sql -c 'alter function amux.call_helper(int) owner to alicloud_rds_admin'
  deny apply 'unexpected function owner'
  sql -c "alter function amux.call_helper(int) owner to $owner; insert into ops_mcp_reader_admin.frozen_read_scope values(true)"
  deny apply 'reconcile rejected'
  assert "amux.call_helper(1)=0 and not has_schema_privilege('$owner','amux','CREATE') and to_regclass('amux.example') is null and (select count(*)=$EXPECTED_LEDGER_COUNT from _selfhost.schema_migrations)"
  sql -c 'truncate ops_mcp_reader_admin.frozen_read_scope'
  # File A commits. A failure during B must preserve the prefix and allow retry.
  sql <<'SQL'
create function ops_mcp_reader_admin.fail_b() returns event_trigger language plpgsql as $$
begin raise exception 'blocked B'; end $$;
create event trigger fail_b on ddl_command_start when tag in ('ALTER TABLE')
execute function ops_mcp_reader_admin.fail_b();
SQL
  deny apply 'blocked B'
  assert "amux.call_helper(1)=2 and (select count(*)=$EXPECTED_LEDGER_COUNT+1 from _selfhost.schema_migrations)"
  sql -c 'drop event trigger fail_b'
  run preflight
  run apply
  run preflight
  run apply
  grep -q "skip $b" "$work/run"
  assert "amux.call_helper(1)=3 and amux.call_helper('unchanged'::text)='unchanged' and not has_schema_privilege('$owner','amux','CREATE')"
  assert "(select count(*)=$EXPECTED_LEDGER_COUNT+1 from _selfhost.schema_migrations where who='teamclu_platform_admin')"
  assert "(select proowner='$owner'::regrole and prosrc like '%wrong team%' from pg_proc where oid='amux.amuxc_restore_document_trash(uuid,uuid,uuid,text)'::regprocedure)"
  assert "(select relrowsecurity and relowner='teamclu_migration_owner'::regrole from pg_class where oid='amux.example'::regclass)"
  for reader in teamclu_studio_reader teamclu_ops_mcp_reader; do
    assert "not has_function_privilege('$reader','amux.helper(int)','EXECUTE') and not has_function_privilege('$reader','amux.call_helper(int)','EXECUTE') and has_column_privilege('$reader','amux.example','extra','SELECT') and not has_table_privilege('$reader','amux.example','UPDATE')"
    [[ $(sql -c "set role $reader; select extra from amux.example") == ok ]]
  done
  assert "has_function_privilege('service_role','amux.call_helper(int)','EXECUTE')"
  assert "has_function_privilege('service_role','amux.idempotent_helper(int)','EXECUTE') and amux.idempotent_helper(5)=15"
  assert "(select proowner='teamclu_migration_owner'::regrole and not prosecdef from pg_proc where oid='amux.idempotent_helper(int)'::regprocedure)"
  sql <<'SQL'
set role service_role;
select amux.call_helper(1);
reset role;
SQL
  echo "PASS: $env preflight, apply, restore, rollback, retry, ACLs"
  dropdb -U alicloud_rds_admin "$PGDATABASE"
done
