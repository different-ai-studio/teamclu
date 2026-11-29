# TeamClu operations MCP

A read-only MCP service for maintenance ledger, schema and database health queries. The service implements Codex OAuth with `oidc-provider` and uses a dedicated WeCom internal application to identify operators. See the [design](../../docs/superpowers/specs/2026-11-29-ops-mcp-wecom-oauth-design.md) and [test plan](../../docs/superpowers/plans/2026-11-29-ops-mcp-wecom-oauth.md).

## Run

Install with Node 24 and `npm ci`. Build with `npm run build`, then start with `npm start`. The service runs one replica behind a trusted HTTPS reverse proxy. The production origin is `https://ops-mcp.teamclu.cn`. Configure these inputs through the workload Secret or read-only mounts.

| Setting | Value |
| --- | --- |
| `OPS_MCP_RESOURCE` | Canonical HTTPS MCP URL ending in `/mcp`. Its origin is the OAuth issuer. |
| `OPS_MCP_CORP_ID` | WeCom CorpID of the dedicated internal app. |
| `OPS_MCP_WECOM_AGENT_ID` | WeCom AgentID of the dedicated internal app. |
| `OPS_MCP_WECOM_SECRET` | WeCom application Secret. |
| `OPS_MCP_OAUTH_COOKIE_KEY` | At least 32 random bytes encoded as base64url for signed interaction cookies. |
| `OPS_MCP_OAUTH_JWKS_PATH` | File containing private signing JWKs and their key IDs. |
| `OPS_MCP_CIMD_CLIENT_IDS` | Optional exact list of comma-separated official Codex metadata URLs. The default is `https://chatgpt.com/oauth/codex/client.json`. |
| `OPS_MCP_HTTPS_PROXY` | Required in production. HTTP CONNECT proxy on a Kubernetes service at port 3128. Permit only the WeCom API and official Codex metadata host on port 443. |
| `OPS_MCP_POLICY_PATH` | Path to the mounted JSON policy. |
| `OPS_MCP_PROD_DATABASE_URL` | Production DSN for `teamclu_mcp_reader` on `teamclu_platform`. Use the private RDS hostname and `?sslmode=disable`. |
| `OPS_MCP_ISOLATED_DATABASE_URL` | Reader DSN for the synthetic `teamclu_test` database. |
| `OPS_MCP_RESTRICTED_TEST_DATABASE_URL` | Optional reader DSN for the second synthetic database, `teamclu_mcp_restricted_test`. |
| `PORT` | Optional listener port. Defaults to 3000. |

The WeCom callback is `/oauth/wecom`. Serve `/mcp`, `/auth` and its resume paths, `/token`, `/token/revocation`, `/jwks`, the OAuth discovery documents, and the WeCom callback intact through ingress. Limit direct workload access to the ingress path and avoid access logging that includes queries or headers. The trial has no dynamic registration endpoint and no refresh tokens. Restarting the single replica invalidates its in-memory OAuth state.

## Member policy

```json
{"members":[
  {"corpId":"wwexample","userId":"alice","subject":"wecom:wwexample:alice","authEpoch":1,"roles":["maintainer"]},
  {"corpId":"wwexample","userId":"bob","subject":"wecom:wwexample:bob","authEpoch":1,"roles":["prod_ops"]}
]}
```

The Hangzhou deployment configures only `prod`, which requires `prod_ops`. An ordinary maintainer sees no production tools and direct production calls are denied. Local fixtures can configure `isolated` and optionally `restricted_test`. Production and fixture DSNs are mutually exclusive. Apply policy updates atomically. To revoke an account, set `disabled: true`, increment its `authEpoch`, and preserve the entry. To restore it, keep the new epoch and clear `disabled`. Never roll the epoch backward. A role downgrade may keep the epoch so the current token can still use the remaining permissions. The service rereads the policy on each request.

Use the reader SQL under `sql/` with the synthetic databases only. Use the approved Hangzhou production database release process and a separate reader Secret for the platform database. The workload network policy must allow PostgreSQL traffic only to the reviewed private RDS address. The database hop is unencrypted. OAuth and MCP still require HTTPS. The service checks the connected database name, reader role and read-only mode before listening. To run validation locally, run `npm run build`, `npm run typecheck`, `npm test`, and `bash test/ledger-acl.sh`. The ledger check imports the compiled service.
