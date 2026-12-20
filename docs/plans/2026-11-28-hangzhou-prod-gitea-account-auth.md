# Hangzhou production per-account App Git alignment

**Status (2026-11-29): enabled in Hangzhou production.** The production Git host is `gitea.teamclu.cn` and the SSH endpoint is `git-ssh.teamclu.cn:32222`. The older `git.service.ucar.cc` address in the 2026-11-16 design is historical.

## Initial configuration and release decisions

| Boundary | Observed production state | Required state before account auth |
| --- | --- | --- |
| Cloud API | GitOps image source `89c1c48` contains the feature; `cloud-api/prod` declares `GITEA_URL`, `GITEA_OWNER`, `GITEA_TOKEN` only. Public `/v1/git/host` returns `503 git_host_unavailable`. | `GITEA_PUBLIC_URL=https://gitea.teamclu.cn/`, a secret-backed `GIT_TOKEN_SECRET`, and `GITEA_ACCOUNT_AUTH=on` only in the final activation stage. Read back the running Pod environment by **key/presence only**. |
| Public HTTPS | ALB and Kong route `gitea.teamclu.cn` to Gitea. TLS is valid; the route has no trusted identity translation. | Route only an allowlisted Git/PR API surface through a proxy that removes all inbound `X-WEBAUTH-*`, calls Cloud API `/v1/git/authz`, forwards only the returned `X-WEBAUTH-USER`, and removes `Authorization` upstream. Refuse every unlisted path. |
| Gitea | `ROOT_URL=https://gitea.teamclu.cn/`; public SSH advertises `git-ssh.teamclu.cn:32222`. Reverse-proxy account auth is absent. | Enable proxy authentication and API authentication with the same trusted header; disable local registration/password fallback. Do this only after every direct HTTP path to Gitea is isolated. Preserve SSH service and existing deploy keys. |
| Internal management API | Cloud API currently targets Gitea directly. | Point `GITEA_URL` at an internal header-stripping proxy. Remove Cloud API and untrusted workload access to Gitea Pod port 3000. Prove a nontrusted Pod/VPC workload cannot connect. |
| DNS/TLS/IaC | AliDNS records and ALB 443 certificate are live; Terraform owner found no resource change needed. | Keep current DNS and certificate bindings. NetworkPolicy and live negative probes still decide the HTTP trust boundary. |
| Identity projection | Source `89c1c48` reads App platform tables but projects an org-visible grant only to actors of the App's linked team. | The release uses the existing image. Cross-team org-visible projection remains outside this rollout. Production migrations, tables, and triggers were checked through read-only metadata queries. |

The Cloud API endpoint returns 503 whenever `GITEA_ACCOUNT_AUTH` is off **or** `GITEA_PUBLIC_URL` has no valid host. `/v1/git/token` additionally requires `GIT_TOKEN_SECRET`. A 200 from `/v1/git/host` proves configuration, not permissions.

## Release order and gates

1. Confirm production migration ledger and actual objects for `20261117000000`, `20261120120000`, `20261125200000`, `20261126100000`, `20261126200000`, `20261127100000`, and `20261127200000`. If absent, stop: those migrations backfill existing App permissions and need a separately reviewed data-change scope. Use the approved DBA connection described in the [Hangzhou Prod runbook](../release/hangzhou-production.md) for the migration ledger.
2. Keep the existing Cloud API image pinned. The org-wide read projection fix was excluded from this release.
3. Deploy and verify a private Gitea HTTP boundary: only the trusted Git proxy can reach Gitea port 3000. Cloud API's management calls use a separate header-stripping internal endpoint. Preserve SSH `32222`, its service and NetworkPolicy. Run negative connectivity and forged-header probes before changing Gitea authentication.
4. Route public HTTPS Git and the specifically approved PR API paths through trusted auth. Validate unauthorized, forged-header, non-Git-path and Basic-password requests are rejected. Verify auth failure prompts the Git credential helper and that upstream never receives the client's Basic credential.
5. Add `GITEA_PUBLIC_URL` and secret-backed `GIT_TOKEN_SECRET` with account auth still off. Enable Gitea reverse-proxy identity settings after steps 3–4 and verify the effective settings on the live Pod. Verify key presence without printing values and that `/v1/git/host` remains 503 until activation.
6. Prepare the dedicated acceptance org/team and human accounts. Set `GITEA_ACCOUNT_AUTH=on` last and verify the Cloud API rollout. Create the dedicated App repo through Cloud API, then run the matrix below. Record observed permissions and Gitea push actors against the exact repository, refs, and commits.

