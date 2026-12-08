# TeamClu Ops MCP

TeamClu Ops MCP gives authorized AI agents read-only access to Hangzhou Prod through MCP.
Ask a TeamClu operator to enable access for your WeCom account.

## Use Hangzhou Prod from Codex

**Codex desktop**

1. Open **Settings → MCP servers → Add server**.
2. Name the server `ops-mcp`, select **Streamable HTTP**, and enter `https://ops-mcp.teamclu.cn/mcp`.
3. Save and restart when prompted. Select **Authenticate** and scan the QR code with your enterprise WeCom account.

**Codex CLI**

```sh
codex mcp add ops-mcp --url https://ops-mcp.teamclu.cn/mcp
codex mcp login ops-mcp
```

After signing in, ask Codex to use `ops-mcp` to inspect Hangzhou Prod. If Codex asks you to sign in again, repeat the WeCom login.

## Cursor and Grok Bot

Add `https://ops-mcp.teamclu.cn/mcp` as a remote HTTP MCP server and sign in with WeCom. If Grok Bot asks for an OAuth Client ID, use `https://cursor.com/oauth/mcp-client.json`. In Cursor, you can set the same ID as `auth.CLIENT_ID` in the server entry in `mcp.json`.

## Claude Code

```sh
claude mcp add --transport http --client-id teamclu-claude-code --callback-port 8788 ops-mcp https://ops-mcp.teamclu.cn/mcp
```

Open `/mcp` in Claude Code and authenticate with WeCom.
