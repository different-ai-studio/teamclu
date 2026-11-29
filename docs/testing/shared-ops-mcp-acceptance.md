# Shared operations MCP acceptance

## Local replacement of the Casdoor draft

The direct WeCom and Codex OAuth implementation runs in `services/ops-mcp`.
The approved production origin is `https://ops-mcp.teamclu.cn`. The requested release connects directly to the Hangzhou platform migration ledger. Deployment and live account acceptance are separate from this local verification.

- The TypeScript build and strict type checks passed on Node 24.22.3.
  The service suite passed 12 tests using synthetic WeCom responses
  and a fixture matching the public Codex CIMD document. It covers discovery, signed cookies, S256, callback binding and
  replay, concurrent code exchange, exact resource checks, short opaque
  tokens, token revocation, expiration, restart, and epoch-based account
  removal and re-enrollment. It checks that product-like tokens are rejected
  and that each role sees only the environments it can call.
- A disposable PostgreSQL cluster verifies the two fixture ledger targets
  `teamclu_test` and `teamclu_mcp_restricted_test`. Each returns a different
  synthetic migration filename when queried through the compiled JavaScript. The reader is read-only and cannot retrieve
  the fixture's private column or unrelated table. A separate synthetic
  Studio reader retains its prior read privilege.
- The previous branch's Casdoor tests are historical. The local tests do not
  establish WeCom production connectivity, actual desktop CIMD registration,
  live IP/domain verification, or a published container digest.

## Trial evidence to collect

Use the [Hangzhou production release and rollback plan](../superpowers/plans/2026-11-29-ops-mcp-wecom-oauth.md#杭州-prod-发布与验收) with the approved production host and two real WeCom accounts. In this deployment only `prod_ops` can read the platform ledger. An ordinary maintainer must see no tools and a direct call must be denied.
Record the Codex desktop version, approved client registration identifier,
issuer, observed callback format, permitted tool environments, denied direct
call, revocation result, and workload digest. Redact tokens, signatures, codes
and credentials. The user will test `prod_ops`. The ordinary maintainer and
both UserIDs must be confirmed before live acceptance.
