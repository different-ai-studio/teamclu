# Banana manual App gateways package

Copy this **entire directory** to a protected Linux directory. Requires Node 20+,
Docker Engine and Compose v2 with `up --wait`/long bind syntax. No monorepo,
node_modules, cloud credentials, IMDS, Swarm or Kubernetes are required. No Banana
host/account/database has been inspected. This package installs empty gateways;
it does not publish App authorization or attest readiness.

## Inputs and preparation

A maintainer must verify the target host identity, RFC1918 address assigned to
that host, available private HTTP port (default 80), host firewall/Docker policy,
architecture and **available, reviewed image digests** before installation. Supply
a Kong 3.9.4 compatible fork containing kong-upstream-jwt and a PostgreSQL **16**
compatible image (volume layout/initdb contract below). Digest validation proves
syntax only, not availability, version, provenance or plugin behavior. Installation
may download the chosen images; validation/preflight does not pull or start them.

Use a new project `banana-gateways-<unique-name>` and new dedicated volume. Never
point this package at a shared DB, Supabase database/schema or existing platform
project. POSTGRES_USER=postgres only initializes this dedicated server; Kong uses
the separate `kong` database-owner role with NOSUPERUSER/NOCREATEDB/NOCREATEROLE/
NOREPLICATION. No DB port is published. Init SQL runs only for a fresh volume.

Keep the package, configuration and ancestors administrator controlled. Create
two separate high-entropy password files, without newline, outside this package;
never put secrets in Git, command arguments, shell history or terminal output.
Supply an empty external config copied from external-empty.yaml initially. A
nonempty external static config needs separate review, including public Cloud API
authentication; the launcher checks its file boundary, not its route semantics.
Create an empty key directory. Start with files 0600 and directory 0700 owned by
the invoking account/root. The protected JSON contains paths, never passwords:

```json
{
  "project": "banana-gateways-REPLACE",
  "environmentId": "REPLACE-canonical-lowercase-environment-UUID",
  "hostIdentity": "REPLACE-maintainer-verified-host-identity",
  "privateIp": "REPLACE-verified-RFC1918-address",
  "internalPort": 80,
  "externalPort": 18080,
  "kongTrustedCaFile": "/REPLACE/reviewed/image/ca-bundle-path",
  "kongImage": "REPLACE-reviewed-image@sha256:REPLACE-64-lowercase-hex",
  "postgresImage": "REPLACE-reviewed-postgres16-image@sha256:REPLACE-64-lowercase-hex",
  "postgresPasswordFile": "/REPLACE/protected/kong-password",
  "postgresAdminPasswordFile": "/REPLACE/protected/admin-password",
  "externalConfigFile": "/REPLACE/protected/external.yaml",
  "keyDirectory": "/REPLACE/protected/app-jwt"
}
```

The kongTrustedCaFile is an absolute **in-image** CA bundle path, verified readable
by the actual Kong UID in the reviewed image. Internal startup explicitly enables
Nginx upstream TLS verification and configures both proxy and Lua trust bundles;
future Services must also require tls_verify/SNI. Verify this image-specific
startup contract natively.

All host input paths must be absolute, canonical (no symlinks), and protected.
Every ancestor, including the filesystem root, must be a directory owned by root
or the invoking UID and must reject group/other writes. The only writable-ancestor
exception is a **root-owned, mode1777** system temporary directory at `/tmp`,
`/private/tmp`, `/var/tmp` or `/private/var/tmp`; sticky mode alone does not make a
foreign-owned or arbitrary writable ancestor trusted. Verify the
chosen Kong entrypoint is `/docker-entrypoint.sh` and chosen image users/UIDs.
Grant **only** the actual Kong UID read/search on Kong password/config/key files
and directory, and actual Postgres UID read on both password files. Use audited
POSIX ACLs or an equivalent narrowly controlled group; validator permits group
read/search but rejects group write and all other-user access. Do not guess old
UID 1001. Native UID/ACL verification is an installation acceptance gate. Docker
Compose file secrets are bind mounts, so Compose uid/gid declarations would not
repair host permissions. Ensure private key helpers run as the intended file owner
or apply the same restricted read ACL after each addition.

`runtime.env.example` intentionally contains no values. Launcher supplies a clean
allowlist environment and explicit compose file/project; ambient COMPOSE/KONG
variables do not select a different target. Docker is explicitly pinned to the local
`unix:///var/run/docker.sock` rootful socket; remote/rootless contexts are unsupported. `hostIdentity`/environment UUID are
operator declarations, not automatic host attestation. Do not rename the project
or reuse its name for unrelated resources. Docker access is privileged; protect
its socket on the host. The socket is never mounted into a container.

## Manual commands

Run from the copied package (replace the protected JSON path):

```sh
node launch.mjs validate /protected/gateways.json
node launch.mjs preflight /protected/gateways.json
node launch.mjs bootstrap --confirm-empty-dedicated-db /protected/gateways.json
node launch.mjs install /protected/gateways.json
node launch.mjs identity /protected/gateways.json
```

