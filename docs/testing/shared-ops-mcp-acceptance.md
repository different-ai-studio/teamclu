# Shared operations MCP isolation acceptance

Date: 2026-11-28 (Asia/Shanghai). Branch: `codex/shared-mcp-readonly`. Target: isolated local checkout and disposable PostgreSQL 17.11 only.

## Completed locally

- `cd services/ops-mcp && npm test`: 13 tests passed, 0 failed. This covers protected-resource metadata, strict JWT verification options, identity/scope rejection, per-call role policy, direct hidden-tool denial, revocation on the next request to an existing HTTP client, bounded fixed query, schema allowlist, audit redaction, and dedicated reader startup guard.
- `cd services/ops-mcp && bash test/ledger-acl.sh`: passed on disposable PostgreSQL 17.11. The real reader login has `default_transaction_read_only=on`; the service's fixed query returns the synthetic ledger row. It reads `filename` and `applied_at`, and is denied the private column, unrelated table, INSERT, and UPDATE. A separate Studio test role retained its previous table read.
- `cd services/ops-mcp && npm audit --audit-level=high`: 0 advisories after pinning MCP SDK 1.32.2.
- No live database grant, ACK change, Kong route, DNS/TLS change, or production deployment was made.

## Not yet accepted

- A dedicated enterprise WeChat internal app and isolated Casdoor organization/application have not been provisioned. No real CorpID, AgentID, or secret has been supplied to this task.
- The exact Casdoor token claim that carries WeCom UserID, organization issuer/JWKS, S256 discovery, resource `aud`, Codex client registration/callback, and 15-minute token lifetime must be observed in a real isolated flow. A documentation match is not a successful Codex login.
- Two real enterprise WeChat accounts have not been used to check maintainer and Prod operations group scope, normal ledger read, direct unauthorized tool call, product token rejection, and group removal on an already connected Codex session.
- The isolated PostgreSQL check uses a synthetic ledger and Studio role. It does not establish live Hangzhou Prod ACLs or rule out unrelated privileges granted to PUBLIC in the target database; the DBA must inspect effective grants before release.
- Casdoor account/session revocation is distinct from TeamClu policy-group removal. The current MCP checks group policy on every operation, but a Casdoor-disabled user with a still-valid JWT may be accepted until token expiry; test or implement introspection before production release if immediate account-level revocation is required.

## Deployment handoff

The k8s agent inspected the Hangzhou Prod GitOps checkout at `b44877c65d78ae5c007fa58891d09040cda39911`. Business workloads remain draft-only; no MCP Deployment, Kong route, or Ingress exists. A later release needs a pinned image digest, secret references, liveness/readiness probes, NetworkPolicy ingress/egress, Kong routing, and Argo enrollment. Terraform owns ALBs. Live ACK state was unavailable because this host has no kubectl context.

The DBA should review the dedicated role SQL and apply it only after the target database and approved channel are confirmed. The role is separate from Studio. The admin should create the dedicated WeCom app, restrict its visible members, configure isolated Casdoor and provide only secret references through the approved channel. Production and public routing require a separate explicit release instruction.
