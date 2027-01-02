#!/bin/sh
set -eu
export LC_ALL=C

die() {
    printf 'psql migration: %s\n' "$1" >&2
    exit 1
}

case "${1:-apply}" in
    apply) apply=1 ;;
    preflight) apply=0 ;;
    *) die 'expected apply or preflight' ;;
esac

: "${EXPECTED_DB_HOST:?}"
: "${EXPECTED_DB_NAME:?}"
: "${EXPECTED_DB_USER:?}"
: "${EXPECTED_LEDGER_COUNT:?}"
: "${EXPECTED_LEDGER_MD5:?}"
migration_role=${MIGRATION_DB_ROLE:-$EXPECTED_DB_USER}
verify_dev_final_ledger=${DB_VERIFY_DEV_FINAL_LEDGER:-0}
strict_owner=0
prod_host=pgm-bp1n4sjje3fnz86a.rwlb.rds.aliyuncs.com
dev_host=pgm-bp1611o8377gf3x6.rwlb.rds.aliyuncs.com
if [ "$EXPECTED_DB_HOST" = "$prod_host" ]; then
    [ "$EXPECTED_DB_USER" = teamclu_platform_admin ] &&
        [ "$EXPECTED_DB_NAME" = teamclu_platform ] &&
        [ "${MIGRATION_DB_ROLE:-}" = teamclu_migration_owner ] &&
        [ "$verify_dev_final_ledger" = 0 ] || die 'invalid Prod role contract'
    strict_owner=1
elif [ "$EXPECTED_DB_HOST" = "$dev_host" ] || [ "$verify_dev_final_ledger" = 1 ]; then
    [ "$EXPECTED_DB_HOST" = "$dev_host" ] &&
        [ "$EXPECTED_DB_USER" = teamclu_platform_admin ] &&
        [ "$EXPECTED_DB_NAME" = teamclu_platform ] &&
        [ "${MIGRATION_DB_ROLE:-}" = teamclu_migration_owner ] &&
        [ "$verify_dev_final_ledger" = 1 ] || die 'invalid Dev role contract'
    strict_owner=1
fi
case "$verify_dev_final_ledger" in
    0|1) ;;
    *) die 'invalid final ledger verification option' ;;
esac
if [ "${PGHOST:-}" != "$EXPECTED_DB_HOST" ] ||
   [ "${PGDATABASE:-}" != "$EXPECTED_DB_NAME" ] ||
   [ "${PGUSER:-}" != "$EXPECTED_DB_USER" ]; then
    die 'database connection settings do not match the release target'
fi
printf '%s\n' "$EXPECTED_LEDGER_COUNT" | grep -Eq '^[1-9][0-9]*$' ||
    die 'expected a nonempty predecessor ledger'
printf '%s\n' "$EXPECTED_LEDGER_MD5" | grep -Eq '^[a-f0-9]{32}$' ||
    die 'invalid predecessor ledger digest'

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "${MIGRATIONS_DIR:-/migration}"
if [ ! -s migrations.sha256 ] ||
   grep -Evq '^[a-f0-9]{64}  [0-9]{14}_[A-Za-z0-9_]+\.sql$' migrations.sha256; then
    die 'invalid migration checksum manifest'
fi
filenames=$(awk '{print $2}' migrations.sha256)
if [ "$(printf '%s\n' "$filenames" | sort -u)" != "$filenames" ]; then
    die 'migration filenames must be unique and sorted'
fi
if ! sha256sum -c migrations.sha256; then
    die 'migration bundle checksum mismatch'
fi
release_files=$(printf '%s\n' "$filenames" | paste -sd , -)

