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

After the GitOps release tooling supports on-demand refresh, set the
`hangzhou-dev-release` environment variable
`HANGZHOU_DEV_ARGO_REFRESH_ENABLED=true` to enable it for protected `dev`
pushes. The release asks Argo CD for a normal refresh after merging a new
Platform DB preflight, DB apply, or Cloud API PR. Argo CD writes the refresh
annotation using its API server identity. The release token keeps its
Application read permissions. The release falls back to polling if the
request fails and still verifies the GitOps revision, migration result and
ledger, or workload digest and smoke checks for the corresponding phase.
Set the variable to `false` to restore polling alone.

See the [release timing baseline](../verification/hangzhou-dev-release-timing.md)
for the sampled runs and the checks to repeat when enabling refresh.

To preview the Cloud API and Platform DB release plan, dispatch from `dev`
with `hangzhou_dev_dry_run` enabled and select `cloud-api` or `db-migrate`.
The build still publishes selected images to ACR. Dry-run applies only to
the GitOps release step. For a read-only review, inspect existing Actions
runs, artifacts, and GitOps state without dispatching a workflow. Image
selection is path-based, so even a README change under
`deploy/db-migrate-psql/` selects the migration image.
See the [migration runner contract](../../deploy/db-migrate-psql/README.md).

### AI Gateway, Ops MCP and daemon

On a protected `dev` push with `HANGZHOU_DEV_GITOPS_RELEASE_ENABLED=true`,
**Release Hangzhou dev** uses the successful `ai-gateway`, `ops-mcp`, and
`amuxd` build artifacts selected for that run. Cloud API and migrations run
first if selected.

1. Match the build's `image.json` source SHA and digest to the GitOps PR for
   each workload. The bot updates the dev manifest and `release.json`, then
   merges after **validate** passes for that PR head. AI Gateway uses the
   `teamclu-service/model-gateway/dev/` overlay and the
   `teamclu-dev-model-gateway` Argo Application.
