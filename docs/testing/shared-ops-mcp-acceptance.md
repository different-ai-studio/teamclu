# Shared operations MCP acceptance

## Hangzhou Prod acceptance

Connect Codex to `https://ops-mcp.teamclu.cn/mcp` and sign in with WeCom
using the [connection guide](../../services/ops-mcp/README.md#use-hangzhou-prod-from-codex).
Use authorized test accounts for each role.

| Check | Expected result |
| --- | --- |
| Codex OAuth with an authorized WeCom account | Sign-in succeeds. Token response reports `expires_in: 604800` with no refresh token. |
| `get_service_health` | Both roles receive `{"status":"ok"}`. |
| `tools/list` | `maintainer` sees only `get_service_health`. `prod_ops` also sees the Studio catalog, with `apply_migration` excluded. |
| Studio read smoke test as `prod_ops` | `list_tables` for `public` returns table metadata. `execute_sql` with `SELECT 1 AS ok` returns `1`. |
| Direct call to a Studio read tool as `maintainer` | Access denied. |
| Direct call to `apply_migration` as `prod_ops` | Access denied. The gateway rejects it before forwarding to Studio. |
| Authorization after an approved test-account revocation | After the policy update reaches the Pod, the account's previously issued token is denied. |

Capture the Codex version, deployment revision or image digest, tool name,
timestamp and time zone, outcome, and any request ID. Keep tokens and OAuth
callback URLs out of the record.

## Local checks

Run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test` in
`services/ops-mcp`. The tests exercise OAuth with synthetic WeCom responses,
role enforcement, and Studio transport with a local MCP fixture. Production
sign-in and Studio reads are covered by the acceptance checks above.
