# Hangzhou platform database migrations

The ACK Job applies reviewed incremental SQL to the existing platform RDS and
records it in `_selfhost.schema_migrations`. See the
[Hangzhou release runbook](../../docs/release/hangzhou-production.md) for
production release selection, approval, verification, and retry.

The [production publishing workflow](../../.github/workflows/prod-images.yml)
uses `sh stage-image.sh NEW_DIRECTORY` to stage the Dockerfile, runner, and
canonical top-level public SQL in a dedicated build context. It publishes a
digest and the image's SHA-256 inventory. The release ConfigMap mounts the
reviewed subset at `/release/migrations.sha256`. The image accepts `preflight`
and `apply`, and verifies the subset against the image before connecting.
Set `MIGRATION_PLAN_FILE` to use a different mount path.

Set `EXPECTED_DB_HOST`, `EXPECTED_DB_NAME`, and `EXPECTED_DB_USER` to reviewed
target values. Set `EXPECTED_LEDGER_COUNT` and `EXPECTED_LEDGER_MD5` from the
reviewed predecessor ledger. Preflight verifies the identity, predecessor
ledger, and the login's ability to insert ledger filenames and switch to
`MIGRATION_DB_ROLE`. Use the same immutable batch when switching to `apply`.

Each file runs as the DDL role inside a transaction. The runner switches back
to the login to insert the ledger row before committing. A retry accepts only
a contiguous applied prefix of the approved batch. Commands that manage
their own transactions or require execution outside a transaction need a
separately reviewed procedure. The runner sends a PostgREST schema reload
notification after applying the batch.

Run `sh deploy/db-migrate-psql/tests/bundle.sh` for bundle selection checks.
Run `bash deploy/db-migrate-psql/tests/integration.sh` with PostgreSQL 17 on
`PATH` for the transaction, failure recovery, and target checks.

## Automatic ops-mcp business read grants

For deployments using the legacy business_scope model, for a new platform table in `amux` or `public` containing only business data,
classify the table in the same migration. The exact marker can be a line in
an existing table comment.

```sql
COMMENT ON TABLE amux.example_business IS 'ops-mcp-reader: business';
```

Once the database reader is bootstrapped, the runner syncs that reader's
`SELECT` and RLS policy before recording the migration. New business columns
on a whole-table grant are readable automatically. If a business table also
stores credentials, record its allowed business columns in
`ops_mcp_reader_admin.business_scope` during the same migration. Keep
credential-only tables unclassified. The migration role also preserves
existing callable application roles for routines created with `PUBLIC`
execute rights and excludes the ops-mcp reader.

## Hangzhou dev releases

Dev requires the platform admin login, explicit `MIGRATION_DB_ROLE=teamclu_migration_owner`
and `DB_VERIFY_DEV_FINAL_LEDGER=1`. Coordinate the Dev renderer and database
ownership cutover before releasing this runner. Preflight and apply check the
role switch, then restore the login for ledger writes. Apply requires
`ops_mcp_reader_admin.reconcile_business_reads()` before recording each file.

Dev uses `dev_readers_auto` for full reads on ordinary and partitioned tables
in `amux` and `public` for the new MCP and Studio readers. The legacy Dev MCP
reader retains its `frozen_read_scope` exclusions.

