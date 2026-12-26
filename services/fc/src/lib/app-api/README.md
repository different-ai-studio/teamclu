# Stage 1 App API authorization

The management routes persist direct, same-team, method/exact-path authorization
lists. In Hangzhou dev Cloud API consumes the durable generation jobs itself.
There is no separate Publisher deployment or HTTP feed in this mode.

## Direct Kong administration (Hangzhou dev only)

Enable `APP_API_DIRECT_KONG_ENABLED=true` only with management enabled, the
two QA Apps allowlisted, the configured environment and B inventory, and
`APP_API_STAGE_ONE_PUBLISHER_ENABLED=false`. Leave the handoff port unset.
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

## Legacy service factory

`createStageOneFeature(env, create)` returns `null` when the flag is absent or
`false`, ignores malformed feature-specific values, and does not invoke `create`.
A true flag requires one canonical deployment-global environment UUID and one
service identity/token. It does not register routes or start a publisher.
After the SQL migration, existing App lifecycle invalidation triggers remain
active even when this application flag is off; disabling the flag does not undo DDL.


## Authorization list management

The human management API is separate from the service factory above. It defaults
to off: absent/`false` `APP_API_STAGE_ONE_ENABLED` means no management route
registration or new-schema repository access. Enabled management binds requests
to the trusted `APP_API_GATEWAY_ENVIRONMENT_ID`; it does not require the
publisher machine token.

Set `APP_API_STAGE_ONE_APP_ALLOWLIST` to a comma-separated list of canonical
lowercase App UUIDs to limit QA to named Apps. An unset list preserves the
environment-wide behavior. An empty list allows zero Apps. Malformed values
and duplicates fail configuration validation.

For scoped QA, the target and every submitted caller must appear on the
list. Existing routes with out-of-scope Apps are omitted from the list
response. SQL continues to enforce current App admin access and same-team
constraints. Only listed Apps use Stage 1 archive reservations or enrollment
during deployment. Finalize keeps the archive key stored by an attempt even
if its App is removed from the list while the build runs. Setting the list
disables the shared publisher feed even if its enable flag is set.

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
and queues a newer reconcile job for the publisher to withdraw. No passwords, private key paths or client-supplied upstreams pass
through these endpoints.

## Internal boundaries

- `config.ts`: lazy feature factory and exact environment/service Bearer
  authentication. Only an authenticated service may construct the trusted
  `ServiceIdentity` passed to internal read/job helpers. The TypeScript object
  itself is not a bearer credential and must never be accepted from request JSON.
- `caller-credentials.ts`: requires injected **current `caller_app_access` admin**
  assertion before credential management writes and injected verified live
  deployment receipt before ACK. Later business transactions must recheck human
  authorization within the write transaction; these callbacks alone do not
  close a permission-revocation race. No human credential-management API is supplied.
- `runtime-jobs.ts`: exact reviewed `app_api_*` RPC named arguments, current
  environment validation, claim/renew/valid/finish. `ServiceRpc` returns unwrapped
  RPC data, or throws on a transport/PostgREST error. It must use the service-role
  client in the `amux` schema. Scalar boolean `false` is authoritative failure.
- Credential host readers must filter by both environment and App; output is
  checked again before decrypting. Basic username comes from the persisted
  `app_api_callers.username = app-<caller-row-UUID>`, **not** from App UUID.
  Secret kind/AAD is `app_api_caller:<environment-UUID>:<App-UUID>:v1` using the
  existing `provisioning/app-secrets.ts` sealing implementation and
  `APP_SECRETS_ENCRYPTION_KEY`. SQL retains the first ciphertext on every retry.
  Metadata responses are an explicit non-secret allowlist. `readEnv` is only for
  service deployment/publisher input and contains plaintext credentials.
- `public-keys.ts`: validates immutable v1 **public SPKI PEM**, rejects private
  material/unknown input fields, requires RSA >=2048 bits and exports public JWK
  using standard Node crypto. SQL key identity/material is immutable. No key
  rotation, private key delivery, key write/ACK wrapper or deployment wiring is
  implemented.

## Legacy isolated Publisher feed

The feed registers only when `APP_API_STAGE_ONE_ENABLED=true` and
`APP_API_STAGE_ONE_PUBLISHER_ENABLED=true` with the App allowlist unset. It uses
`APP_API_GATEWAY_ENVIRONMENT_ID`, `APP_API_RUNTIME_SERVICE_ID`, and
`APP_API_RUNTIME_SERVICE_TOKEN` from trusted Cloud API configuration. The token
is a canonical base64url encoding of at least 32 bytes. Credential decryption
uses the existing `APP_SECRETS_ENCRYPTION_KEY`.

Set `APP_API_STAGE_ONE_PUBLISHER_INVENTORY` to an operator-managed JSON object
keyed by canonical target App UUID. Each value has exactly two properties.

```json
{
  "00000000-0000-4000-8000-000000000012": {
    "gatewayHost": "provider.internal.example.net",
    "upstreamOrigin": "https://function.example.net"
  }
}
```

