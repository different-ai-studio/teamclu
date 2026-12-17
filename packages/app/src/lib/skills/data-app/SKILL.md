---
name: data-app
description: Use when developing or testing database behavior in a TeamClu data app, including changes to schemas, queries, or data-writing endpoints.
---

# Develop and test a TeamClu data app

The deployed app connects to Postgres through the platform-injected, server-only `DATABASE_URL`. For local tests, ignore any inherited or copied `DATABASE_URL`. Supply a new connection string explicitly for the disposable local Postgres you started, or explicitly select the in-process PGlite driver with `DATABASE_URL` unset. Confirm the test target before running migrations or writing fixtures.

## Choose a local database

1. If `docker info` succeeds against a local Docker engine running Linux containers, start a `postgres` container pinned to the same major version as the target environment's App Postgres. Confirm the major from platform documentation or the service owner. Give the container and its named volume a unique app- and checkout-specific name, and publish its port as `127.0.0.1:<unused-host-port>:5432`. Wait for readiness before running SQL. Stop the container to retain its data between runs. To reset after testing, remove that container and its named volume only. Prefer this path for any language and for tests that need real Postgres connections or extensions. Check required extensions in the chosen image.
2. With no usable local Docker engine, use `@electric-sql/pglite` for JS/TS when its SQL and extensions cover the app. Persist to an app-local directory such as `./.pglite/`, add it to `.gitignore`, and use a fresh directory for each clean migration check. Use one PGlite instance and one connection per database directory, with a pool limit of 1 if an adapter exposes one. Use the in-process API or a PGlite-aware ORM adapter such as `drizzle-orm/pglite`. Keep migrations and queries on that same instance, close it before reopening or deleting its data directory, and keep production on the Postgres driver. Check and register required PGlite extension ports (for example pgvector) before migrating. App code and migrations must leave role creation and grants to the platform. Record tests that still require real Postgres, such as multi-connection behavior or unsupported extensions.
3. If neither path works, report which database tests remain unverified and why. Keep the Postgres SQL and record the checks to run against an authorized deployed test app or a suitable local environment. Do not substitute SQLite.

## Verify migrations and read/write behavior

On the selected local backend, start with an empty database or schema. Run the existing `migrations/*.sql` in filename order, each file once in its own transaction. Stop on the first failure. Reuse these exact files for deploy and local testing. Give new files a unique numeric prefix and a lowercase ASCII name so they also work in case-insensitive checkouts. For an older app that still has a separate schema bootstrap, reproduce that prerequisite in the isolated database and report it. Move the baseline into a deploy-compatible migration when changing that app, preserving already-applied files and migration order.

For a seeded app, use the local commands in its `README.md` for the host OS and shell. Start the app against the migrated database. Exercise its main writes and read the results back through its main read paths. Report the backend and version, migration result, read/write checks, and any unverified behaviors with the work.
