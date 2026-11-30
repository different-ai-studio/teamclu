# TeamClu operations MCP

An MCP gateway for TeamClu maintainers. The gateway implements Codex OAuth with `oidc-provider` and uses a dedicated WeCom internal application to identify operators.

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
| `OPS_MCP_CIMD_PROXY` | Private HTTP CONNECT proxy used only for approved Codex client metadata URLs. |
| `OPS_MCP_POLICY_PATH` | Path to the mounted JSON policy. |
| `OPS_MCP_STUDIO_URL` | Canonical private Hangzhou Studio `/api/mcp` endpoint. |
| `PORT` | Optional listener port. Defaults to 3000. |

The WeCom callback is `/oauth/wecom`. Serve `/mcp`, `/auth` and its resume paths, `/token`, `/token/revocation`, `/jwks`, the OAuth discovery documents, and the WeCom callback intact through ingress. Limit direct workload access to the ingress path and avoid access logging that includes queries or headers. Access tokens expire after seven days. The service has no dynamic registration endpoint and no refresh tokens. Restarting the single replica invalidates its in-memory OAuth state.

## Member policy

```json
{"members":[
  {"corpId":"wwexample","userId":"alice","subject":"wecom:wwexample:alice","authEpoch":1,"roles":["maintainer"]},
  {"corpId":"wwexample","userId":"bob","subject":"wecom:wwexample:bob","authEpoch":1,"roles":["prod_ops"]}
]}
```

The local `get_service_health` tool is available to both roles. Studio tools require `prod_ops` for discovery and invocation. Apply policy updates atomically. To revoke an account, set `disabled: true`, increment its `authEpoch`, and preserve the entry. To restore it, keep the new epoch and clear `disabled`. Never roll the epoch backward. A role downgrade may keep the epoch so the current token can still use the remaining permissions. The service rereads the policy on each request.

## Tool routing

Register a local tool with its schema, required role and handler in `src/tools.ts`. The Studio adapter discovers the catalog from `tools/list`, including pages, and forwards authorized tool calls to Studio. The gateway omits `apply_migration` from discovery and rejects direct calls to it. A Studio entry whose name collides with a local tool gets a `studio.` prefix. Studio and WeCom requests use direct connections. The gateway keeps the caller's OAuth token and policy local. It connects only to the configured private Studio service.

Studio tool capabilities follow the privileges of the deployed Studio instance. In particular, forwarding `execute_sql` exposes the effective table read access of Studio's database role to `prod_ops`. Check the deployed tool catalog, runtime DB role and effective grants before enrolling the gateway and when upgrading Studio. A Studio upgrade can change the advertised tool list. Studio's `list_migrations` reads the Studio migration history.

Validate locally with `npm run build`, `npm run typecheck` and `npm test`. The transport test exercises a local MCP server without production credentials.