# Only the production identity may consume adapters baked into this image.
# A mounted release plan still selects canonical SQL, never replacement SQL.
prod_adapters=0
if [ "$EXPECTED_DB_HOST" = "$prod_host" ]; then
    (cd "$here/prod" && sha256sum -c outputs.sha256 >/dev/null) ||
        die 'invalid production adapter bundle'
    inputs=$(awk '{print $2}' "$here/prod/inputs.sha256")
    outputs=$(awk '{print $2}' "$here/prod/outputs.sha256")
    [ -n "$inputs" ] && [ "$inputs" = "$outputs" ] ||
        die 'production adapter inventory mismatch'
    for filename in $filenames; do
        if [ -f "$here/prod/$filename" ]; then
            printf '%s\n' "$outputs" | grep -Fxq "$filename" ||
                die 'unlisted production adapter'
            grep -Fxq "$(sha256sum "$filename")" "$here/prod/inputs.sha256" ||
                die 'production adapter input mismatch'
            prod_adapters=1
        fi
    done
fi

# Only the image supplies executable plans. Nothing mounted can select an owner.
unified_files=''
privileged=teamclu_platform_function_owner
if [ "$strict_owner" = 1 ]; then
    if [ "$EXPECTED_DB_HOST" = "$dev_host" ]; then
        privileged=teamclu_dev_platform_function_owner
    fi
    u="$here/unified"
    [ -f "$u/outputs.sha256" ] && [ -f "$u/legacy.sha256" ] && [ -s "$u/steps.sql" ] ||
        die 'missing unified plan inventory'
    if [ -s "$u/outputs.sha256" ]; then
        (cd "$u" && sha256sum -c outputs.sha256 >/dev/null) || die 'invalid unified plan'
    fi
    for filename in $filenames; do
        digest=$(sha256sum "$filename")
        if grep -Fqx "$digest" "$u/legacy.sha256"; then continue; fi
        grep -Fqx "$(cd "$u" && sha256sum "$filename.json")" "$u/outputs.sha256" &&
            grep -Fq "{\"file\":\"$filename\",\"hash\":\"${digest%% *}\"," "$u/$filename.json" ||
            die "missing or mismatched unified plan: $filename"
        unified_files="$unified_files $filename"
    done
fi

# Construct a nested block, not a psql include. SQL in the JSON is always data.
plan_block() {
    writing=$1
    shift
    cat <<SQL
declare
  writing constant boolean := $writing;
  privileged constant name := '$privileged';
  recorded text[] := '{}';
  plans jsonb := convert_from(decode('$( {
    printf '['
    separator=''
    for file in "$@"; do
        printf '%s' "$separator"
        cat "$u/$file.json"
        separator=,
    done
    printf ']'
  } | base64)','base64'),'UTF8')::jsonb;
SQL
    if [ "$writing" = false ]; then
        cat <<'SQL'
begin
  select coalesce(array_agg(filename),'{}') into recorded from _selfhost.schema_migrations;
  set local role teamclu_migration_owner;
SQL
    else
        echo 'begin'
    fi
    cat "$u/steps.sql"
    echo 'end;'
}

