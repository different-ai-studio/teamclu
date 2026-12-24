# Hangzhou Auth privilege alignment

The standard migration login stays `teamclu_platform_admin` in both environments. Auth's table ownership stays with `supabase_auth_admin`. The two Hangzhou databases currently give their migration accounts different effective privileges. The dev RDS account is Normal. The prod account is Super and has an effective managed path to the Auth table owner.

## Apply independently

Migration `20261216071449_restrict_public_team_join_execute.sql` aligns the public join RPC's grants with the existing authenticated-user check. Use the existing Hangzhou dev and prod pipelines. The migration preserves EXECUTE for `authenticated` and `service_role`. Confirm that authenticated public joins, shared-tenant staff checks, and denied anonymous requests behave as expected.

## Prepare the private helper

`20261216071450_move_team_join_identity_helper.sql` is the standard migration for this phase. Dev's standard RDS account cannot create a database schema. After verifying the target and obtaining authorization, a DBA provisions the empty `teamclu_private` schema with `bootstrap_hangzhou_dev_private_schema.sql`. Independently verify its owner is `teamclu_platform_admin`, it is empty, and request roles have no schema access before promotion. Check that the schema is absent from PostgREST's exposed schema list in both environments. The normal migration can create the schema on prod if the account retains the verified database CREATE privilege. The candidate rejects an existing schema with an unexpected owner.

The candidate moves the existing helper with its OID, owner and function body intact. Each environment keeps its existing join behavior. It fixes the moved helper's search path, blocks ordinary request roles, and preserves the existing service and owner call paths through a security-invoker wrapper with an OID-bound body. The wrapper does not require the callers to have USAGE on the private schema. Run `services/supabase/tests/team_join_auth_boundary.test.sql` after applying the migration to each isolated baseline.

## Cut over the production migration identity

Run `readback.sql` from a verified connection to each Hangzhou Platform database before and after each phase. It records catalog metadata and effective permissions without selecting user data. The prod catalog review already identified 19 routines directly referencing `auth.users`, `auth.sessions`, or refresh tokens. Group existing callers by the operation they need and move those operations behind private helpers with explicit EXECUTE and narrow underlying permissions. Prefer the Auth Admin API for standalone account management. Preserve transaction boundaries, organization aliases, and session-minting semantics where a direct replacement would change behavior.

Before removing production privileges, verify on dev that the planned ordinary-role ACL can still run an actual migration including Ops MCP reconciliation, that the protected path works, and that direct Auth writes and role assumption are denied. On RDS, verify the supported account-class conversion or replacement in an isolated instance. A table-level REVOKE cannot remove privileges inherited through the managed privileged-account role. Include database objects and default grants held by the old role when planning any replacement, and keep the previous credential and release checkpoint available for rollback. Verify the production role through a fresh connection, then verify the migrated database and Core API behaviors.

References. [Supabase managed Auth data](https://supabase.com/docs/guides/auth/managing-user-data), [private Auth functions](https://supabase.com/kb/troubleshooting/permission-errors-when-granting-custom-roles-access-to-the-auth-schema-9e32e7), [function privileges](https://supabase.com/docs/guides/database/functions#function-privileges), [CI deployments](https://supabase.com/docs/guides/deployment/managing-environments), [RDS PostgreSQL account types](https://www.alibabacloud.com/help/en/rds/apsaradb-rds-for-postgresql/account-permissions-1).