The gateway hostname defines the literal Kong route boundary. The canonical
HTTPS origin must equal the target's current live `fc_endpoint` exactly,
without an explicit default port, trailing slash, path, or credentials. Verify
the target's origin ownership, network reachability, and support for the Stage 1
JWT with the provider before changing the inventory. Missing or mismatched
entries contribute no routes. An explicit `{}` inventory produces an empty
snapshot for withdrawal. An inventory-only change to a pinned snapshot requires
a new desired generation. The publisher detects changes to database-backed
readiness during lease operations and creates a new generation on its next claim.

The internal endpoints only accept JSON POSTs under
`/internal/app-api/stage-one/`. Each body includes `environmentId` and
`serviceId` matching the configuration, and the request has an
`Authorization: Bearer <service-token>` header. The service client is
constructed after bearer, scope, and body validation. Responses use
`Cache-Control: no-store`. The request limit is 4 KiB, with a five-second
body read and a separate five-second budget for the database RPCs.

| Endpoint | Additional fields | Success response |
| --- | --- | --- |
| `claim` | `publisherInstance`, `leaseSeconds` (1–300) | `{ job: null }` or `{ job: { id, environmentId, generation, leaseToken, mode: "stage-one-internal", requiredRoles: ["internal"] } }` |
| `snapshot` | `id`, `generation`, `leaseToken` | `{ snapshot, signingKeys }` |
| `prepare` | lease fields and `snapshotHash` | `{ ok: true }` |
| `renew` | lease fields and `leaseSeconds` | `{ ok: true }` |
| `finish` | lease fields plus `success: true, snapshotHash` or `success: false, errorCode` | `{ ok: true }` |

SQL takes one environment-wide snapshot behind the generation/lease fence,
joining enabled same-team grants to live caller and target deployment revisions,
caller credential ACKs, exact-kind ciphertext, and provider signing-key ACKs.
Cloud API verifies operator origins and canonical v1 public keys and opens only
credentials associated with eligible grants. Invalid encryption configuration or
an unreadable eligible credential returns a retryable storage error.
`signingKeys` provides public SPKI PEM metadata for the runtime's local key
projection check.

The first publisher claim durably assigns the environment to the Stage 1 mode.
The previous foundation claim, validity, renew, and finish RPCs remain
compatible in unassigned environments. A previously completed legacy job
produces a fresh Stage One generation and retains its existing release record.
Use an instance ID unique to the publisher boot and stable through its retries.
A replacement instance can reconcile the current successful stage-one generation
with the same hash. Each lease must snapshot and prepare that hash before it
acknowledges a release. The service-only database source fingerprint covers the
exact snapshot rows, including sealed credentials. Prepare, renew, and success
ACK revalidate this fingerprint against current source data. The next claim
advances the generation when database inputs change and keeps previous releases
for audit. Failure retries back off from two seconds to
one minute. Known failure codes are `PUBLISH_FAILED`, `SIGNING_KEY_UNAVAILABLE`,
`SNAPSHOT_UNAVAILABLE`. A duplicate finish after an uncertain HTTP response returns the
original success for the same token and hash while its successful job is still
current. Each completed attempt is audited. The release row records the latest
successful instance per generation. Run the internal publisher as the physically
exclusive writer to Kong Admin and stop the previous instance before takeover.

The job feed returns `409` on stale leases and hash conflicts. Errors from
storage and validation use bounded, redacted response codes. Environment-only ACKs cannot confirm
individual routes. The direct controller calls the service-only
`app_api_stage_one_publisher_direct_finish` RPC after successful Kong readback.
Its `p_routes` argument carries only target App IDs, methods, paths and caller
App IDs from the filtered snapshot. An empty array confirms full withdrawal.
An uncertain response retries the same ACK. Known failures use the original
finish RPC without recording a verified snapshot.

## Publication contract

`kong-route-spec.ts` and `kong-publisher.ts` select and harden the compiler and
withdrawal-first publisher from `6d0c369e2`. Inputs must be server-inventory/direct-
grant derived. This library does not establish that provenance. Full snapshot
validation runs before Admin construction/writes, checks environment/team/caller
bindings and exact route collisions, and verifies a deterministic metadata hash.
Hash input includes credential row identity and revision, never plaintext password.
SQL environment UUID is shared by all teams in the deployment. Snapshot loading
must include the **whole environment**, not only the team on the triggering job.

Routes match literal host/method/internal path; no query/percent encoding,
trailing-slash aliases, dot segments, wildcard or implicit HEAD/OPTIONS. Empty
caller ACLs are rejected. Upstream is canonical HTTPS/443, certificate verification
is enabled and SNI derives from its trusted hostname. This is not proof of network
isolation or provider origin ownership; later trusted inventory/entry validation
must establish both. Consumer username is bare canonical caller App UUID for JWT
`consumername`; Basic credential username remains the separate persisted value.

`publishApprovedKongSnapshot(snapshot, createAdmin, externalFence)` requires an
external `PublicationFence` held across the entire callback. It is not implemented
here; no no-op production fence exists. SQL `app_api_lease_valid` is only a
point-in-time generation/token check and **cannot provide external exclusion**.
The fence must prevent concurrent/old Admin writers and check supersession before
each mutation. Admin must share the Kong network namespace and is fixed to
`http://127.0.0.1:8001`; redirects and foreign pagination are denied.

