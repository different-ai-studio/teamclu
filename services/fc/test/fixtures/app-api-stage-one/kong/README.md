# Stage 1 native Kong fixture

Use an isolated Linux Docker host or VM with a clean Kong database. The test
writes real Kong Admin entities to loopback port 8001 and calls the proxy at
loopback port 8000. Forward these ports to host loopback only if running FC and
the publisher outside the VM. Never point those ports at a shared Kong.

- Use the existing Kong 3.9.4 image
  `ghcr.io/different-ai-studio/teamclu-apps-internal-kong@sha256:43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb`
  (Linux AMD64) with a dedicated PostgreSQL 16 database. Bootstrap it with
  `kong migrations bootstrap`. Enable the expressions router and
  `acl,basic-auth,kong-upstream-jwt,request-transformer`. Run one worker,
  `KONG_ADMIN_LISTEN=127.0.0.1:8001`, `KONG_PROXY_LISTEN=127.0.0.1:8000`.
- Generate a disposable CA and a server certificate for
  `stage-one-origin.test`. Keep the CA key out of the Kong container. Set
  `KONG_NGINX_PROXY_PROXY_SSL_VERIFY=on` and
  `KONG_NGINX_PROXY_PROXY_SSL_TRUSTED_CERTIFICATE` to the mounted CA PEM.
  Resolve `stage-one-origin.test` to the test App inside the isolated network.
- Generate a separate RSA signing key with filename
  `00000000-0000-4000-8000-000000000012-v1`; mount its directory in Kong as
  `/run/secrets/app-jwt`. Give the publisher access to the same test key.
  Export its SPKI public key as `signing-public.pem`.
- Run `python3 provider.py <fixture-directory>` in the fixture network
  namespace with permission to bind port 443. The directory contains
  `tls-cert.pem`, `tls-key.pem` and `signing-public.pem`. If Kong and App share
  the test VM's host network, Kong can resolve the fixture hostname to
  `127.0.0.1`. The App verifies the real plugin signature and checks that no Basic
  credential is forwarded before returning the caller.
- Build the runtime, then run in `services/fc`:

  ```sh
  STAGE_ONE_KONG_INTEGRATION=1 \
    STAGE_ONE_KONG_FIXTURE_KEYS=/path/to/projected/fixture/keys \
    STAGE_ONE_KONG_FIXTURE_PUBLIC_KEY=/path/to/signing-public.pem \
    node --import tsx --test test/app-api/publisher-kong-live.test.ts
  ```

Both cases seed separate PGlite control planes with the actual Stage 1 SQL and
use the real Hono management routes. The continuous case checks two callers,
precise method and path matching, selective revocation and eventual disable.
The bounded case uses the scoped private feed, one caller, and a worker that
exits after two publication receipts. It runs the production SQL deployment
finalizer with local fixture evidence. The HTTPS fixture App validates Kong's
RS256 tokens and confirms that Basic credentials are absent.

The bounded case checks the same caller credential before grant, after grant,
and three times after revocation. Its independent proxy results must be
`404 → 200 → 404` and both release hashes must exist in the ledger. The
continuous case leaves Kong empty before the bounded case runs.

Clean up the disposable Kong, database, App process and certificates after each
suite invocation. Start each invocation with a new Kong fixture.
