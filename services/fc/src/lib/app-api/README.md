# Internal API authorization

## Serverless private APIG

Follow the [Agent specification](../../../../../docs/specs/2026-12-30-internal-api-agent-spec.md)
and [caller example](../../../../../examples/internal-api/README.md). Providers
implement their own Origin Key check before business logic for all
`/internal/api/*`. Only this namespace is exempt from the single FC HTTP
trigger's HS256 verification. Block it on public ingress. APIG uses HTTPS to
the private HTTP backend, removes X-Api-Key and overwrites X-TeamClu-Origin-Key.
Do not expose either credential to users, logs or Agents.

Pass the same explicit appEnvironmentId through validation, draft, diff and
publication. First registration provisions a reserved secret on demand.
Confirm deployment and check GET /internal/api/health through the fixed
acceptance workflow. Reuse a pass only for the same environment, serving
deployment, key revision and spec version. Target environment admins can
recheck or reset by revision. Reset may interrupt calls and requires redeploy.
Failed updates warn existing users without withdrawing grants. Gate new
publication and grants on acceptance. Agents test business operations
(T01–T11) separately. Keep platform invoke disabled.

Verify both App IDs, callerAppEnvironmentId, targetAppEnvironmentId, team,
one common gateway, method and exact path. Only the target environment admin
grants or revokes. The caller environment admin separately controls credential
deployment and rotation. Reject protected changes until approvals are wired.
A 202 accepts work. Read-only diagnostics and confirmed configuration do not
prove enforcement. Verify separately from the approved caller.

`deploy-receipt.ts` emits v2 `TEAMCLU_INTERNAL_API_GATEWAYS` keyed by gateway
UUID. Match `TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID` to the reviewed caller,
then select the unique APIG caller target by its target environment UUID DNS
label. Connect to that private endpoint with the same binding's
`caller.hostHeaders[endpoint]` as Host and `caller.apiKey` as X-Api-Key.
Reject missing or ambiguous bindings. Pin the protocol. HTTP exposes
credentials in transit. Verify TLS against the endpoint for HTTPS.
Never fall back to another gateway, direct FC or Basic on failure.

The following sections document legacy integrations only.

## Legacy Stage 1 App API authorization

The management routes persist direct, same-team, method/exact-path authorization
lists. In Hangzhou dev Cloud API consumes the durable generation jobs itself.
The Kong Controller runs in the Cloud API process. No service feed or separate worker is needed.

## Direct Kong administration (Hangzhou dev only)

Bind `APP_API_GATEWAY_ENVIRONMENT_ID` and the private Admin origin. Use
`APP_API_DIRECT_KONG_ENABLED=true` with `APP_API_KONG_MODE=registry`.
Remove both allowlists and the static inventory. Legacy deployments using
explicit lists or static inventory must migrate as a unit. Never convert an
incomplete scoped configuration into a global rollout.
The controller rejects a legacy switch value other than `false`.
`APP_API_DIRECT_KONG_ADMIN_ORIGIN` is pinned to the private HTTP service in
`direct-kong-admin.ts`. Use only an internal ClusterIP on port 8001.
Verify ingress policy denies other workloads before activation. Admin HTTP
carries credentials in cleartext and must never be exposed via the ALB. Cloud API needs neither a Kong database login
nor the provider's RS256 private key. The dev database setup is under
`services/supabase/manual/hangzhou-dev`.

All replicas claim under one stable deployment identity. Each lease still
has a unique token. An uncertain Admin write leaves an environment marker,
blocks further claims and requires operator investigation. Stop all direct
writers and isolate the proxy before recovery. Drain outstanding Admin
requests, compare the affected environment, generation, routes, ACLs and
credentials with the latest authorized state. Only after confirming the old
writer cannot complete any request, have the DBA clear both marker columns
in one transaction conditional on the observed environment, timestamp and
hash. Resume reconciliation and verify a fresh ACK and real requests before
restoring traffic. Never clear the marker on elapsed time alone.

