# TeamClu operations MCP (isolated)

Read-only MCP resource server for the TeamClu migration ledger, allowlisted schema columns, and database health. It uses a **separate** Casdoor/WeCom operations identity and PostgreSQL reader. It is not the Studio `/api/mcp` endpoint or a product Cloud API endpoint.

## Local configuration

Install with `npm ci`. Set:

- `OPS_MCP_RESOURCE`: canonical HTTPS MCP resource origin, without trailing slash.
- `OPS_MCP_ISSUER`: exact Casdoor operations organization issuer.
- `OPS_MCP_JWKS_URI`: matching issuer JWKS URL.
- `OPS_MCP_CORP_ID`: the expected WeCom CorpID.
- `OPS_MCP_INTROSPECTION_URL`: exact Casdoor introspection HTTPS endpoint.
- `OPS_MCP_INTROSPECTION_CLIENT_ID` and `OPS_MCP_INTROSPECTION_CLIENT_SECRET`: private resource-server introspection credentials from the approved secret channel.
- `OPS_MCP_POLICY_PATH`: private policy JSON file, mounted read-only.
- `OPS_MCP_ISOLATED_DATABASE_URL`: dedicated reader connection string.
- `PORT`: optional HTTP port, default 3000.

For a later authorized Prod deployment only, `OPS_MCP_PROD_DATABASE_URL` enables Prod calls for `prod_ops` members. Do not add a Prod URL in isolated tests.

Policy example (IDs are placeholders):

```json
{"members":[
  {"corpId":"ww_example","userId":"maintainer_a","subject":"ops/maintainer_a","roles":["maintainer"]},
  {"corpId":"ww_example","userId":"operator_b","subject":"ops/operator_b","roles":["prod_ops"]}
]}
```

The service loads policy on each tool operation. Replacing the mounted policy removes access from existing MCP connections on their next operation. Policy file writes must be atomic. The server checks Casdoor token introspection on every MCP request and fails closed when Casdoor is unavailable, so a revoked account or session cannot keep using a still-valid JWT. Configure a Casdoor access-token lifetime of 15 minutes or less (the MCP also enforces a 15-minute maximum age), and verify this behavior with a real account before release.

The fixed reader SQL in `sql/` is a **review draft**, not an applied migration. The DBA must validate and apply it in the target isolated database, supply the login password through the approved secret channel, then separately authorize any Prod grant.

## Acceptance and release handoff

Run `npm test` for local auth, policy, HTTP protocol, and fixed-query checks. The real Codex OAuth path must be tested with two WeCom accounts after an administrator creates the dedicated application and isolated Casdoor organization. Capture issuer metadata, S256, audience, callback, client registration mode, visible tools, direct unauthorized call, revocation, and product-token denial. No credential or token value belongs in that evidence.

ACK/GitOps remains with the k8s owner. A later release needs a pinned image digest, read-only Secret references, probes, network policy for Casdoor JWKS and the reader DB, Kong route, and Argo enrollment. No Prod or public ingress change is included here.
