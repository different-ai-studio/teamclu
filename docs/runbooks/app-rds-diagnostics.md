# App RDS diagnostics

Operators with App `write` or `admin` access can read a 2-minute to 6-hour UTC window.

```sh
amuxd app data --id APP_ID rds --from 2026-12-11T09:00:00Z --to 2026-12-11T10:00:00Z -o file:rds-window.json
amuxd app data --id APP_ID explain banana_cache --column cache_key --value inventory
```

File output preserves the full window when stdout reaches the CLI output cap.

The Cloud API routes are `GET /v1/apps/{appId}/diagnostics/rds?from=…&to=…` and
`POST /v1/apps/{appId}/diagnostics/rds/explain`. Omit both filter fields to estimate a
table scan. The request accepts a table and an optional equality predicate.
The planner uses the App role, a read-only transaction, a 2-second statement
timeout and a 500 ms lock timeout. The response includes index definitions and
statistical estimates. Column statistics omit sampled values and histograms.

## Cloud API configuration

Set the values on the same infrastructure profile as the App database. Setting
`APPS_RDS_INSTANCE_ID` opts that profile into shared diagnostics.

| Variable | Value |
| --- | --- |
| `APPS_RDS_INSTANCE_ID` | PostgreSQL Serverless RDS ID |
| `APPS_RDS_REGION` | RDS region, defaults to `APPS_REGION` when omitted |
| `APPS_ALIYUN_CREDENTIAL_MODE=rrsa` | Reuse the App infrastructure workload identity with the required read grants |
| `APPS_RDS_ACCESS_KEY_ID`, `APPS_RDS_ACCESS_KEY_SECRET` | Alternative dedicated RAM credentials managed as server secrets |
| `APPS_DB_APP_URL`, `APPS_DB_ADMIN_URL` | Existing App runtime endpoint and App data connection |

Give the diagnostics identity read access to `rds:DescribeDBInstanceAttribute`,
`rds:DescribeDBInstancePerformance`, `rds:DescribeErrorLogs` and
`hdm:DescribeSlowLogRecords`. Restrict the RDS actions to the intended
instance ARN. DAS requires account-wide resource scope. Keep it disabled where
that scope has not been granted. The diagnostics code matches the configured
App connection hostname to the instance primary endpoint before querying logs.
The planner uses the existing Cloud API App data connection and role switch.

The RDS metrics and current RCU limits describe the shared instance. The provider
metric catalog identifies `db.rcu.rcu_by_cpu.avg` as RCU. The API reports the
observed sampling interval for each series and exposes missing disk latency as
unavailable. The RDS limits apply at observation time and can differ from the
limits in effect during a historical window.

DAS supplies statement templates and execution samples. The response includes
a row only when both its database and login role match the App. The shared
instance error endpoint uses the same identity check and returns fixed reason
codes. Each source reads at most three pages of 100 provider results. Status
`partial` signals incomplete retrieval. An empty App result means the checked
pages yielded no attributable entries. Schema does not form part of the log
attribution because the providers do not consistently report it.

## Acceptance

Use the deployed App's database URL hostname and verify the PostgreSQL
`current_database()`, `session_user`, and `current_schema()` in the approved
database channel. Select a time range containing a known incident. Confirm that
CPU and actual RCU have timestamps inside the window and that any SQL or error
sample has both expected identities. Run the estimated plan against a known
App-owned table. Record the time window, returned series granularity, scope and
missing evidence with the acceptance result.
