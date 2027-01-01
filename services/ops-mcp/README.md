# TeamClu Ops MCP

TeamClu Ops MCP gives authorized AI agents read-only access to Hangzhou Dev and
Prod. Ask a TeamClu operator to enable access for your WeCom account.

| Environment | Server name | Streamable HTTP URL |
| --- | --- | --- |
| Hangzhou Dev | `ops-mcp-dev` | `https://ops-mcp.dev.teamclu.cn/mcp` |
| Hangzhou Prod | `ops-mcp` | `https://ops-mcp.teamclu.cn/mcp` |

## Codex

**Codex desktop**

1. Open **Settings → MCP servers → Add server**.
2. Select **Streamable HTTP** and enter the server name and URL for your environment from the table above.
3. Save and restart when prompted. Select **Authenticate** and scan the QR code with your enterprise WeCom account.

**Codex CLI**

```sh
codex mcp add ops-mcp --url https://ops-mcp.teamclu.cn/mcp
codex mcp login ops-mcp

codex mcp add ops-mcp-dev --url https://ops-mcp.dev.teamclu.cn/mcp
codex mcp login ops-mcp-dev
```

After signing in, tell Codex which environment to inspect. If Codex asks you to sign in again, repeat the WeCom login.

## Cursor and Grok Bot

Add the URL for your environment as a remote HTTP MCP server and sign in with WeCom. If Grok Bot asks for an OAuth Client ID, use `https://cursor.com/oauth/mcp-client.json`. In Cursor, you can set the same ID as `auth.CLIENT_ID` in the server entry in `mcp.json`.

## Antigravity

Add `https://ops-mcp.teamclu.cn/mcp` to `~/.gemini/config/mcp_config.json` as `{"mcpServers": {"ops-mcp": {"serverUrl": "https://ops-mcp.teamclu.cn/mcp"}}}`, then authenticate with WeCom from the MCP servers menu. The server registers Antigravity's client ID `https://antigravity.google/oauth/client-metadata.json` with the callback `https://antigravity.google/oauth-callback`.

## Claude Code

```sh
claude mcp add --transport http --client-id teamclu-claude-code --callback-port 8788 ops-mcp https://ops-mcp.teamclu.cn/mcp
```

For Dev, use the Dev server name and URL from the table. Open `/mcp` in Claude Code and authenticate with WeCom.

## Hangzhou dev rollouts

Follow the [Hangzhou dev release guide](../../docs/release/hangzhou-dev.md#ops-mcp-and-daemon)
to find the generated GitOps PR and compare the Ready Pod digest with the
build receipt. After a Pod replacement, authenticate again with WeCom before
running the [Ops MCP smoke check](../../docs/release/hangzhou-dev.md#ops-mcp-dev-smoke).

To verify stale-run protection, rerun all jobs from an earlier release after
the newer rollout is healthy. Check that the release summary reports the
older source and compare the Ready Pod digest with the newer release receipt.

## Verify the Cloud API image after a rollout

When enabled, call `verify_workload_image` as a `prod_ops` member with the
service's namespace (`teamclu-dev` or `teamclu-prod`), workload `cloud-api`, and
the approved `expected_image` as a SHA-256 digest or immutable image reference.
A `match` means the pinned Deployment image and actual ready Pod imageIDs match
the expected digests and the Deployment has converged. The response distinguishes
`mismatch`, `not_converged`, `unverifiable` and `unavailable`. For an index-pinned
Deployment, pass the index in `expected_image` and the approved runtime platform
manifest digest in `expected_pod_digest`.

The tool is off by default. To enable it in the chosen Hangzhou environment,
deploy its source image with `OPS_MCP_WORKLOAD_IMAGES_ENABLED=true`. Keep
service account automount disabled and project an API-audience token and namespace
CA into the ops-mcp container at `/var/run/secrets/ops-mcp-kubernetes/{token,ca.crt}`.
The namespace Role needs Deployment `get` on `cloud-api`, Pod `list` and
ReplicaSet `get`. Kubernetes RBAC does not scope Pod lists by label. The tool
uses a fixed selector and checks the owner chain before returning release metadata.
