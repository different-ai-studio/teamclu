# Hangzhou dev releases

Use this guide alongside the [Git workflow](git-workflow.md) when preparing
a TeamClu PR targeting `dev` or checking its Hangzhou ACK rollout. Dev shares
ACK and Argo CD with prod and uses dedicated namespaces, databases, object
storage, and logs.

## Before opening the dev PR

Fill in **Deployment Dependencies** in the [PR template](../../.github/PULL_REQUEST_TEMPLATE.md).
Write `None` if the change has no deployment dependencies. Otherwise, add
one `Reference` block per dependency with separate `Dev` and `Prod` status
lines and a `Rollout` line. The **PR format** check re-runs when you edit
the PR description.

- Link each related `teamclu-infra` or `teamclu-k8s` PR or tracking issue.
  Describe the specific dependency, such as a RAM permission, RRSA binding,
  environment variable, feature flag or Secret reference. Record names and
  references only for Secrets. For a Cloud API variable, update each affected
  deployment configuration and the Belayo key manifest where applicable.
  Check the existing [environment parity test](../../services/fc/test/deploy-env-parity.test.ts)
  for shared Compose configuration.
- List the exact SQL filenames and target database for migrations. Identify
  any required DBA step outside the migration runner and how to verify it.
- Record dev and prod status separately. For each dependency, include the
  owner, rollout order and expected verification. Mark production work that
  still needs a PR or apply, even when the dependency is already live in dev.
- Before merging to `dev`, verify the dependencies needed by the automatic
  rollout are live. If enablement is intentionally deferred, document the
  setting that keeps the merged code compatible and who owns enablement.

## After merge