A successful ACK records Admin readback. Verify the proxy separately. On
rollback block private ingress first, then disable Cloud API direct mode.
Stopping reconciliation alone does not remove previously stored routes.
The FC origin token expires independently and is never part of a snapshot.

## Authorization list management

With a trusted environment binding and no lists, management defaults to
enabled. No enrollment request is required. The provider administrator
saves the desired callers. Each App owner confirms their own deployment
when its credentials change. Until confirmed, check `preparationState` and
`effectiveCallerAppIds` rather than inferring access from the PUT receipt.
Old list-scoped routes remain only for compatibility during rollout.

To disable, set `APP_API_STAGE_ONE_ENABLED=false` **with direct control and
the environment binding still configured**. This invalidates enabled route
intents. Keep reconciling until zero effective grants, verified proxy denial,
no outstanding writes and expiry of the last origin token. Do not stop the
controller as a substitute for withdrawal. Re-enabling requires a new grant.

- `GET /v1/apps/{appId}/internal-api/routes?environmentId=...`
- `PUT /v1/apps/{appId}/internal-api/routes/{routeId}` with `Idempotency-Key`
  and body `{ environmentId, expectedVersion, method, path, callerAppIds, enabled }`.

The repository resolves a verified current user before service-role escalation.
Service-only SQL RPCs recheck the provider's canonical current admin permission
and same-team App identities inside the mutation transaction. Creation uses
version `0`; updates require the current version. Route method/path identity is
immutable. Changing it requires disabling the old route and creating a new ID.
Empty caller lists are permitted only on disabled routes; limits are 100 callers
per route, 1,000 routes per environment and 64 KiB per PUT body.

PUT returns a desired-state receipt with `state: "pending"`,
`appliedGeneration: null`, `riskCodes: ["publication_pending"]`, including disable.
Replaying an idempotency key checks current admin permission again and returns
the original receipt. Use GET to read current desired configuration and the
last confirmed publication for the current environment generation.

| GET state | Evidence | appliedGeneration | riskCodes | errorCode |
| --- | --- | --- | --- | --- |
| `pending` | No current proof or a retry is underway | null | `["publication_pending"]` | null |
| `applied` | Enabled route matches the verified target, method, path and exact caller set | Confirmed generation | `[]` | null |
| `disabled` | Disabled route is absent from the verified snapshot | Confirmed generation | `[]` | null |
| `failed` | Current publication job failed | null | `["publication_failed"]` | `PUBLISH_FAILED` |
| `failed` | The verified snapshot disagrees with the desired route | null | `["publication_failed"]` | `ROUTE_NOT_PUBLISHED` |

A confirmed generation can exceed a route's desired generation when another
route changes. GET reads durable publication evidence without probing Kong.
App deletion/undeploy invalidates related routes
and queues a newer reconcile job for the Kong Controller to withdraw. No passwords, private key paths or client-supplied upstreams pass
through these endpoints.

## Catalog access management

The single-environment adapter uses the configured gateway. Clients supply
immutable catalog operation UUIDs and never select a gateway. Only a
provider administrator can bind an existing route, grant access, or decide
a request. An explicit grant does not require a request or caller approval.
Callers still confirm their own credential deployments.

Set `APP_API_CATALOG_ACCESS_ENABLED=false` to freeze new catalog grants,
bindings, requests, decisions and retirements while keeping ordinary
document publication and Stage 1B management available. This switch
defaults to enabled in unrestricted registry mode. Keep the configured
gateway and controller running to reconcile withdrawals. A managed route
rejects full replacement through the Stage 1B PUT.

During a freeze, these cleanup paths remain available under
`/v1/apps/{appId}/internal-api/`, including when the catalog or Stage 1B
is disabled. All writes require a fresh `Idempotency-Key` per intent.

- Providers read `GET operations/{id}/preview`, then use
  `DELETE operations/{id}/grants/{callerId}`.
- Callers read `GET access/{operationId}`, then use `DELETE access/{operationId}`.
- Both DELETEs take `expectedBindingVersion` and `expectedRouteVersion`
  from the preview as query parameters. Refresh after a conflict.
