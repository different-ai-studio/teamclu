#!/bin/bash
# Add probes only in a disposable build context, never in the release inventory.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
image=${1:?expected new absolute output directory}
[[ $image == /* && ! -e $image ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/src/deploy/db-migrate-psql" "$work/src/services/supabase/migrations"
cp "$here/"{Dockerfile,runner.sh,stage-image.sh,image-entrypoint.sh} "$work/src/deploy/db-migrate-psql/"
cp -R "$here/prod" "$work/src/deploy/db-migrate-psql/"
mkdir "$work/src/deploy/db-migrate-psql/unified"
cp "$here"/unified/*.{json,cjs,sha256,sql} "$work/src/deploy/db-migrate-psql/unified/"
cp "$here"/../../services/supabase/migrations/*.sql "$work/src/services/supabase/migrations/"
cd "$work/src/services/supabase"
a=20270102000000_a.sql
b=20270102000000_b.sql
cat > "migrations/$a" <<'SQL'
-- 中文 offsets, first creation, overload and a reverse grant.
create table amux.example(id int);

create function amux.helper(i integer) returns integer language sql as $$select i+1;$$;
revoke all on function amux.helper(int) from public;
grant execute on function amux.helper(int) to teamclu_platform_function_owner;
create or replace function amux.idempotent_helper(i integer) returns integer language sql as $$select i+10;$$;
revoke all on function amux.idempotent_helper(int) from public;
grant execute on function amux.idempotent_helper(int) to service_role;
create or replace function amux.call_helper(i int) returns integer
  language plpgsql security definer set search_path=pg_catalog,pg_temp as $body$
  begin return amux.helper(i); end
  $body$;
comment on function amux.call_helper(int) is 'teamclu_platform_function_owner; unchanged';
revoke execute on function amux.call_helper(int) from public;
grant execute on function amux.call_helper(int) to service_role;
SQL
cat > "migrations/$b" <<'SQL'
create or replace function amux.helper(i int) returns integer language sql as $$select i+2$$;
alter table amux.example enable row level security;
alter table amux.example add column extra text;
create policy read_example on amux.example for select to teamclu_studio_reader, teamclu_ops_mcp_reader using (true);
insert into amux.example values (1,'ok');
SQL
# Exercise the exact historical replacement body under a fresh filename.
cat migrations/20261231105000_document_trash_restore_scope.sql >> "migrations/$b"
sh "$work/src/deploy/db-migrate-psql/stage-image.sh" "$image"