See the [Hangzhou dev release guide](../../docs/release/hangzhou-dev.md#cloud-api-and-platform-db)
for the automatic release, retry, and verification procedure.

## Production migration identity

For the Hangzhou production host, both modes require an explicit
`MIGRATION_DB_ROLE=teamclu_migration_owner` with `teamclu_platform_admin`
as login to `teamclu_platform`. Leave the Dev ledger flag unset. Verify the
owner can perform DDL and reconcile reads before approving the first new
release. The runner checks the active role before DDL and reconciliation,
then resets to the administrator for the ledger insert. Do not reuse an
old administrator-only Job or plan.

Run `bash deploy/db-migrate-psql/tests/prod-role.sh` with PostgreSQL 17
tools as a non-root user. The fixture uses a private Unix socket and synthetic
SQL. PR CI also builds and tests the image without publishing it.

### Production owner compatibility

Staging requires Python 3.9+. Review `prod/inputs.sha256`, the inclusive
line ranges and function signatures in `prod/owners.tsv`, SQL fragments
and generated diff together. Run `sh tests/prod-compat.sh` from this
directory. Compare each canonical migration with its staged `prod/`
counterpart. Pin the image digest, canonical release subset and generated
`prod/outputs.sha256` for independent replay. Do not mount replacement SQL.

The production contract selects the baked variants for listed files only.
Dev still uses the canonical SQL. The ledger records the canonical filename.
The login writes the ledger, the migration owner runs ordinary DDL, and
each protected operation checks the signature and original owner before
switching locally. Temporary schema CREATE for the function owner is
revoked within the same transaction. The nested cleanup helper does not
grant the migration owner access to auth.users. The restore fix is a new
forward migration. Keep the original file unchanged.

Before applying, verify the approved role memberships, extension and
writer schema, then replay on a disposable predecessor with matching ACLs.
Preflight checks prerequisites, not every statement. On owner drift stop,
inspect the failed transaction and read back the ledger. Retry only the
same verified image and plan after correcting the cause. Committed files
are skipped. Never remove ledger rows to force a rerun. B1 entrypoints,
account upgrade privileges and Studio grants require separate review.

### Unified function migrations (local implementation)

The build host needs Node.js, npm and the locked PG17 parser dependencies in
`unified/package-lock.json`. The runtime still needs only the existing image.
`unified/legacy.sha256` freezes the 367 files from 0e4d18c8e. Do not append
new files to that list. Existing Prod adapters and their hashes are unchanged.
All other files receive an image-local JSON plan bound to the full filename
and original SHA-256. Review the SQL and generated steps together. Pin the
same image and release subset for preflight and apply.

For new files, use qualified, lowercase function names and explicit signatures.
Use CREATE FUNCTION for new invoker functions. CREATE OR REPLACE FUNCTION
requires an existing function with the same security mode. Keep GRANT and
REVOKE to one function signature per statement. Example for a new helper:

```sql
CREATE FUNCTION amux.example_helper(i integer)
RETURNS integer LANGUAGE sql AS $$ SELECT i + 1 $$;
REVOKE EXECUTE ON FUNCTION amux.example_helper(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION amux.example_helper(integer) TO teamclu_platform_function_owner;
```

In this specific EXECUTE grant/revoke the last role is logical. The runner
maps it to the Dev or Prod protected owner. Raw psql outside the runner
does not map that name. Explicitly test the intended caller on a disposable
database. No general role substitution is performed.

Only an existing protected amux SECURITY DEFINER function can trigger a
privileged switch. The schema must belong to the ordinary migration owner.
Check the direct PG17 grants and effective SET path before rollout.
Dev keeps inherited access and requires SET from teamclu_dev_dms_admin.
Prod keeps the bootstrap administrator's management-only grant separate
from the login's self-granted SET path. The runner never edits memberships.
The ordinary owner must neither inherit nor SET the protected role or admin. Other SQL
runs as the migration owner. Dynamic SQL, new privileged functions, owner
changes and native service objects are outside automatic routing. Preflight
does not statically prove function-body dependencies, runtime RLS visibility,
or distinguish a move between two otherwise eligible owners across Jobs.
Review those against the target snapshot before release. Migration sources
remain trusted code executed in an administrator session.

Run locally from this directory as a non-root user with PG17 tools:

```sh
(cd unified && npm ci --ignore-scripts --no-audit --no-fund)
node tests/unified-compile.cjs
bash tests/unified.sh
sh tests/bundle.sh
sh tests/prod-compat.sh
bash tests/prod-role.sh
bash tests/integration.sh
```

The unified test stages an isolated copy with two new same-timestamp
files. The private socket fixture exercises both host contracts, a historical
Prod adapter, role checks, rollback, committed-prefix retry and reader checks.
The synthetic reconciliation function checks identity and grants SELECT on
the sample table. It does not reproduce the live reconciliation function.

#### Dev rollout and recovery

The Dev baseline after #2929 has 371 ledger rows. The image inventory and
the environment ledger are separate sets. Resolve differences with the Dev
release planner, never by running every file. The partner capability packs
migration originally created a function with CREATE OR REPLACE. If starting
before that migration, use the historical release procedure up to the Dev
baseline first. The unified runner rejects a missing replacement target.
The three #2929 administrator-owned routines require the original owner
installation. Their enclosing DO block is not automatically routed.

CI stages two synthetic migrations outside the release context and runs
the cross-owner tests in an isolated PG17 container. A runner-only Dev
push also selects Cloud API. An empty SQL delta skips database Jobs, so
verify the real Job on the next approved nonempty batch. Recheck the
predecessor ledger, image digest and plan before release. Check owner, ACL,
reader access, temporary CREATE cleanup and the final filename ledger
afterwards. If a batch fails, stop and inspect the committed prefix. Revert
the runner change and rebuild for a compatible plan, or fix forward if
pending files require the new routing. Never replay a past apply Job.
