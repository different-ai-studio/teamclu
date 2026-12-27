# Stage 1 App API authorization

The management routes persist direct, same-team, method/exact-path authorization
lists. In Hangzhou dev Cloud API consumes the durable generation jobs itself.
The Kong Controller runs in the Cloud API process. No service feed or separate worker is needed.

## Direct Kong administration (Hangzhou dev only)

Enable `APP_API_DIRECT_KONG_ENABLED=true` only with management enabled, the
two QA Apps allowlisted, the configured environment and B inventory.
Use `APP_API_DIRECT_KONG_INVENTORY` for the JSON map of target App UUID to
`{gatewayHost, upstreamOrigin}`. During rollout the controller also accepts
the former `APP_API_STAGE_ONE_PUBLISHER_INVENTORY`. If both are set, their
values must match exactly. Restore the former inventory name before reverting
to an older image. Leave the obsolete handoff port and Publisher switch unset.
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

Management defaults to off. Set `APP_API_STAGE_ONE_ENABLED=true` and bind
requests to the trusted `APP_API_GATEWAY_ENVIRONMENT_ID`. Existing database
lifecycle triggers remain active even when the management API is off.

Set `APP_API_STAGE_ONE_APP_ALLOWLIST` to a comma-separated list of canonical
lowercase App UUIDs to limit QA to named Apps. An unset list preserves the
environment-wide behavior. An empty list allows zero Apps. Malformed values
and duplicates fail configuration validation.

For scoped QA, the target and every submitted caller must appear on the
list. Existing routes with out-of-scope Apps are omitted from the list
response. SQL continues to enforce current App admin access and same-team
constraints. Only listed Apps use Stage 1 archive reservations or enrollment
during deployment. Finalize keeps the archive key stored by an attempt even
if its App is removed from the list while the build runs.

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
inventory and App allowlist. `kong-route-spec.ts` compiles exact host, method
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

The two-App inventory above is the static fallback. In Hangzhou dev,
`APP_API_KONG_MODE=registry` requires both explicit team and App allowlists.
The controller reads generation-bound deployment metadata and reconciles
changed routes only. A dedicated credential writer can append provider keys
but cannot publish routes. See the [runbook](../../../../../docs/operations/app-api-stage-1b.md)
and [Node examples](../../../../../examples/internal-api/README.md).