driver=$(mktemp)
trap 'rm -f "$driver"' EXIT
{
    cat <<'SQL'
SELECT current_database() = :'expected_database'
   AND session_user = :'expected_user'
   AND current_user = :'expected_user'
   AND NOT pg_is_in_recovery() AS target_matches
\gset
\if :target_matches
\else
DO $$ BEGIN RAISE EXCEPTION 'database identity does not match the release target'; END $$;
\endif

SELECT pg_try_advisory_lock(hashtextextended('_selfhost.schema_migrations', 0)) AS got_lock
\gset
\if :got_lock
\else
DO $$ BEGIN RAISE EXCEPTION 'another psql migration is running'; END $$;
\endif

WITH ledger AS (
    SELECT filename, filename = ANY(string_to_array(:'release_files', ',')) AS in_release
    FROM _selfhost.schema_migrations
),
summary AS (
    SELECT count(*) FILTER (WHERE NOT in_release) AS predecessor_count,
           md5(string_agg(filename, chr(10) ORDER BY filename COLLATE "C")
               FILTER (WHERE NOT in_release)) AS predecessor_md5,
           ARRAY(SELECT filename FROM ledger WHERE in_release ORDER BY filename COLLATE "C") AS already_applied
    FROM ledger
)
SELECT predecessor_count = :'ledger_count'::bigint
   AND coalesce(predecessor_md5, '') = :'ledger_md5'
   AND already_applied = (string_to_array(:'release_files', ','))[1:cardinality(already_applied)]
   AS history_matches
FROM summary
\gset
\if :history_matches
\else
DO $$ BEGIN RAISE EXCEPTION 'migration history does not match the release predecessor or prefix'; END $$;
\endif

SELECT has_column_privilege(current_user, '_selfhost.schema_migrations', 'filename', 'INSERT')
    AS ledger_writable
\gset
\if :ledger_writable
\else
DO $$ BEGIN RAISE EXCEPTION 'database login cannot record migration filenames'; END $$;
\endif

SELECT current_database() AS database_name, current_user AS database_role,
       inet_server_addr() AS server_address, inet_server_port() AS server_port,
       (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls;
BEGIN READ ONLY;
SET LOCAL ROLE :"migration_role";
\if :strict_owner
DO $$ BEGIN
    IF session_user <> 'teamclu_platform_admin' OR current_user <> 'teamclu_migration_owner'
      THEN RAISE EXCEPTION 'wrong migration identity'; END IF;
    IF to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()') IS NULL
       OR NOT has_schema_privilege('amux','CREATE')
       OR NOT has_schema_privilege('public','CREATE')
       OR NOT has_schema_privilege('ops_mcp_reader_admin','USAGE')
       OR NOT has_function_privilege('ops_mcp_reader_admin.reconcile_business_reads()','EXECUTE')
       OR NOT has_table_privilege('ops_mcp_reader_admin.frozen_read_scope','SELECT')
       OR NOT has_table_privilege('ops_mcp_reader_admin.frozen_read_scope','INSERT')
       OR NOT has_table_privilege('ops_mcp_reader_admin.frozen_read_scope','UPDATE')
       OR NOT has_table_privilege('ops_mcp_reader_admin.frozen_read_scope','DELETE')
    THEN RAISE EXCEPTION 'owner privilege drift'; END IF;
END $$;
SET LOCAL ROLE NONE;
DO $$ BEGIN IF session_user <> 'teamclu_platform_admin' OR current_user <> session_user
      THEN RAISE EXCEPTION 'wrong ledger identity'; END IF; END $$;
\else
SELECT current_user AS migration_role;
\endif
\if :prod_adapters
DO $$ BEGIN
    IF NOT pg_has_role(session_user,'teamclu_platform_function_owner','SET')
       OR pg_has_role('teamclu_migration_owner','teamclu_platform_function_owner','SET')
       OR pg_has_role('teamclu_migration_owner','teamclu_platform_admin','SET')
       OR has_schema_privilege('teamclu_platform_function_owner','amux','CREATE')
       OR NOT has_column_privilege('teamclu_platform_function_owner','auth.users','id','SELECT')
       OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='teamclu_platform_function_owner'
                      AND rolbypassrls AND NOT rolcanlogin AND NOT rolsuper)
       OR NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='app_api_writer'
                      AND nspowner='teamclu_migration_owner'::regrole)
       OR NOT EXISTS (SELECT FROM pg_extension WHERE extname='btree_gist'
                      AND extnamespace='extensions'::regnamespace)
    THEN RAISE EXCEPTION 'production adapter prerequisite drift'; END IF;
END $$;
\endif
SQL
    if [ -n "$unified_files" ]; then
        echo 'DO $plan$'
        plan_block false $unified_files
        echo '$plan$;'
    fi
    cat <<'SQL'
