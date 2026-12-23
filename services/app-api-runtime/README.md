# Stage One App API runtime

This Node 20+ runtime reconciles private App API grants to a dedicated
Postgres-backed Kong 3.9.4 deployment. The publisher claims only Stage One
internal jobs. The existing snapshot validator remains available. The runtime
has no HTTP listener or private-key writer.

## Build and commands

FC `services/fc/src/lib/app-api/` owns the shared contracts. This package
contains byte-exact generated copies and uses only Node standard libraries
at runtime.

```sh
npm ci --ignore-scripts
npm run contract:sync
npm run contract:check
npm run build
npm run typecheck
npm test
node dist/main.js validate /protected/path/snapshot.json
node dist/main.js publish
```

Validation prints the environment UUID, generation, metadata hash, and
route and caller counts. Keep snapshot input files in protected local storage.
The optional Dockerfile retains its validate entrypoint. To run `publish`
from that artifact, explicitly set the entrypoint to
`node dist/main.js publish` and supply the mounts and configuration below.
Supply a reviewed immutable Node image using the Dockerfile's `NODE_IMAGE`
build argument. Run the contract check in the monorepo before building the image.

## Publisher configuration

With either enable flag absent or set to `false`, the `publish` command exits
successfully without inspecting state, reading keys, or connecting to a service.
To start the publisher, configure both enable flags with the exact string
`true` and supply the following values.

| Variable | Value |
| --- | --- |
| `APP_API_STAGE_ONE_ENABLED` | `true` |
| `APP_API_STAGE_ONE_PUBLISHER_ENABLED` | `true` |
| `APP_API_GATEWAY_ENVIRONMENT_ID` | Canonical lowercase UUID of this gateway environment. |
| `APP_API_RUNTIME_SERVICE_ID` | FC-configured service ID, 1–100 characters from letters, digits, dot, underscore and hyphen. |
| `APP_API_RUNTIME_SERVICE_TOKEN` | FC-configured bearer token, canonical unpadded base64url encoding at least 32 random bytes. Pass via environment. |
| `APP_API_RUNTIME_CONTROL_PLANE_URL` | Exact trusted HTTPS origin hosting the matching FC publisher feed. Plain HTTP is allowed only at the literal `127.0.0.1` for local fixtures. |
| `APP_API_RUNTIME_STATE_DIRECTORY` | Absolute path to a persistent local directory owned by the publisher UID with mode `0700`. Use the same physical directory for every eligible process for the dedicated Kong database and Admin endpoint. |
| `APP_API_RUNTIME_SIGNING_KEY_DIRECTORY` | Absolute path to the read-only projection of the whole operator-managed signing Secret. Mount the same Secret contents in Kong under `/run/secrets/app-jwt`. |

Use Kong's expressions router and the pinned plugins `acl`, `basic-auth`,
`kong-upstream-jwt` and `request-transformer`. The publisher shares Kong's
network namespace. Its Admin transport is fixed to `http://127.0.0.1:8001`
and follows no redirects. Restrict Admin access to this publisher and quiesced
operator maintenance. The publisher uses the environment and service bearer for
the private `claim`, `snapshot`, `prepare`, `renew`, and `finish` feed only.
The feed has a 12-second request deadline, a 10 MiB snapshot limit and a 4 KiB
limit for other responses. Admin requests have a 10-second deadline and a 4 MiB
per-response JSON limit. Logs record fixed status messages and failure codes.

## Publication and recovery

1. The process acquires a private exclusive `publisher.lock` with
   `O_CREAT | O_EXCL`. It synchronizes the file and containing directory before
   any network call. The persistent `publisher.environment` binds the directory
   to one environment. Configure one local filesystem on one host with trusted
   ancestors and working exclusive creation and directory synchronization.
   Preserve the same mount and directory across restarts. Multi-host replicas,
   separate state directories, and concurrent manual Admin writers are outside
   this fence.
2. The publisher validates the internal-only job and binds its snapshot to the
   environment and generation. It compares the validated v1 public PEM to the
   public key derived with Node crypto from the projected private file. The
   canonical filename is `<App-UUID>-v1` with no extension. Projection
   symlinks must resolve inside the configured mount. The publisher checks the
   projection again before opening routes. Keep v1 keys immutable.
3. FC pins the canonical hash under the current lease before normal Admin
   writes. The publisher obtains a fresh lease renewal immediately before each
   Admin mutation. A missing or invalid snapshot or signing projection triggers
   managed route withdrawal if the lease is still current. A superseded lease
   cannot continue writing or send an acknowledgment.
4. The publisher patches owned routes to an inert expression and verifies
   each result, then configures and verifies the desired Services, plugins,
   Consumers, credentials and ACLs before opening the desired routes. Existing
   Service plugins are updated in place so a route still in Kong's proxy cache
   keeps its security controls during the transition. Inactive owned routes,
   Services and Consumers are retained. Removal requires separately attested
   cleanup. Unrelated Kong entities remain outside the environment's ownership.
5. The publisher reports success after Admin readback and authority checks.
   Kong's proxy cache can converge after that receipt. After a lost success
   response, the publisher retries the exact receipt without renewing the
   possibly completed lease.

SIGTERM and SIGINT stop new claims and drain the in-progress job before
unlocking. An unexpected process exit or unknown Admin write outcome leaves
`publisher.lock` on disk. A transport failure during a mutation or an
ambiguous response, including a 5xx, immediately stops writes and
acknowledgments. A recorded lock requires operator recovery even when the PID
is gone. Quiesce every eligible process and any other Admin writer, establish
that Kong and its database have finished any outstanding mutations, and inspect
the affected configuration and current control-plane state. With the gateway
quiesced, remove only `publisher.lock` from the same directory and restart one
publisher to reconcile the current generation. Keep `publisher.environment`.
Use the gateway's maintenance process if the uncertain writes or data-plane
state cannot be established.

## Library contract

The package root exports the compiler, public-key helpers, snapshot preparation
and publication functions, the loopback Admin adapter and their shared types.
The legacy publication API defaults to parent DELETE, with mandatory external
schema attestation for any existing Route, Service, or Consumer deletion.
`KONG_PARENT_DELETE_SCHEMA_PROFILE` names the pinned migration and cascade
profile. The adapter verifies its supported Kong version, loaded plugin set and
owned dependencies independently of that attestation. The continuous publisher
selects in-place withdrawal, so it requires no cascade schema attestation.
See the [canonical boundary notes](../fc/src/lib/app-api/README.md).