Open **Publish production images** in [TeamClu Actions](https://github.com/different-ai-studio/teamclu/actions/workflows/prod-images.yml)
for the exact dev SHA. Check the image selections and record each relevant
`dev-release-*` artifact's source SHA and ACR digest from `image.json`.
If the build or rollout was skipped, inspect the plan and job summaries for
the reason and use the [release receipt rules](#when-the-candidate-has-no-new-rollout)
below before marking the candidate verified.

### Cloud API and Platform DB

When Cloud API or Platform migration inputs change, **Release Hangzhou dev**
in the same workflow consumes both image artifacts from the same commit.
It releases on a protected `dev` push when
`HANGZHOU_DEV_GITOPS_RELEASE_ENABLED=true`. The job opens and merges the dev
GitOps PRs after their checks. Pending SQL goes through preflight, apply
and ledger verification before the Cloud API and heartbeat image update.
With no pending SQL, it carries forward the verified ledger and updates
the workloads.

Check the run summary for the GitOps PRs and rollout verification. If the run
fails, check current Argo and ledger state before retrying. Use **Re-run all
jobs** so the image artifacts match the new run attempt.

To preview the Cloud API and Platform DB release plan, dispatch from `dev`
with `hangzhou_dev_dry_run` enabled and select `cloud-api` or `db-migrate`.
The build still publishes selected images to ACR. Dry-run applies only to
the GitOps release step. For a read-only review, inspect existing Actions
runs, artifacts, and GitOps state without dispatching a workflow. Image
selection is path-based, so even a README change under
`deploy/db-migrate-psql/` selects the migration image.
See the [migration runner contract](../../deploy/db-migrate-psql/README.md).

### Ops MCP and daemon

On a protected `dev` push with `HANGZHOU_DEV_GITOPS_RELEASE_ENABLED=true`,
**Publish production images** builds the workloads selected by the path-based
plan. **Release Hangzhou dev** uses the successful build artifacts from the same
source SHA and run attempt. If Cloud API and Platform DB are also selected,
their paired release runs first, including any pending migrations. Ops MCP
and daemon have separate GitOps PRs and rollout receipts.

1. In the source Actions run, match the `ops-mcp` or `amuxd` artifact's
   `image.json` to the merged dev SHA and ACR digest. The release bot opens
   a PR against `teamclu-k8s/main` that updates `workload.yaml` and
   `release.json` under `teamclu-service/<service>/dev/`.
2. The bot waits for GitOps **validate** to pass for that exact PR head.
   It verifies the head and base before merging. Record the PR and merge SHA
   from the source run, then let Argo CD auto-sync the dev Application.
3. Confirm Argo CD is Synced and Healthy, the Deployment is Ready, and the
   Ready Pods' actual `imageID` values match the pinned digest. Look for
   `evidence: pod_image_ids` and `Ready Pod imageID verified` in the
   release log. For Ops MCP, complete the [dev smoke](#ops-mcp-dev-smoke).
   For the cluster daemon, verify startup and the loopback readiness probe.
   Desktop QA uses a separately built Desktop candidate for its bundled daemon.

#### Recover a failed run and verify replay protection

- **GitOps CI failed.** The bot stops before merge. Open the generated PR's
  failed **validate** job and confirm the PR is unmerged. For a digest
  mismatch, compare the ACR build artifact with both the dev workload manifest
  and `release.json`. Fix the cause through the owning repo's PR. If GitOps
  `main` advanced during validation, retry against its current state.
  Use **Re-run all jobs** on the source run so the artifact names match
  the new attempt. Leave failed automation PRs unmerged.
- **GitOps merged but rollout verification failed.** Check the merge SHA,
  Argo application and resource tree, and the actual Ready Pod digest before
  retrying. An identical source SHA and digest rechecks the existing release
  without creating another GitOps PR. An identical SHA with a different
  digest, or diverged source history, fails the release.
- **Old build replay.** Once a newer source revision of the same workload is
  verified Ready, re-run all jobs for the older merged dev run. Expect
  `Dev <service> source predates the current release.` Check that no new
  GitOps PR was opened for that workload and that Argo and the Ready Pod still
  show the newer digest. Other workloads selected by the same run are evaluated
  independently. [Ops MCP replay](https://github.com/different-ai-studio/teamclu/actions/runs/50439593667/attempts/3)
  · [Daemon replay](https://github.com/different-ai-studio/teamclu/actions/runs/50435296494/attempts/4)

For a preview, dispatch from `dev`, select `ops-mcp` or `amuxd`, and enable
`hangzhou_dev_dry_run`. The build publishes the selected image to ACR. The
GitOps step checks the plan with read-only GitHub credentials and does not
exercise the Argo observer token.

#### Rotate the Argo CD read-only tokens

The `github-actions-observer` role in each AppProject has only
`applications, get` on the listed Applications. Keep the two project tokens
separate. Both GitHub Actions secrets are in
`different-ai-studio/teamclu` → `hangzhou-dev-release`.

| GitHub Actions secret | Argo AppProject | Applications |
| --- | --- | --- |
| `ARGOCD_DEV_OPS_MCP_AUTH_TOKEN` | `teamclu-dev-ops-mcp` | `teamclu-dev-ops-mcp` |
| `ARGOCD_DEV_AUTH_TOKEN` | `teamclu-dev-workloads` | `teamclu-dev-amuxd`, `teamclu-dev-cloud-api`, `teamclu-dev-db-migrations` |

1. Coordinate with the k8s owner before expiry. Use the approved private Argo
   CD admin session through ACK Workbench with TLS verification. The public
   observer endpoint serves GET requests only. Confirm the AppProject, exact
   application grants and existing token ID. Sign a new project-role token
   with a unique ID and finite expiry. For a 90-day rotation, run
   `argocd proj role create-token <project> github-actions-observer --id <new-id> --expires-in 2160h --token-only`
   with stdout directed to an approved secret store and shell tracing disabled.
   Record the token ID and expiry. Argo only returns the value at creation.
2. With the new token and strict TLS against `https://argocd.teamclu.cn`,
   use `GET /api/v1/applications/<app>` with
   `appNamespace=argocd&project=<project>` on every request.
   - Expect 200 on each allowed Application. Verify its project and
     `teamclu-dev` destination namespace. For Ops MCP, daemon and Cloud API,
     expect 200 on the same path with `/resource-tree` appended.
   - On `/resource`, verify the workload's Deployment using
     `namespace=teamclu-dev&group=apps&version=v1&kind=Deployment&resourceName=<name>`.
     Use `ops-mcp`, `amuxd` or `cloud-api` for the name. For DB migrations,
     the public observer has no resource-tree route. Check the Application
     and use `/resource` with `batch/v1` for a known migration Job if present.
   - Expect 403 when reading an existing, exposed Application in the other
     project with its actual project parameter. Record status codes without
     logging authorization headers or token values.
3. Replace only the matching secret in `hangzhou-dev-release`. Use the
   GitHub Environment UI or pass the token via standard input to
   `gh secret set <secret-name> --repo different-ai-studio/teamclu --env hangzhou-dev-release`.
   Confirm the secret's update time. Keep the old token valid until old runs
   have finished and an approved live dev release has used the new secret
   to verify Argo CD and Ready Pod digests. For the shared token, confirm
   the read scope for all three Applications. A dry-run or a skipped old
   build cannot verify the stored secret.
4. Revoke the old token in the private admin session. With Argo CD 3.6.1,
   use `argocd proj role list-tokens <project> github-actions-observer --unixtime`
   to match the old ID to its UNIX issued-at value, then run
   `argocd proj role delete-token <project> github-actions-observer <old-issued-at>`.
   If tokens share that issued-at second, use the private API by exact ID
   with `DELETE /api/v1/projects/<project>/roles/github-actions-observer/token/-1?id=<url-encoded-old-id>`.
   Confirm the old ID is gone, the new ID is still listed, and the new token
   still passes the read checks. If verification fails before revocation,
   restore the previous secret through the approved secret store if it is
   still valid, or issue a replacement for the same role.

[Argo CD project roles](https://argo-cd.readthedocs.io/en/stable/user-guide/projects/)
· [Argo CD 3.6.1 token commands](https://github.com/argoproj/argo-cd/blob/v3.6.1/cmd/argocd/commands/project_role.go)
· [Argo CD 3.6.1 token lookup](https://github.com/argoproj/argo-cd/blob/v3.6.1/pkg/apis/application/v1alpha1/app_project_types.go)

### Other dev workloads and configuration

AI Gateway follows its reviewed dev GitOps rollout through `teamclu-k8s`.
Apply standalone RAM, Kubernetes configuration and Secret changes through the
relevant owner and PR. Check that rendered changes target the intended dev
workload and namespace.

### When the candidate has no new rollout

1. Confirm the plan skipped the workload because its image inputs did not
   change. If a changed workload failed to deploy, was disabled, or is still
   pending, resolve that state before reusing a receipt.
2. Start from the digest actually running in dev. Trace it to the GitOps merge
   and the build artifact's source SHA. Compare that deployed SHA with the
   candidate SHA for the affected workload's build inputs and migrations.
   Verify that the configuration, dependency state, and ledger relevant to the
   intended release still match the receipt. An equivalent source tree alone
   cannot show a workload is Ready.
3. Record both SHAs, the running digest, GitOps merge, and any relevant ledger
   evidence. Attach the smoke result needed for this candidate. Reuse an
   earlier smoke result only when its scope and verified inputs still match,
   and explain that in the receipt. Run any missing smoke checks before
   marking the candidate ready.

### Verify and record

Record the source SHA, image digest, GitOps merge SHA and relevant migration
receipt. Verify Argo CD is Synced and Healthy, and confirm the Ready workload
runs the reviewed image. Use the workflow evidence and workload readback,
then run the affected service's smoke checks. Update the PR or linked issue
if the actual dependency or rollout order differs from the plan. The
[production runbook](hangzhou-production.md#plan-a-dev-promotion) uses those
records to plan promotion to `main`.

## Ops MCP dev smoke

For client setup and read-only queries, see the [Ops MCP connection guide](../../services/ops-mcp/README.md) and select `ops-mcp-dev`.

- Use `https://ops-mcp.dev.teamclu.cn`. Over TLS,
  `/.well-known/oauth-protected-resource/mcp` and
  `/.well-known/oauth-authorization-server` return HTTP 200 and identify the
  dev resource and issuer. Anonymous `GET` and `POST /mcp` return 401 with
  the dev `WWW-Authenticate` challenge.
- Use the approved dev WeCom OAuth connection. List the MCP tools, call
  `get_service_health`, and query dev SLS for the probe's audit entry.
  Match its request ID and Pod name to the new Pod. For Studio, verify the
  connection is read-only using connection metadata.
- Ops MCP keeps opaque access-token records and OAuth grant state in
  Pod-local memory. After a Pod replacement, an old token receives the
  401 challenge. Start a fresh dev WeCom login before retrying the
  authenticated smoke.

### Example release receipt (2026-12-06)

The source revision `526a77ee8f085592031927c02c8df117dd1864cf` passed
[branch CI](https://github.com/different-ai-studio/teamclu/actions/runs/47658675251).
[ACR publication](https://github.com/different-ai-studio/teamclu/actions/runs/47658675369)
produced the Ops MCP digest
`sha256:f3901f7e826a81a296236cb0ca329fa945a799fc0ef8c32e4f9f79fbc921f3b3`.
[GitOps PR #207](https://github.com/different-ai-studio/teamclu-k8s/pull/207)
pinned it in dev and merged as `e94bf6f334f4b6a9af53c224808d4ebd748eaec3`.
Argo was Synced and Healthy, and the Ready Pod `ops-mcp-84896cc4dd-2ljc8`
reported the same `imageID` with zero restarts. Ops MCP source and migration
inputs matched the previous deployment.

Public OAuth smoke passed. After a new WeCom login, the dev session listed
12 tools and health returned `ok`. Dev SLS recorded request
`99a995f5-21ba-4880-9658-8bfe0570e731` on the new Pod. Studio returned
`teamclu_dev_studio_reader` with `transaction_read_only=on`.
This receipt covers the separate Ops MCP GitOps rollout.

## Desktop deployment Git synchronization (2026-12-19)

[Issue #2266](https://github.com/different-ai-studio/teamclu/issues/2266) was
addressed by [PR #2547](https://github.com/different-ai-studio/teamclu/pull/2547)
and [PR #2614](https://github.com/different-ai-studio/teamclu/pull/2614).
The desktop and daemon release source was
`bf5342a57c4f6f03a1b7882356725f42f7f8cc96`, which includes the follow-up merge
`a7cb3a5c439f2935c18bc5ca61a9ffa5ec104973`.

- QA downloaded the [macOS arm64 dev desktop artifact](https://github.com/different-ai-studio/teamclu/actions/runs/50433865000/artifacts/17288322742)
  from GitHub Actions and verified its archive checksum and app signature.
  The archive SHA-256 was
  `e66ae6067d61c95b96b935a60f5ba579cbe07e6834cda7671bb66b8aa40c636e`.
  Both the running desktop and its managed local daemon came from that bundle
  and connected to `https://api.dev.teamclu.cn`.
- The [ACR build](https://github.com/different-ai-studio/teamclu/actions/runs/50433799669)
  produced daemon digest
  `sha256:4555d43ba36ce4143b233fee03743d8168352425a114008c36fb825f39f06f09`.
  [GitOps PR #430](https://github.com/different-ai-studio/teamclu-k8s/pull/430)
  pinned it at `3cabe55089006e33d8a5d9b0f2e82af9ff470dfd`.
  Argo reported Synced and Healthy, and the Ready `teamclu-dev/amuxd` Pod
  reported the same image digest with zero restarts.

QA clicked the native desktop deployment button on a dedicated dev test app.
The managed agent checked the local and remote Git state in all three cases.

| Checkout state | Result |
| --- | --- |
| Clean and only behind | Passed. The agent recommended `git pull --ff-only`. |
| Local changes and only behind | Passed. The agent first recommended saving local changes, then fast-forwarding and restoring the saved edits. |
| Diverged | Passed. The agent recommended resolving the divergence and conflicts manually and identified `--ff-only` as inapplicable. |

Each case stopped before deployment and performed no automatic merge, rebase or
push. The remote stayed at `16cc2a1`, the live revision stayed at `6c097e8`,
and the public HTTP response matched the baseline byte for byte. QA restored
the original checkout branch and preserved its two existing stash entries.
This run covered the published macOS arm64 desktop refusal path. Successful
deployment after synchronization and remote-update races were outside this run.
