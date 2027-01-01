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

### Verify a Dev release after a DBA intervention

The planner reads the last Cloud API GitOps ledger checkpoint. A file already
committed by the DBA can therefore still appear in the next release plan.
Before releasing, independently verify the approved file digest, installed
definition, privileges, reader access and unique ledger entry. The runner
checks filenames only when deciding which files to skip.

Confirm the recorded files form a contiguous prefix of the new plan and
that excluding them reproduces the checkpoint count and MD5. Stop on drift.
For each such file, verify `skip <filename>` in the new apply Job log.
That branch runs neither the SQL nor reader reconciliation. Require
`dev final migration ledger verified`, then compare the new Cloud API
release ledger with the independently verified result before closing the
release. Never advance the GitOps checkpoint by hand.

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