ROLLBACK;
\if :apply
SQL

    owner_check=''
    ledger_check=''
    if [ "$strict_owner" = 1 ]; then
        owner_check=$(cat <<'CHECK'
    IF session_user <> 'teamclu_platform_admin' OR current_user <> 'teamclu_migration_owner'
      THEN RAISE EXCEPTION 'wrong migration identity'; END IF;
CHECK
)
        ledger_check=$(cat <<'CHECK'
DO $$ BEGIN IF session_user <> 'teamclu_platform_admin' OR current_user <> session_user
      THEN RAISE EXCEPTION 'wrong ledger identity'; END IF; END $$;
CHECK
)
    fi
    for filename in $filenames; do
        source_file=$filename
        if [ "$prod_adapters" = 1 ] && [ -f "$here/prod/$filename" ]; then
            source_file="$here/prod/$filename"
        fi
        case " $unified_files " in
            *" $filename "*)
                encoded_sql=$( { echo 'do $steps$'; plan_block true "$filename"; echo '$steps$;'; } | base64)
                ;;
            *) encoded_sql=$(base64 <"$source_file") ;;
        esac
        # Server-side EXECUTE rejects embedded transaction control and psql
        # commands. Encode the file so its contents cannot break the wrapper.
        cat <<SQL
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SELECT EXISTS(SELECT FROM _selfhost.schema_migrations WHERE filename = '$filename') AS recorded
\gset
\if :recorded
\echo skip $filename
\else
\echo apply $filename
SET LOCAL ROLE :"migration_role";
DO \$teamclu\$
BEGIN
$owner_check
    EXECUTE convert_from(decode('$encoded_sql', 'base64'), 'UTF8');
$owner_check
    IF $strict_owner = 1 THEN
        PERFORM ops_mcp_reader_admin.reconcile_business_reads();
    ELSIF to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()') IS NOT NULL THEN
        PERFORM ops_mcp_reader_admin.reconcile_business_reads();
    END IF;
END;
\$teamclu\$;
SET LOCAL ROLE NONE;
$ledger_check
INSERT INTO _selfhost.schema_migrations(filename) VALUES ('$filename');
\endif
COMMIT;
SQL
    done

    cat <<'SQL'
\if :verify_dev_final_ledger
WITH expected AS (SELECT string_to_array(:'release_files', ',') AS files),
ledger AS (
    SELECT filename, filename = ANY(expected.files) AS in_release
    FROM _selfhost.schema_migrations CROSS JOIN expected
)
SELECT count(*) FILTER (WHERE NOT in_release) = :'ledger_count'::bigint
   AND md5(string_agg(filename, chr(10) ORDER BY filename COLLATE "C")
       FILTER (WHERE NOT in_release)) = :'ledger_md5'
   AND ARRAY(SELECT filename FROM ledger WHERE in_release ORDER BY filename COLLATE "C")
       = string_to_array(:'release_files', ',')
    AS final_ledger_matches
FROM ledger
\gset
\if :final_ledger_matches
\echo dev final migration ledger verified
\else
DO $$ BEGIN RAISE EXCEPTION 'final migration ledger differs from the planned release'; END $$;
\endif
\endif
NOTIFY pgrst, 'reload schema';
\echo psql migration complete
\else
\echo psql migration preflight passed
\endif
SQL
} >"$driver"

psql -X --no-password --set=ON_ERROR_STOP=1 --set=VERBOSITY=terse \
    --set=expected_database="$EXPECTED_DB_NAME" --set=expected_user="$EXPECTED_DB_USER" \
    --set=prod_adapters="$prod_adapters" --set=migration_role="$migration_role" \
    --set=ledger_count="$EXPECTED_LEDGER_COUNT" --set=ledger_md5="$EXPECTED_LEDGER_MD5" \
    --set=release_files="$release_files" --set=apply="$apply" \
    --set=strict_owner="$strict_owner" --set=verify_dev_final_ledger="$verify_dev_final_ledger" --file="$driver"