## Acceptance matrix and repeat procedure

Record UTC time, exact image digest/commit, GitOps revision, test account role, repo ID, command/HTTP status, and a redacted server-side audit reference for each row. Keep tokens, private keys, clone URLs with userinfo, and customer data out of the record.

Before repeating the checks, record the dedicated organization, team, App, credential-free HTTPS remote, and four test identities. Use Git credentials scoped to those accounts and push only to the dedicated repository. Check Gitea activity against the exact branch and commit after each successful push, then remove temporary branches and revoke test credentials. Run the legacy App through its original desktop or daemon publish workflow.

| Principal and action | Observed result |
| --- | --- |
| Public `GET /v1/git/host` | 200; `gitHost=gitea.teamclu.cn`, `gitScheme=https` |
| App creator/admin: HTTPS clone, fetch, push | Allowed; Gitea push actor is that account |
| Explicit write account: HTTPS clone, fetch, push | Allowed; Gitea push actor is that account |
| Read account in the App team: clone, fetch | Allowed; push rejected |
| Account outside the acceptance org: clone, fetch, push | All rejected |
| No credential, forged `X-WEBAUTH-USER`, valid credential plus forged identity header | First two rejected; last acts only as authenticated account |
| Existing shared-owner App: SSH deploy-key fetch, push, and publish | Passed through `git-ssh.teamclu.cn:32222` using the existing daemon deploy-key path. The stored SSH remote stayed the same. |

## Rollback

1. Revert the flag change from GitOps #129 and let Argo roll Cloud API. Confirm the new Pod is Ready, `GITEA_ACCOUNT_AUTH` is absent or off, and public `/v1/git/host` returns 503. Keep `GIT_TOKEN_SECRET`, existing App SSH remotes, and deploy keys in place. Verify a dedicated legacy App can still publish through SSH.
2. If Gitea authentication also needs rollback, restore the previous Gitea Deployment configuration and sync only that Deployment with `prune=false`. Confirm the effective web and API reverse proxy authentication settings are off and the management API through the header-stripping proxy still returns 200.
3. Restore the previous Kong route or direct Gitea HTTP policies only after Gitea no longer accepts proxy identity headers. If the management PAT rotation must also be undone, restore the old token from the protected rollback Secret and restart Cloud API to pick it up. Never print either token.
4. Record the live Argo revisions, rollout health, public Git host check, management API status, and legacy SSH publish result. Clean up only the dedicated acceptance fixtures.

## Production evidence, 2026-11-29

