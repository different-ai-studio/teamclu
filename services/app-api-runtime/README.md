# App API runtime foundation (validate-only)

Node 20+ library/artifact for Stage 1 internal Postgres Kong. **No continuous
publisher, HTTP listener, readiness server, private-key writer or job loop is
implemented or started.** Installing this package or starting Kong does not claim
that pending authorization/revocation converges. Existing Apps are not switched.

## Build and contract ownership

FC `services/fc/src/lib/app-api/` owns the canonical modules. Runtime contains
byte-exact generated mirrors, avoiding imports outside TypeScript `rootDir` and
independent compiler implementations. It has **no runtime npm dependencies**;
Node crypto handles public RSA metadata, with no custom cryptographic algorithm.
Dev TypeScript/Node types and their lock entries match the current FC lockfile.

From this directory:

```sh
npm ci --ignore-scripts
npm run contract:sync   # after intentional FC canonical changes
npm run contract:check  # fails if any canonical/generated module differs
npm test               # contract check, strict build, runtime tests
npm run typecheck
node dist/main.js validate /protected/path/snapshot.json
```

Validate prints only environment UUID, generation, metadata hash and route/caller
counts. It does not print snapshot JSON, credentials, key material, errors from
input parsing, or paths. No `worker`/`serve` mode exists. Input containing secrets
must remain in a protected local file and must not enter logs or shared artifacts.

## Exports / manual Compose handoff

The package root `dist/index.js` exports:

- `appJwtSigningKey`, `APP_JWT_SECRET_DIRECTORY`, `assertUuid`,
  `environmentOwnerTags`, `APP_API_OWNER_TAG`, `assertServiceEnvironment`;
- `APP_INTERNAL_JWT_ISSUER = teamclu-app-internal-kong`,
  `APP_INTERNAL_JWT_HEADER = X-TeamClu-Origin-Token`,
  `APP_INTERNAL_JWT_TTL_SECONDS = 60`;
- `compileKongRoute`, `hashKongSnapshot`, `prepareKongSnapshot`,
  `publishApprovedKongSnapshot`, `createLoopbackKongAdmin`,
  `KONG_PARENT_DELETE_SCHEMA_PROFILE`;
- `validatePublicKeyMetadata`, `makeRuntimeJobs`, and the corresponding exported
  TypeScript interfaces, including `ApprovedRoute`, `ApprovedCaller`,
  `ApprovedKongSnapshot`, `StageOneSnapshot`, `PublicationFence`,
  `KongParentDeleteSupport`, `ServiceIdentity`,
  `JobLease`, `ServiceRpc`, `PublicKeyMetadata`, and future route DTOs.

`appJwtSigningKey(appId)` requires a lowercase canonical UUID and returns
`{ keyId: '<App-UUID>-v1', filename: '<App-UUID>-v1', privateKeyPath:
'/run/secrets/app-jwt/<App-UUID>-v1' }`. **No `.pem` suffix.** Mount the whole
protected key directory read-only into Kong for future additions. No code here
writes or distributes private files; public SPKI PEM metadata validation/export
is separate. No keys, passwords or service tokens are baked into the image.

Service-only trusted identity is `{ environmentId: '<canonical UUID>', serviceId:
'<configured service ID>' }`, created only after authentication. It is not an
untrusted request body or credential. FC feature factory uses:

| Variable | Contract |
| --- | --- |
| `APP_API_STAGE_ONE_ENABLED` | Absent or `false`: no dependency construction. `true`: validate the following. Does not itself start routes/worker. |
| `APP_API_GATEWAY_ENVIRONMENT_ID` | One canonical UUID per shared gateway deployment, globally across teams. |
| `APP_API_RUNTIME_SERVICE_ID` | Exact service identity, `[A-Za-z0-9._-]`, 1–100 chars. |
| `APP_API_RUNTIME_SERVICE_TOKEN` | Canonical unpadded base64url, encoding >=32 random bytes; send `Authorization: Bearer <token>`. |

Names only are added to Belayo/self-host deployment allowlists and examples.
Malformed scoped config is ignored when off. Feature flag does not disable already
installed SQL lifecycle triggers. Existing public HS256 origin signing remains
separate. Basic username is persisted `app-<caller-metadata-UUID>`; trusted Kong
Consumer username is the **bare App UUID** for the RS256 guard's `consumername`.

Manual gateway packages should start only their approved Kong/Postgres services.
Do not add an imaginary auto-publisher container using this CLI. A future caller
must supply an exclusive, persistent external publication fence; SQL lease checks
alone do not serialize external Admin effects. For correct mutation fencing:

```ts
await publishApprovedKongSnapshot(snapshot,
  assertCurrent => createLoopbackKongAdmin(
    environmentId, assertCurrent, fetch, externallyVerifiedParentDeleteSupport,
  ),
  externalFence);
```

The adapter is fixed to loopback Admin `http://127.0.0.1:8001`, so the future
publisher must share Kong's network namespace. It scopes ownership tags, rejects
foreign PUT collisions, never follows redirects and verifies Service GET using
`protocol/host/port/path`, TLS settings, plugin configs, consumer identity, opaque
credential receipt/ACL, route expression and absence of overriding scoped plugins.
This does **not** prove plaintext credentials authenticate on native Kong.

The optional fourth constructor argument is `KongParentDeleteSupport`, whose
`assertSupportedSchema(environmentId, KONG_PARENT_DELETE_SCHEMA_PROFILE)` must be
implemented by a trusted future deployment preflight. There is **no default**:
existing Route/Service/Consumer DELETE is denied without verified schema support.
The profile is `teamclu-stage-one-kong-3.9.4-cascades-v1`; its external preflight
must establish pinned dedicated DB schema/migration lineage with no unenumerated
cascade dependencies, including retained tables from previously loaded plugins.
The adapter independently checks live 3.9.4 and exactly four enabled plugins:
`acl,basic-auth,kong-upstream-jwt,request-transformer`. A plugin list alone cannot
attest database schema. Existing `KONG_PLUGINS=bundled,kong-upstream-jwt` does not
satisfy this gate; a fresh four-plugin manual package must **not auto-attest** or
execute publisher code.

Before parent deletion, Route plugins; Service plugins/routes and their Route
plugins; and Consumer plugins/Basic credentials/ACLs are all inventoried without
tag filtering. Every child requires ownership and a well formed exact parent-ID
relation; extra plugin parent relations must resolve to owned entities. A single
foreign/malformed dependency or unavailable inventory aborts before parent DELETE.
No arbitrary plugin credential-schema protection is claimed. Compiler/validate-
only and non-destructive operations remain available without this new preflight.
Read the [canonical boundary notes](../fc/src/lib/app-api/README.md) before use.

## Image and limitations

The optional Dockerfile is a validate-only artifact. Supply an explicitly reviewed
immutable multi-platform Node image, for example via `--build-arg
NODE_IMAGE=<reviewed-image>@sha256:<reviewed-digest>`; there is no floating default
and no invented digest. Run `npm run contract:check` from the monorepo before
building with this directory as build context. Docker build/native image execution
were not run in this slice.

No native Kong data-plane test, real FC lookup/entry acceptance, key projection,
automatic publisher, distributed fence, snapshot DB loader or live deployment was
run. Unknown nonempty Kong plugin config defaults fail readback closed and require
validation against the pinned real fork/image. Lifecycle SQL invalidates ACK/jobs
but does **not enqueue automatic revoke reconciliation**; cached Kong state may
remain until Task 6 implements it. Human authorization must still be rechecked
inside future business write transactions. This package is a foundation, not a
production-ready authorization or readiness claim.
