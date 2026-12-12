# App SQL workbench

The workbench lives in App settings → Runtime & data → Online data. App operators with `write` or `admin` can inspect table structure and indexes, run a single read-only SELECT, or estimate its plan. The table browser and the CLI's [existing RDS diagnostics](app-rds-diagnostics.md) do not depend on workbench configuration.

## Enable SQL for an App

Configure each participating Cloud API replica with the following values in the App's infrastructure profile. Keep the database URLs, reader passwords and coordination key in the deployment's secret store.

| Setting | Purpose |
| --- | --- |
| `APPS_DB_ADMIN_URL` | Existing App database endpoint and catalog guard login. The guard takes short, App-local table locks using fixed SQL. |
| `APPS_SQL_WORKBENCH_CONTROL_URL` | Direct or session-capable PostgreSQL connection to a dedicated control database. Replicas sharing an admission limit use the same database and login. Keep that database inaccessible to App runtime and reader roles. The control login needs `track_activities=on` so it can locate its own operations. |
| `APPS_SQL_WORKBENCH_COORDINATION_KEY` | Random secret of at least 32 bytes, identical across participating replicas. |
| `APPS_SQL_WORKBENCH_ROLE_PASSWORDS` | JSON object whose keys are enabled App UUIDs and whose values are their separate SQL reader passwords. A missing key disables query and estimate for that App. |
| `APPS_SQL_WORKBENCH_LOGGING_VERIFIED` | Set to `1` after verifying that provider and gateway query capture are disabled for the reader connections. |

Use PostgreSQL 17 for the reader backend. Derive the reader login as `app_sql_<app UUID with underscores instead of hyphens>`. The workbench uses the App's existing organization database and App schema names. Provision a distinct `LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS` role with a connection limit of 1 or 2. Grant `USAGE` on the App schema and `SELECT` on the intended App tables, and no role membership, object ownership or grant options. Apply the same grants to new tables during migrations if they should be queryable. The workbench verifies the effective grants in each transaction. Validate that privileges inherited from `PUBLIC` meet those checks before configuring the App.

For the reader role verify `temp_file_limit` is at most 64 MiB. Verify `log_statement=none`, `log_duration=off`, `log_min_duration_sample=-1`, `log_transaction_sample_rate=0`, and `log_min_messages=panic` on a fresh reader connection. The `panic` threshold filters routine slow-statement, error-statement and lock-wait messages from the PostgreSQL server log. Where loaded, disable `auto_explain`, pgAudit statement and object auditing, and `pg_stat_statements` capture for this login. Before marking logging verified, use disposable queries with distinctive synthetic markers to check database, gateway and provider capture, including slow and failed queries. The Cloud API audit event contains caller and App IDs, operation kind, elapsed time, outcome, and result counts. It excludes the literal and the result contents.

Keep DDL privileges with the authorized App migration and provisioning roles. The engine allows ordinary App tables and a bounded subset of scalar expressions and built-ins. Tables with row security, expression or partial indexes, custom indexed operators, custom column types, partitions, rules or other unsupported dependencies can still be inspected with the table browser. Query and plan requests referencing them are rejected.

## Verify an enabled App

1. In a disposable or approved test App, verify an indexed SELECT, an empty result, and a query exceeding the display cap. The workbench limits input to 16 KiB, output to 200 rows and 512 KiB, and long cells to 4,096 characters.
2. Verify an estimated plan and check that it contains estimated costs and rows. The query path uses a 5-second transaction budget, the estimate path 2 seconds, and both use a 500 ms lock timeout.
3. Cancel a running query through a different Cloud API replica. The original request reports cancellation. Start a new operation after the original request settles. Use a fresh operation UUID for each new request.
4. Check that the enabled App cannot query another App's schema, and that a member with App `read` receives the same response as a caller without access. Verify that table structure and indexes open independently of the SQL editor.

To disable query and estimate for an App, remove its reader secret from the infrastructure profile. The existing table browser and its metadata views continue to use their existing connection and access checks.