- Callers read `GET requests`, then use `POST requests/{id}/cancel`
  with `expectedVersion` for pending requests.

## Internal boundaries

- `caller-credentials.ts`: requires injected **current `caller_app_access` admin**
  assertion before credential management writes and injected verified live
  deployment receipt before ACK. Later business transactions must recheck human
  authorization within the write transaction; these callbacks alone do not
  close a permission-revocation race. No human credential-management API is supplied.
- `direct-kong-runtime.ts` owns reconciliation, native origin token refresh
  and shutdown. `direct-kong-controller.ts` claims each generation, verifies
  its lease and source, and records the result through `app-api-kong-controller.ts`.
  Published SQL function names retain the historical `app_api_stage_one_publisher_`
  prefix for migration and rollback compatibility.
- Credential host readers must filter by both environment and App; output is
  checked again before decrypting. Basic username comes from the persisted
  `app_api_callers.username = app-<caller-row-UUID>`, **not** from App UUID.
  Secret kind/AAD is `app_api_caller:<environment-UUID>:<App-UUID>:v1` using the
  existing `provisioning/app-secrets.ts` sealing implementation and
  `APP_SECRETS_ENCRYPTION_KEY`. SQL retains the first ciphertext on every retry.
  Metadata responses are an explicit non-secret allowlist. `readEnv` is only for
  deployment and Kong Controller input and contains plaintext credentials.
- `public-keys.ts`: validates immutable v1 **public SPKI PEM**, rejects private
  material/unknown input fields, requires RSA >=2048 bits and exports public JWK
  using standard Node crypto. SQL key identity/material is immutable.

## Publication contract

`kong-snapshot.ts` filters credentials and target origins against the trusted
generation-bound registry or legacy static inventory. `kong-route-spec.ts` compiles exact host, method
and literal internal path matches. HEAD and OPTIONS require explicit grants.
Each upstream uses HTTPS with certificate validation. Kong authenticates the
persisted Basic username and uses the caller App UUID as the Consumer identity.

`kong-publication.ts` withdraws managed routes before updating security settings.
It keeps inactive entities, using a route expression that requires GET and POST
simultaneously. `kong-admin.ts` checks ownership tags, rejects foreign pagination
and verifies the resulting configuration. Only the Cloud API may write Admin.
Keep the environment lock and per-mutation write marker checks in place.

Environment-only ACKs cannot confirm individual routes. The direct controller calls the service-only
`app_api_stage_one_publisher_direct_finish` RPC after successful Kong readback.
Its `p_routes` argument carries only target App IDs, methods, paths and caller
App IDs from the filtered snapshot. An empty array confirms full withdrawal.
An uncertain response retries the same ACK. Known failures use the original
finish RPC without recording a verified snapshot.

JWT contract: issuer `teamclu-app-internal-kong`, RS256, fixed fork TTL **60s**,
exact target App UUID audience, authenticated bare Consumer UUID `consumername`,
`iat/exp/jti`; header `X-TeamClu-Origin-Token` without Bearer. The existing HS256 origin header
`X-Teamclu-Origin-Authorization` remains a separate mechanism.

Canonical signing identity is `<lowercase-App-UUID>-v1`, file name identical,
private path `/run/secrets/app-jwt/<lowercase-App-UUID>-v1` **without `.pem`**.
Only public PEM/JWK metadata belongs in control-plane rows/business responses.

## Stage 1B registry mode

The dev renewal budget admits eight simultaneous provider targets, with
four concurrent renewals and a 60-second origin token lifetime. Deployment
readiness and Secret capacity are checked separately. Do not raise this
budget without validating scheduling and shared dictionary headroom.
The controller reads generation-bound deployment metadata and reconciles
changed routes only. A dedicated credential writer can append provider keys
but cannot publish routes. See the [runbook](../../../../../docs/operations/app-api-stage-1b.md)
and [Node examples](../../../../../examples/internal-api/README.md).