2. Record the GitOps merge SHA. Verify Argo is Synced and Healthy and the
   Ready Pods' actual `imageID` values match the build digest. Look for
   `Ready Pod imageID verified` in the release log. For Ops MCP, run the
   [dev smoke](#ops-mcp-dev-smoke). For amuxd, check the loopback readiness probe.
3. If GitOps CI fails, the PR stays unmerged. Resolve the cause and use
   **Re-run all jobs**. If the PR already merged, check Argo and the running
   digest before retrying. A replay of the same SHA and digest rechecks the
   rollout without opening another PR.
4. To verify the old-build guard, re-run an older build after a newer digest
   is Ready. Expect `Dev <service> source predates the current release.`,
   no new PR for that workload, and the same newer Ready Pod digest.
   [Ops MCP replay](https://github.com/different-ai-studio/teamclu/actions/runs/50439593667/attempts/3)
   · [Daemon replay](https://github.com/different-ai-studio/teamclu/actions/runs/50435296494/attempts/4)

The `hangzhou_dev_dry_run` preview still publishes the selected image to ACR
and uses read-only GitOps credentials. Desktop QA uses a separately built
candidate for its bundled daemon.

#### Rotate the Argo CD read-only tokens

The secrets are in the TeamClu GitHub environment `hangzhou-dev-release`.
The Argo roles grant `applications, get` only for the listed apps. Use
`github-actions-ai-gateway-observer` for AI Gateway and
`github-actions-observer` for the other tokens.

| Secret | AppProject | Applications |
| --- | --- | --- |
| `ARGOCD_DEV_AI_GATEWAY_AUTH_TOKEN` | `teamclu-dev-workloads` | `teamclu-dev-model-gateway` |
| `ARGOCD_DEV_OPS_MCP_AUTH_TOKEN` | `teamclu-dev-ops-mcp` | `teamclu-dev-ops-mcp` |
| `ARGOCD_DEV_AUTH_TOKEN` | `teamclu-dev-workloads` | `teamclu-dev-amuxd`, `teamclu-dev-cloud-api`, `teamclu-dev-db-migrations` |

1. Before expiry, use the authorized private Argo admin session to issue a
   fresh token for the same role. Set a unique ID and finite expiry
   (90 days is `2160h`). Save the value securely at creation.
2. On `https://argocd.teamclu.cn`, verify the new token can read each allowed
   Application and the workload resource trees. Use
   `appNamespace=argocd&project=<project>` on requests under
   `/api/v1/applications/<app>`. DB migrations expose the Application and
   individual resources only. A read of an exposed app outside the role
   allowlist with its actual project parameter must return 403.
3. Update only the matching secret in `hangzhou-dev-release`. Keep the old
   token valid until in-flight runs finish and a real dev release verifies
   the rollout with the new secret. A dry-run does not load the secret.
4. Revoke the old token in the private admin session. With Argo CD 3.6.1,
   CLI deletion uses the old token's Unix issued-at time. If tokens share
   that second, have the k8s owner revoke by exact ID. Verify the old ID is
   gone and the new token still passes the read checks.
   [Argo CD project token commands](https://argo-cd.readthedocs.io/en/stable/user-guide/projects/)
   · [Argo CD 3.6.1 CLI](https://github.com/argoproj/argo-cd/blob/v3.6.1/cmd/argocd/commands/project_role.go)

### Other dev workloads and configuration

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

## C1 FC version pilot

The B2 core acceptance is closed. C1 verifies stable routing independently.
Keep C1 disabled until the [C1 acceptance checklist](../verification/application-environments-c1.md)
and each applicable gate below have an owner and explicit authorization for
the next step. Limit the pilot to one synthetic private Data App. Use Ops MCP
for read-only Dev checks. Coordinate database changes with DBA, RAM with
infra and ACK/GitOps with the k8s owner.

### Before the first write

1. Compare the live ledger and checksums with the candidate. The proposed
   order under [migrations](../../services/supabase/migrations/) is
   `20261231070000_app_fc_versions.sql`,
   `20261231070100_app_fc_switch.sql`,
   `20261231070110_app_fc_reconcile.sql`,
   `20261231070120_app_fc_alias_dispatch.sql`,
   `20261231070130_app_fc_rollback.sql`,
   `20261231070200_app_fc_retention.sql`,
   `20261231070210_app_fc_cleanup_checkpoints.sql`,
   `20261231070220_app_fc_adoption_binding.sql` and
   `20261231070230_app_fc_rollback_recovery.sql`. Resolve any collision
   before merge. Never edit an applied file.
2. Rehearse the full chain on a disposable copy with the actual role split.
   Use one owner for C1, retain B1/B2 definer owners and verify the ability
   to ALTER `amux.app_environment_operations`. Check all SQL preconditions
   under the runner identity, including RLS visibility, column grants and
   EXECUTE on `environment_operation`, `operation_fence`,
   `assert_environment_fence`, `runtime_app`, `begin_environment_release`,
   `lock_environment_snapshots` and `environment_uninstall`. Include SELECT
   on required secret metadata and variable columns, UPDATE on operation
   snapshot/state/lease/finish, cutover row locking and TRIGGER on release
   references, operations and `amux.app_environments`. Verify service RPC access and denial of direct
   client table access. Stop on a gap and request a scoped DBA review.
3. Verify the resident Cloud API identity in the target account and region.
   Check FC function and code reads/writes, paginated version list, publish,
   read and delete, Alias list/read/create/update/delete, Trigger inventory,
   creation and in-place update, scaling reads/writes/removal, custom domain
   inventory and uninstall permissions. Check VPC connectivity, private JWT,
   OSS sealed-object access, application migration ledger visibility, version
   headroom and instance capacity. CLI results alone are insufficient.
   Prove exclusive write ownership before any switch or deletion. FC has no
   compare-and-swap protection against another writer.
4. Provision a dedicated HMAC secret `APPS_FC_EVIDENCE_KEY` with 32 random
   bytes encoded as canonical Base64, distinct from `APP_SECRETS_ENCRYPTION_KEY`.
   Set `APPS_FC_EVIDENCE_KEY_VERSION` to a stable identifier matching
   `^[a-zA-Z0-9_.-]{1,64}$`. Verify identical references on all replicas.
   Record only the version and Secret reference. Changing the key or version
   can invalidate old evidence and block recovery. Rehearse rotation separately.
5. Agree on the recovery owner, read-only evidence sources and an authorized
   exit path before adoption. Use the [operator entry](../../services/fc/src/ops/fc-adopt.ts)
   below only for a newly authorized synthetic B2 baseline. It cannot import
   an older deployment or accept expected configuration from a client.

### One-shot baseline and adoption

1. Use an isolated operator process from the reviewed Cloud API image with
   the same trusted server configuration and no request tracing or stdin
   logging. Require a normal platform operator session with Admin on this
   application environment. Support sessions are rejected. Restrict the
   operator process to the authorized app and pair below, private JWT and
   `APPS_FC_ADOPT_ENABLED=true`. Keep versioned deploy off throughout this
   procedure. Do not enable adoption on request-serving workers.
2. Prepare a fresh active B2 multi-environment ZIP deployment from hosted
   Gitea using ordinary preflight, upload and build. Reserve its finalize for
   the operator. Run `node dist/ops/fc-adopt.js --finalize-baseline <appId> <environmentId> <attemptId>`
   in that process. Use a private bidirectional pipe. Send one JSON line
   with `accessToken` and `finalize` (the original B2 finalize payload after
   removing top-level selectors, keeping the full source pin). Never place
   secrets or request bodies on the command line, in logs or on disk.
3. Wait for `baseline_live`. Verify the IDs and independent B2 live receipt.
   The process holds the effective FC write configuration in memory with
   the provider identity, sealed CRC64, hosted repository and binding revision.
   Keep it running during the separately authorized same-bytes probe and
   cleanup. Do not confirm until the probe passes and the original entry
   remains intact. EOF or invalid confirmation stops before adoption.
4. On explicit approval send a second line `ADOPT <challenge>` using the
   challenge from that process. The process reauthenticates the same operator,
   rechecks Admin and source binding, then starts an independent adoption
   operation against the exact serving generation. The `begin_fc_adoption`
   transaction compares the original binding revision under the B1 lock.
   Stale evidence rolls back the reservation. It never redeploys.
   Verify the `adopted` receipt, stable and private Trigger independently.
   Close the admission flag. A lost process or replay of finalize cannot
   reconstruct the evidence. Preserve the baseline, check for an unresolved
   operation and follow the unknown-result rules below. Never substitute
   current LATEST, retry the cloud write or synthesize expected values.

### Rollout and admission

Apply the database chain first. Verify ledger, effective ACLs and legacy
health with C1 admission empty. Deploy compatible Cloud API and heartbeat
code before enabling any client action. Verify rollout completion, no old
workers or in-flight operations, existing URLs, login, legacy writes and
the single Cron tick. Keep the existing B1 pilot list unchanged outside the
authorized sample. Capture a baseline and prove the same-bytes publication
gate in the checklist before adoption. Stop if FC cannot issue distinct
versions, preserve the original endpoint or block legacy writes.

Require `APPS_FC_ORIGIN_MODE=private-trigger-jwt`, the app in
`TEAMCLU_APP_ENVIRONMENT_PILOT_IDS` and exact comma-separated
`appId/environmentId` pairs in `APPS_FC_ENVIRONMENTS`. Start with no pairs.
Set each flag to the literal `true` only for its authorized phase. Missing
flags keep the action disabled.

| Flag | Scope |
| --- | --- |
| `APPS_FC_ADOPT_ENABLED` | Existing exclusive function, one private HTTP Trigger, supported capacity (minimum 0 or 1), no direct domain. Close after adoption. |
| `APPS_FC_DEPLOY_ENABLED` | First publication or subsequent versioned ZIP deploy. Verify stable and unchanged capacity. |
| `APPS_FC_ROLLBACK_ENABLED` | Same-environment preview and confirmed switch with matching config, credentials and actual migration ledger. |
| `APPS_FC_GC_ENABLED` | Physical version cleanup. Also requires `APPS_FC_SINGLE_WRITER=true`. |
| `APPS_FC_UNINSTALL_ENABLED` | Managed undeploy, independent of GC. Also requires `APPS_FC_SINGLE_WRITER=true`. |

The single-writer flag enforces admission for GC and uninstall only. Keep
the operational exclusion in force for deploy, rollback and adoption too.
Removing a pair or reverting an image does not reset persisted entry mode.
Do not downgrade to a writer that assumes LATEST.

### Unknown results and exit

- The configuration guard blocks changes to the target environment's
  `desired_config_ref` from deployment claim through completion and throughout
  pending adoption or rollback. Retry variable put, delete or copy only after
  the operation ends. Do not disable the trigger.
- After a lost rollback begin response, the same request can cancel under
  its original fence only before Alias reservation. A reserved rollback can
  end as failed only on a matching SDK rejection (400 InvalidArgument or
  403 AccessDenied), matching private marker digest, no dispatch ACK and a
  verified read of the original unweighted stable and serving evidence.
  Older generic rejection records and ambiguous responses cannot authorize
  failure. Only exact `rollback_cancelled`, `rollback_not_written` or success
  receipts settle an uncertain retry. Generic 401/403/404/409 responses do
  not. A historical receipt can outlive the generation. Refresh history for
  the current serving pointer.

- Freeze additional writes. Preserve the original request, actor, operation,
  attempt, fence, generation, binding revision and request hash securely.
  For deploy or rollback, use the exact original request for read-only
  reconciliation and possible receipt completion. Require an intact fence,
  matching dispatch or verified checkpoint, version and operation markers,
  Function ID, unweighted stable, private Trigger and fresh evidence.
  A reserved Alias step alone proves no dispatch. A crash before recording
  dispatch, an ambiguous create or publish, or a partially adopted entry
  can leave a non-expiring lock. There is no general operator unlock or
  automatic rollback. Escalate for reviewed recovery with DBA and FC owners.
  Never replay the cloud write, edit the pointer, force a failed receipt
  or switch an Alias manually to complete acceptance.
- Keep physical GC off for the first scan. Use the existing
  `/v1/internal/app-cron/tick` and review redacted candidates via
  [planFcGc](../../services/fc/src/lib/app-environments/fc-retention.ts).
  The HTTP response omits GC counters. The internal planner needs a trusted
  caller for a redacted report. A preview can repeat after restart. Preserve
  the five latest distinct successful versions by first switch, all current
  and referenced versions, unresolved operations and confirmed never-served
  failures younger than 24 hours. Keep B2 Release and OSS retention separate.
  Only authorized unreferenced synthetic versions may be removed. A batch
  covers at most eight environments with at most one deletion per environment
  per day. Track eligible count, oldest age, quota headroom and pending
  deletes. Frequent releases can outpace cleanup. Require full list absence
  and a definitive version 404. An uncertain deletion stays under observation
  without another delete. Check abandoned GC leases before removing admission.
- Drain in-flight work, disable writes and remove the sample pair to verify
  legacy writes fail closed. If needed, restore only that pair and its app
  admission under authorization for managed uninstall. Keep the other
  actions disabled. Verify withdrawal, Cron shutdown and each checkpoint
  through scaling, stable, registered versions and Function removal. Confirm
  Trigger absence, current OSS objects, application state and zero outstanding
  operations. Account for retained history and unresolved resources separately.
  Remove all C1 pairs, restore the original B1 list, close all pilot switches
  and verify rendered configuration and legacy health. Keep the offline
  tombstone. Do not claim cleanup while any result remains unknown.