```ts
await publishApprovedKongSnapshot(
  trustedSnapshot,
  assertCurrent => createLoopbackKongAdmin(
    environmentId, assertCurrent, fetch, externallyVerifiedParentDeleteSupport,
  ),
  externallyImplementedFence,
);
```

The adapter tags entities with `teamclu-app-api-stage-one` and
`teamclu-app-api-env-<environment-UUID>`. Existing named parents and supported
children are checked for ownership before replacement/deletion, including PUT
collisions. Parent deletion first inventories the complete **declared** cascade
profile below; it does not claim generic protection for arbitrary plugin schemas.

`createLoopbackKongAdmin(environmentId, assertCurrent, fetcher = fetch,
parentDeleteSupport?)` takes an optional fourth argument. **Without this argument,
existing Route/Service/Consumer deletion is denied**; non-destructive/compiler/
validate-only operations remain available. No production support implementation
is included. `KongParentDeleteSupport.assertSupportedSchema(environmentId,
KONG_PARENT_DELETE_SCHEMA_PROFILE)` is a trusted deployment preflight, not a
Boolean flag, request claim or automatic attestation. The profile string is
`teamclu-stage-one-kong-3.9.4-cascades-v1`.

Before every parent DELETE, the external preflight must verify the pinned dedicated
Kong/DB schema and migration lineage have **no other dependent cascade relations**,
including credential tables retained from previously loaded plugins. The adapter
also checks live Kong version **3.9.4** and `/plugins/enabled` contains exactly
`acl`, `basic-auth`, `kong-upstream-jwt`, `request-transformer`. These live checks
alone are not proof of the DB schema. Existing `KONG_PLUGINS=bundled,kong-upstream-jwt`
manifests do **not** satisfy this new deletion gate. A fresh manual package may
choose only the four supported plugins, but must not auto-attest the schema or
start publication. Expanding the profile requires separately reviewed schema and
regression coverage; this library does not discover arbitrary credentials.

| Parent | Unfiltered dependent collections checked before DELETE |
| --- | --- |
| Route | `/routes/:id/plugins` |
| Service | `/services/:id/plugins`, `/services/:id/routes`, and each dependent Route's `/routes/:id/plugins` |
| Consumer | `/consumers/:id/plugins`, `/consumers/:id/basic-auth`, `/consumers/:id/acls` |

Every enumerated child must have the owner/environment tags, a valid ID and the
exact required parent-ID relation. Additional plugin Route/Service/Consumer
relations must be well formed and resolve to owned parents. A foreign/malformed
child, relation, unavailable inventory endpoint, unknown profile, unsupported live
capability or failed external preflight blocks the parent DELETE without changing
any of that parent's entities. The existing external fence is rechecked immediately
before the final parent write. Its exclusive authority must cover other Admin
writers and keep schema/preflight assumptions valid throughout publication.
The assertion is rechecked on every individual Admin write. Routes are withdrawn
first. Service TLS/upstream/plugins and Consumer/credential/ACL state are read
before reopening; route-level and Consumer-level plugin overrides are rejected.
All security state is read again before publication returns. Credential readback
checks the **opaque creation receipt**, not plaintext equality; native Kong must
still prove actual authentication. Unknown nonempty plugin config fields fail
closed; supported Kong/fork defaults must be validated against the pinned image.
If route readback fails, newly opened routes are withdrawn while the fence remains
current. A stale fence does not issue further cleanup writes into a new generation.
A failed publication never returns success or marks a SQL job applied. The future
job driver must ACK only after current fencing/readback and handle bounded failures.

JWT contract: issuer `teamclu-app-internal-kong`, RS256, fixed fork TTL **60s**,
exact target App UUID audience, authenticated bare Consumer UUID `consumername`,
`iat/exp/jti`; header `X-TeamClu-Origin-Token` without Bearer. These constants are
shared with the generated runtime. The current public HS256 origin header
`X-Teamclu-Origin-Authorization` remains a separate mechanism.

Canonical signing identity is `<lowercase-App-UUID>-v1`, file name identical,
private path `/run/secrets/app-jwt/<lowercase-App-UUID>-v1` **without `.pem`**.
Only public PEM/JWK metadata belongs in control-plane rows/business responses.

## Verification and release gaps

Focused tests cover disabled construction, service isolation, actual SQL RPC
compatibility, sealed retry/ACK, PEM constraints, exact scope/compiler validation,
ownership, Admin transport/pagination/redirects, realistic Service GET fields,
opaque credential receipt, complete security readback, failure and stale fences.
The runtime mirror is generated; run its `contract:sync` after canonical edits.

Control-plane tests cover gated HTTP registration, service-bound lease calls,
snapshot scope, exact credential joins, state transitions and PostgreSQL race
serialization. Kong data-plane acceptance, Docker builds, live FC entry
verification and Secret projection are separate verification steps.