- [GitOps #117](https://github.com/different-ai-studio/teamclu-k8s/pull/117) added the Nginx proxy using the Hangzhou ACR image. Argo synced the five proxy and policy resources at `e5545ce` with prune disabled. Before routing traffic through the proxy, the team verified the new Gitea management bot, rotated the Cloud API management credential with a protected rollback copy, and created the Git signing Secret. [GitOps #124](https://github.com/different-ai-studio/teamclu-k8s/pull/124) applied the Kong route and Cloud API proxy configuration at `c36efe2`. [GitOps #127](https://github.com/different-ai-studio/teamclu-k8s/pull/127) moved the Gitea pin to `c36efe2`. Only `gitea-private-bootstrap` was synced, with prune disabled. Cloud API direct HTTP to Gitea port 3000 timed out and its management request through the proxy returned 200.
- [GitOps #128](https://github.com/different-ai-studio/teamclu-k8s/pull/128) enabled Gitea reverse proxy authentication at `fd66391`. Argo synced only `Deployment/gitea` with prune disabled. Running Gitea accepted the configured `X-WEBAUTH-USER` from the trusted path. External anonymous, forged-header, and invalid Basic Git requests returned 401. The management API through the internal proxy still returned 200.
- [GitOps #129](https://github.com/different-ai-studio/teamclu-k8s/pull/129) enabled `GITEA_ACCOUNT_AUTH` at `7670c66`. Argo was Synced/Healthy and Cloud API Ready with unchanged image `sha256:1a43a6689cbf06db5ff08dd2ff003d79a47d7dea33c6ca919f8c87bd352c4999`. The public `/v1/git/host` changed from 503 to 200 with `gitHost=gitea.teamclu.cn` and `gitScheme=https`.
- The four dedicated accounts ran Git against synthetic App `df55d6fb-ef10-4f5b-9ee6-ac455565bc77`. Admin and writer cloned, fetched, and pushed. Reader cloned and fetched; writes, including with a forged admin header, were rejected by Gitea and did not create a ref. Outsider clone, fetch, and push, plus unauthenticated and forged-header reads, were rejected. Successful commits included `254d8399` (admin) and `aa764eda` (writer).
- Gitea recorded `commit_repo` activity for the admin push `254d8399` as `ueafeb7777f134cafa2be36b0183d0bef` and for the writer push `aa764eda` as `u00e6a30103c04090b0f88ee1d93e519f`. The writer also pushed `727cd40d` with an injected admin header; Gitea still recorded the writer as the actor. All three branch heads matched the pushed commits before cleanup.
- The dedicated legacy App `prod-p3-acceptance-20261128` completed SSH fetch, push, and publish after both the stage 2 policy update and the final account auth activation. The final run used the original daemon and JIT deploy key for `git-ssh.teamclu.cn:32222`, fetched and pushed `eeb23024`, and published the same commit. The daemon reported `live` with the artifact checked. The App returned HTTPS 200 with strict TLS validation.
- The writer and forged-header branches were deleted. The admin branch remains the fixture's default branch and seed. All four Git tokens were revoked and subsequently returned 401. All four Cloud API sign-outs returned 200, and local temporary credentials were removed. The four synthetic users, their isolated organizations and teams, and the dedicated App remain available for audit and repeat testing.

Cross-team org-visible access and grant-removal reconciliation are outside the four-role matrix above. Retire the historical Kong host and remove the management token rollback copy separately after the release rollback window.

## Follow-up: org-wide read projection (PR #2065)

The 2026-11-29 release kept image `89c1c48`, which projects an org-visible grant only to actors of the App's linked team. PR #2065 ships the source fix: members and connected agents of any team in the App's org receive read access through the App's Gitea read team, `/v1/git/access` reports the same org-wide result, a membership change in any team resyncs the org's Apps, and the Supabase reads behind the projection are paged past PostgREST's row cap. It takes effect only once a Cloud API image containing it is released and pinned through GitOps.

After that release, extend the matrix with these rows on the dedicated fixture:

| Principal and action | Expected |
| --- | --- |
| Same-org account in another team: clone, fetch | Allowed; push rejected |
| Account outside org, or without a grant on a personal App: clone, fetch, push | Rejected without leaking private repo metadata |
| Removed last org membership or revoked App grant | Read/write withdrawn after sync; reconciler restores any missed projection |

`services/fc/scripts/accept-prod-git-account-auth.sh` runs the scripted part of the matrix. Record and review the dedicated fixture first as a JSON file containing `purpose: "hangzhou-git-account-auth-acceptance"`, its `orgId`, `appId`, exact credential-free `repoUrl`, and an `accounts` mapping of `admin`, `write`, `read`, `outsider` to their `u<32-hex>` Gitea usernames. Set `TEAMCLU_GIT_FIXTURE_RECORD` to that file, `TEAMCLU_GIT_TEST_REPO_URL` to the same URL, and the dedicated `TEAMCLU_GIT_{ADMIN,WRITE,READ,OUTSIDER}_TOKEN` variables in a private shell. The script refuses any write target or role identity outside the recorded fixture, and its forged-header probes use the fixture's real admin identity. Optionally set `TEAMCLU_GIT_PERSONAL_REPO_URL` to check an ungranted personal App. It creates two acceptance branches and prints their hashes for a separate Gitea pusher-audit readback; remove those branches after recording evidence. It does not exercise an existing App's SSH publish, which needs its desktop/daemon workflow.