`validate` checks inputs without Docker. `preflight` runs real `docker compose
config --quiet` without displaying rendered config/secrets. It needs no daemon.
`bootstrap` starts only the dedicated Postgres, checks there are zero user
relations in **all** non-system schemas, then explicitly runs Kong migrations
bootstrap. Existing relations cause refusal. A local exclusive lock rejects
concurrent bootstrap using the same config directory/project; it is not a
distributed Admin fence. A stale lock requires operator investigation. Bootstrap
failure preserves the DB for investigation; do not delete/retry a nonempty DB.
Never have other DB writers during this operation. Existing database migrations
require a separate reviewed migration procedure; this package never runs `up`,
`finish`, drop, reset or unconditional bootstrap on an existing DB.

`install` only starts the three services. Kong must reject missing/pending schema;
verify chosen image migration/start behavior natively. `depends_on` and `--wait`
are process/database startup checks, **not** control-plane/key/FC readiness.
Internal Admin exists only on container loopback port8001; use a maintainer's
explicit project-scoped `docker compose exec internal` command for read-only
loopback checks from inside that container. There is no remote Admin mapping.

Internal proxy binds the supplied private host IP, default HTTP80. An explicit
alternate internalPort is allowed if the operator documents the caller mapping.
External proxy binds host loopback only for handoff by the **existing edge**.
Do not replace platform Traefik/Caddy/Swarm or assume it reaches host loopback from
its own container. Prepare a separate reviewed edge integration/network diff.
Expected public chain: existing edge → external static Kong → Cloud API → FC.
Expected private chain: caller A FC → private HTTP Kong → HTTPS B FC, with verified
certificate/SNI. Prove both network directions and host isolation before routing
traffic. Do not bind internal to wildcard/public IP, alter customer domains or
resume the terminated cross-account ECS networking workaround.

## Adding immutable v1 keys

```sh
node launch.mjs add-key LOWERCASE-APP-UUID /protected/gateways.json
```

Outputs only SPKI public PEM and completion text. It creates RSA2048 PKCS8 private
bytes as `<AppUUID>-v1`, with **no .pem suffix**, in the entire directory mounted
read-only at `/run/secrets/app-jwt`. A same-directory exclusive temporary file is
fsynced then atomically hard-linked with no-overwrite semantics (unlike POSIX
rename, which can overwrite); the directory is fsynced and temporary link removed.
An existing filename is always refused, including identical bytes: rotation is
unsupported. Interrupted temporary files require careful operator cleanup; never
remove a published v1 file to retry. New keys do not call Docker or restart Kong.
Verify actual Kong UID readability and unchanged container ID/StartedAt afterward.
Deliver the public key to B through the later reviewed deployment/ACK process.
Issuer `teamclu-app-internal-kong`, raw `X-TeamClu-Origin-Token`, RS256, TTL60 and
canonical v1 path match the runtime contract; this helper does not publish routes.

## Acceptance, persistence and recovery

Internal starts with no routes on a freshly bootstrapped DB. It enables exactly
acl,basic-auth,kong-upstream-jwt,request-transformer. External has Admin disabled
and no private keys or DB credentials. Do not reuse a formerly bundled-plugin DB
or infer safe cascading deletion from the loaded-plugin list. Future publisher
integration needs the actual continuous driver, exclusive fencing, pinned-schema
trusted preflight, all native plugin/claims tests and ownership readback. The
current runtime is a library/validate-only CLI: never start it as an imaginary
publisher, auto-attest schema or copy test fences into this package.

Before any traffic, retain container ID/StartedAt via narrowly formatted host
`docker inspect --format '{{.Id}} {{.State.StartedAt}}' <ID>` using IDs from
`identity` (do not dump Env). Prove empty internal routes reject requests, Admin
is unreachable from host/peer containers, real plugins load on Kong3.9.4, both FC
network directions work, upstream TLS is verified and JWT validation works at B.
Record actual IP/firewall/UID evidence. No publisher boot identity/generation ACK
exists in this package; do not label it callable/ready. Future namespace-sharing
publisher must be recreated and re-handshaken after Kong recreation, invalidating
all old IDs/ACKs. Key addition must preserve ID/StartedAt.

Dedicated named volume `<project>_kong-database` survives stops/recreates. Back up
this database with the chosen Postgres image's pg_dump through a protected local
output file; protect dump contents (credentials and Kong config). Test restore to
a separate isolated project/volume before upgrading. Record exact image digests,
external static config hash, volume identity and backup before any change.

```sh
node launch.mjs stop /protected/gateways.json
```

Rollback first stops traffic with the existing edge/private callers, then stops
this project, restores the previous reviewed digest/config JSON and starts only
a schema-compatible version. A binary rollback does not roll back Postgres
entities; future authorization rollback must publish a reviewed logical snapshot
at a **higher generation**, respecting current revocations. Schema downgrade or
backup restore requires a separate reviewed recovery plan. Never `down -v`, delete
this volume, recreate a shared DB, or restore revoked authorization casually.

Native containers, Postgres restart/host reboot persistence, actual Kong
ID/key-projection invariants, JWT/FC paths, firewall and edge handoff are operator
acceptance tests; package unit tests use controlled fake child processes only.
