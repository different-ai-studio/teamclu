# TeamClu Shared Operations MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an isolated, read-only shared MCP for TeamClu maintainers with WeCom-backed OAuth identity and per-call server authorization.

**Architecture:** Casdoor is the independent OAuth authorization server; the MCP service is a resource server. A fixed, server-side CorpID/UserID policy controls both discovery and invocation. A dedicated PostgreSQL reader performs bounded, fixed queries against the TeamClu migration ledger.

**Tech Stack:** Node.js 20+ ESM, MCP SDK streamable HTTP transport, `jose`, `postgres`, Node test runner, PostgreSQL 17.

**Spec:** [2026-11-28-shared-ops-mcp.md](2026-11-28-shared-ops-mcp.md)

## Global Constraints

- No production deployment, public endpoint, live database grant, or secret value in this branch.
- Never accept TeamClu product tokens; verify exact OAuth issuer, audience, expiry, scope, and WeCom identity.
- `tools/list` and `tools/call` use one policy evaluator and re-read policy for every operation.
- The only initial data queries are fixed and bounded; no arbitrary SQL or mutation tool.
- Audit identity, tool, environment, decision, and result without tokens, credentials, or response rows.
- Keep Studio permissions and behavior unchanged.

## Review Focus

- Malformed or wrong-audience token must receive a challenge, not reach a tool.
- A valid token from a Casdoor user without a WeCom link must fail closed.
- A direct call to a tool hidden from `tools/list` must fail with no DB query.
- Removing a group must affect an already initialized MCP connection on its next request.
- Query arguments with huge limits, invalid prefixes, or unknown environment must not expand data scope.

---

### Task 1: Resource server and token validation

**Files:**
- Create: `services/ops-mcp/package.json`, `src/auth.mjs`, `src/server.mjs`
- Test: `services/ops-mcp/test/auth.test.mjs`

**Interfaces:**
- `verifyAccessToken(token, config): Promise<OpsIdentity>`
- `OpsIdentity = { corpId: string; userId: string; subject: string; scopes: Set<string> }`

- [ ] Write tests for missing, wrong-issuer, wrong-audience, expired, unsigned, and product tokens; accept a signed Casdoor token with exact WeCom identity.
- [ ] Run the targeted test to confirm failure.
- [ ] Implement strict JWT verification with remote JWKS and metadata/challenge responses; reject a claim shape that cannot establish CorpID/UserID.
- [ ] Run the targeted test to confirm pass.
- [ ] Commit the task.

### Task 2: Policy and audit boundary

**Files:**
- Create: `services/ops-mcp/src/policy.mjs`, `src/server.mjs`
- Test: `services/ops-mcp/test/policy.test.mjs`

**Interfaces:**
- `authorize(identity, toolName, environment, policy): AuthorizationDecision`
- `loadPolicy(path): Promise<OpsPolicy>`

- [ ] Write tests for maintainer, prod_ops, unknown tool/environment, direct hidden calls, and policy change on an existing connection.
- [ ] Run the targeted test to confirm failure.
- [ ] Implement one per-call authorization evaluator and structured audit sink.
- [ ] Run the targeted test to confirm pass.
- [ ] Commit the task.

### Task 3: Fixed read-only tools

**Files:**
- Create: `services/ops-mcp/src/tools.mjs`
- Test: `services/ops-mcp/test/tools.test.mjs`

**Interfaces:**
- `listVisibleTools(identity, environment, policy): ToolDefinition[]`
- `callTool(identity, name, args, dependencies): Promise<ToolResult>`

- [ ] Write tests for bounded ledger results, prefix validation, allowlisted schema/health, and direct call denial.
- [ ] Run the targeted test to confirm failure.
- [ ] Implement only fixed queries and allowlisted response fields; wire SDK tools/list and tools/call to the common policy function.
- [ ] Run the targeted test to confirm pass.
- [ ] Commit the task.

### Task 4: Database isolation artifacts

**Files:**
- Create: `services/ops-mcp/sql/ledger-reader-forward.sql`, `ledger-reader-rollback.sql`
- Test: `services/ops-mcp/test/ledger-acl.sh`

- [ ] Copy and adapt the reviewed local ledger role draft, ensuring it is idempotent and target guarded.
- [ ] In isolated PostgreSQL, prove two-column SELECT works and unrelated SELECT/INSERT/UPDATE are denied.
- [ ] Prove Studio baseline query and table read remain unchanged.
- [ ] Commit the task.

### Task 5: Real OAuth and two-user isolation acceptance

**Files:**
- Create: `services/ops-mcp/README.md`, `docs/testing/shared-ops-mcp-acceptance.md`

- [ ] Record exact Casdoor discovery, S256, resource, JWKS, issuer, registration mode and redirect values from an isolated instance.
- [ ] Use two real WeCom test users in Codex; verify login, visible tools, direct denied calls, normal ledger query, product token rejection, and group revocation on an existing session.
- [ ] Capture evidence without credentials; document any unresolved release gate.
- [ ] Commit the task.

### Task 6: Release handoff, no rollout

**Files:**
- Modify: `services/ops-mcp/README.md`, `docs/testing/shared-ops-mcp-acceptance.md`

- [ ] Record immutable image, DB reader secret, policy source, probes, network rules, Kong route, and GitOps ownership for later release.
- [ ] Verify the branch has no live Prod mutations, secrets, or unintended Studio changes.
- [ ] Commit and report; wait for explicit production/public entry authorization.
