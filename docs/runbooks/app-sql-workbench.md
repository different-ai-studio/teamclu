# App SQL workbench

The workbench lives in App settings → Runtime & data → Online data. App operators with `write` or `admin` can inspect table structure and indexes, run a single read-only SELECT, or estimate its plan. The table browser and the CLI's [existing RDS diagnostics](app-rds-diagnostics.md) do not depend on workbench configuration.

## Enable SQL for an App

Configure each participating Cloud API replica with the following values in the App's infrastructure profile. Keep the database URLs, reader passwords and coordination key in the deployment's secret store.

| Setting | Purpose |
| --- | --- |
| `APPS_DB_ADMIN_URL` | Existing App database endpoint and catalog guard login. The guard takes short, App-local table locks using fixed SQL. |
| `APPS_SQL_WORKBENCH_CONTROL_URL` | Direct or session-capable PostgreSQL connection to a dedicated control database. Replicas sharing an admission limit use the same database and login. Keep that database inaccessible to App runtime and reader roles. The control login needs `track_activities=on` so it can locate its own operations. |
| `APPS_SQL_WORKBENCH_COORDINATION_KEY` | Random secret of at least 32 bytes, identical across participating replicas. |
| `APPS_SQL_WORKBENCH_READER_KEY` | Optional, stable 32-byte random key encoded as 64 hex digits. Enables automatic reader provisioning for the profile. Store it as a secret shared across Cloud API replicas and the backfill command. Keep it separate from the coordination key. |
| `APPS_SQL_WORKBENCH_ROLE_PASSWORDS` | App UUID to manually configured reader password. These entries take precedence over derived credentials. Set an entry to `null` to disable SQL for that App even on an automatic profile. |
| `APPS_SQL_WORKBENCH_LOGGING_VERIFIED` | Set to `1` after verifying that provider and gateway query capture are disabled for the reader connections. |

Use PostgreSQL 17 for the reader backend. The login is `app_sql_<app UUID with underscores instead of hyphens>`. Readers use the App's organization database and schema. Give each reader `LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, a connection limit of 1 or 2, `USAGE` on the App schema and `SELECT` on eligible tables. The workbench verifies the effective grants in each transaction, including privileges inherited from `PUBLIC`.

For the reader role verify `temp_file_limit` is at most 64 MiB. Verify `log_statement=none`, `log_duration=off`, `log_min_duration_sample=-1`, `log_transaction_sample_rate=0`, and `log_min_messages=panic` on a fresh reader connection. The `panic` threshold filters routine slow-statement, error-statement and lock-wait messages from the PostgreSQL server log. Where loaded, disable `auto_explain`, pgAudit statement and object auditing, and `pg_stat_statements` capture for this login. Before marking logging verified, use disposable queries with distinctive synthetic markers to check database, gateway and provider capture, including slow and failed queries. The Cloud API audit event contains caller and App IDs, operation kind, elapsed time, outcome, and result counts. It excludes the literal and the result contents.

Keep DDL privileges with the authorized App migration and provisioning roles. The engine allows ordinary App tables and a bounded subset of scalar expressions and built-ins. Tables with row security, expression or partial indexes, custom indexed operators, custom column types, partitions, rules or other unsupported dependencies can still be inspected with the table browser. Query and plan requests referencing them are rejected.

## Automatic reader provisioning

Enable `APPS_SQL_WORKBENCH_READER_KEY` for a profile after verifying its shared control database, PostgreSQL and provider/gateway logging configuration. The profile's provisioner must be able to create and configure reader roles, grant schema usage, and grant table privileges directly or through the App's runtime role. Check these capabilities on a synthetic App before enabling the profile. The key must remain stable: rotating it by itself makes automatic reader logins fail. Preserve an existing manual entry in `APPS_SQL_WORKBENCH_ROLE_PASSWORDS` if it should keep using its existing login.

Data App database initialization provisions the reader and App runtime login together. Deploy finalization reconciles the grants after the App migrations have run. It grants only eligible tables in that App's schema, revokes direct `SELECT` on tables that become ineligible, excludes `_teamclu_` tables, and never configures broad default privileges. Manually configured readers keep their existing credentials and grants; exclude those Apps from automatic backfill. Apps without an initialized reader cannot run queries or estimates, and all queries still pass the live role and logging checks.

For existing data Apps, prepare a trusted inventory from the platform App records, containing `orgId`, `appId`, and `slug` for the Apps on a single profile. From the built Cloud API, load only that profile's existing environment and run:

```bash
node dist/ops/backfill-app-sql-readers.js --check inventory.json
node dist/ops/backfill-app-sql-readers.js --apply inventory.json
```

`--check` reports whether each reader exists without creating it. `--apply` provisions or reconciles each App in its own transaction, then verifies a synthetic query on its actual reader login. Re-running keeps working passwords intact. The command exits nonzero if any App fails and emits only App IDs and statuses. The manifest contains no credentials.

## Verify an enabled App

1. In a disposable or approved test App, verify an indexed SELECT, an empty result, and a query exceeding the display cap. The workbench limits input to 16 KiB, output to 200 rows and 512 KiB, and long cells to 4,096 characters.
2. Verify an estimated plan and check that it contains estimated costs and rows. The query path uses a 5-second transaction budget, the estimate path 2 seconds, and both use a 500 ms lock timeout.
3. Cancel a running query through a different Cloud API replica. The original request reports cancellation. Start a new operation after the original request settles. Use a fresh operation UUID for each new request.
4. Check that the enabled App cannot query another App's schema, and that a member with App `read` receives the same response as a caller without access. Verify that table structure and indexes open independently of the SQL editor.

To disable query and estimate for an App, set its `APPS_SQL_WORKBENCH_ROLE_PASSWORDS` entry to `null` in the infrastructure profile. This prevents Cloud API access and automatic reconciliation. If the reader login itself needs to be deactivated, disable it through the database operator as well. The existing table browser and metadata views continue to work.
