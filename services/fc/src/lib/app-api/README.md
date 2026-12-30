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

The following contracts describe historical records and compatibility checks.
The Hangzhou dev Kong controller and key writer have been retired in this
source tree. Remove the old controller and publisher enable flags before
starting this build. A gateway environment ID can still identify historical
catalog data. It does not activate a controller. With no APIG configuration
there is no background gateway worker.

## Historical authorization list management

The old worker must finish withdrawals and confirm denial before removal.
Do not enable the old flags on this build. Existing records remain available
for auditing. Without a controller, new legacy grants are unavailable.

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
Legacy jobs and credentials are historical records. They cannot start a publisher. No passwords, private key paths or client-supplied upstreams pass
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
defaults to enabled in unrestricted registry mode. Verify withdrawals against the actual gateway before retiring it. A managed route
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
- `controller-startup.ts` schedules APIG work only. `controller-drain.ts`
  stops polling and waits for active work. Historical SQL names retain the
  `app_api_stage_one_publisher_` prefix for evidence compatibility.
- Credential host readers must filter by both environment and App; output is
  checked again before decrypting. Basic username comes from the persisted
  `app_api_callers.username = app-<caller-row-UUID>`, **not** from App UUID.
  Secret kind/AAD is `app_api_caller:<environment-UUID>:<App-UUID>:v1` using the
  existing `provisioning/app-secrets.ts` sealing implementation and
  `APP_SECRETS_ENCRYPTION_KEY`. SQL retains the first ciphertext on every retry.
  Metadata responses are an explicit non-secret allowlist. `readEnv` is only for
  deployment and contains plaintext credentials.
- `public-keys.ts`: validates immutable v1 **public SPKI PEM**, rejects private
  material/unknown input fields, requires RSA >=2048 bits and exports public JWK
  using standard Node crypto. SQL key identity/material is immutable.

## Historical Kong evidence

The environment audit can compare a prior deployment with gateway inventory.
`kong-route-spec.ts` reconstructs the expected host, method, exact path and
plugin settings. `kong-publication.ts` verifies the snapshot and
`kong-admin.ts` checks ownership, pagination and credential receipts.
The Admin transport only accepts GET without a body. Unreachable gateways,
ambiguous ownership and remaining signer or caller references cannot be used
as proof of withdrawal. Never reconstruct grants from a saved snapshot.
