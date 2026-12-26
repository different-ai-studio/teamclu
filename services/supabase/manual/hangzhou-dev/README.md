# Hangzhou Dev internal Kong

From the repository root, with Docker, pg_prove and the pinned images available,
run `services/supabase/manual/hangzhou-dev/rehearse-kong.sh` and repeat with
`migrated` to copy a database containing the platform migrations. Both use a
fresh isolated PostgreSQL container and synthetic data. PG_IMAGE can select a
local mirror of the same PostgreSQL digest.

1. Independently confirm the Dev platform instance, primary, PostgreSQL 17,
   database and DBA identity. Review `kong_preflight.sql`, effective PUBLIC
   grants, connection headroom and the actual PostgREST schema allowlist.
   Session settings alone cannot prove PostgREST exposure. Check both new
   cluster logins for access to other databases before enabling credentials.
2. On a new installation only, run `kong_app_internal.sql` as one reviewed
   statement. It fails on name collisions. The creator keeps PostgreSQL's
   automatic ADMIN grant without SET or INHERIT. Verify the schema owner,
   membership options, effective ACLs and defaults again before issuing
   separate credentials through Dev operations. Never put passwords in SQL
   history or manifests.
3. For an empty schema, run the pinned Kong image with only the migrator
   credential and `kong migrations bootstrap`. Verify `kong migrations list`.
   On an existing installation start with list and stop on unknown state.
   Never reset. The deployment uses only the runtime credential. Set
   KONG_PG_DATABASE=teamclu_platform and KONG_PG_SCHEMA=kong_app_internal for
   both. Verify actual login identities, denied business reads and persistent
   DDL, denied gateway reads from request roles, PostgREST profile rejection,
   Admin write and restart readback before routing traffic.
4. If verification fails, keep traffic disabled and stop Kong. Preserve its
   schema and migration state. Close credential access through Dev operations.
