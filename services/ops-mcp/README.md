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

## Claude Code

WeCom sign-in is pending verification.
