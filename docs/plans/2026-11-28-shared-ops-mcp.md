# TeamClu shared read-only operations MCP

> Historical Casdoor proposal. See the [approved direct WeCom and Codex OAuth design](../superpowers/specs/2026-11-29-ops-mcp-wecom-oauth-design.md) for the current authentication and trial design.

## Purpose and boundaries

Provide a shared, extensible read-only MCP endpoint for TeamClu maintainers. Operations identity is independent of TeamClu product identity. The first data source is the actual migration ledger, `_selfhost.schema_migrations(filename, applied_at)`. This work is isolated; Hangzhou Prod, public DNS/TLS, Kong, ACK, and live database privileges require a later release decision.

No arbitrary SQL, mutation tools, secret values, product bearer tokens, or reuse of Studio's database login. Studio `/api/mcp` and its existing table reads remain separate.

## Authentication decision

Use a dedicated Casdoor organization/application with only the enterprise WeChat (WeCom) provider enabled. A dedicated WeCom internal app is visible only to maintainers. Casdoor maps the fixed CorpID and WeCom UserID into an operations account. The MCP server accepts Casdoor access tokens only when JWT signature, exact issuer, exact MCP audience, time bounds, expected scope, WeCom identity, and live Casdoor introspection all match. It never trusts product tokens or roles embedded in a stale access token for current tool authorization.

Casdoor is a candidate selected for isolated testing, not a claim of production compatibility. Official Casdoor documentation advertises WeCom sign-in, S256 PKCE, OAuth metadata, dynamic client registration or client ID metadata documents, resource indicators, and JWKS. Official OpenAI documentation requires those discovery and resource-audience behaviors for Codex/ChatGPT MCP OAuth. Isolated Codex login must verify the exact redirect and client-registration mode before release. Prefer CIMD with the dedicated organization issuer if its actual metadata and callback succeed; use a pre-registered public client only if the observed Codex client permits it. Keep DCR disabled unless the isolated test proves it is needed.

The MCP serves protected resource metadata and a Bearer challenge. Casdoor owns authorization code + PKCE and short-lived token issuance. The MCP never handles WeCom secrets.

## Authorization

A server-side policy binds the exact Casdoor subject to a fixed CorpID + UserID and maps it to one or both groups: `maintainer` and `prod_ops`. `maintainer` may read the isolated migration ledger and a fixed, allowlisted schema inventory and service health. `prod_ops` adds the Prod environment for those tools; later App release status and redacted incident summaries require separate tool reviews. The initial service defaults to isolated environment only.

The same authorization function filters `tools/list` and guards `tools/call`. Unknown tool names, malformed arguments, missing identity, and direct calls to hidden tools fail closed. Policy is loaded on every operation so removing a group affects the next call on an existing session. A deployment policy update is not equivalent to revoking a Casdoor account or refresh token; emergency account revocation also needs token introspection or a session-deny mechanism. The isolated test will establish that behavior.

## Data access and audit

The ledger query is fixed and parameterized: sorted `filename, applied_at`, bounded result count, optional bounded prefix filter. The DB login receives only schema USAGE and SELECT on those two ledger columns, with read-only transactions and a fixed search path. Reuse the separately verified SQL draft in `.codex/teamclu-studio-mcp-write-isolated/ledger-role-forward.sql` as a reference; copy a reviewed migration into the service release artifacts, do not apply it to Prod in this task.

Every operation emits structured audit data: operations identity (CorpID/UserID), tool, requested environment, allow/deny, outcome, duration, request ID. Never log bearer tokens, SQL credentials, response rows, or secret values. Health and schema tools must use fixed allowlists and redact operational secrets.

## Isolation acceptance

1. Static tests: token issuer/audience/signature/scope/WeCom mapping, product-token rejection, list/call equivalence, direct hidden-tool denial, policy reload after revocation, fixed query bounds, audit redaction.
2. Isolated PostgreSQL: dedicated reader can read exactly two ledger columns and cannot write or read unrelated tables; Studio behavior is unchanged.
3. Isolated Casdoor + WeCom: two actual WeCom users log in through Codex; verify maintainer versus prod_ops visibility, normal read, direct unauthorized call, revocation with an existing MCP session, and product token denial. Capture discovery metadata and callback behavior without secrets.
4. Only after these pass: prepare immutable image, secret references, health probes, NetworkPolicy, Kong route and GitOps draft with the k8s owner. Prod rollout and public entry remain out of scope until explicitly authorized.

## Approaches considered

- Casdoor as independent authorization server: preferred because its current official docs cover WeCom and MCP OAuth features. It must still pass real Codex and revocation tests.
- Custom WeCom-to-OAuth bridge: more code and security ownership; avoid unless Casdoor fails an essential compatibility requirement.
- Reuse product GoTrue or Studio MCP: rejected because it blurs operations/product identity or reads the wrong migration ledger.

## Source notes

- OpenAI MCP authentication: https://developers.openai.com/plugins/build/auth
- Casdoor MCP authorization: https://casdoor.ai/docs/mcp-auth/overview/
- Casdoor WeCom provider: https://casdoor.ai/docs/provider/oauth/weCom/
- Casdoor token lifecycle: https://casdoor.ai/docs/token/overview/
- Local evidence: `.codex/teamclu-studio-mcp-write-isolated/README.md`
