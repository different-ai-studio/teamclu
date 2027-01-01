# Hangzhou production releases

Hangzhou production uses TeamClu GitHub Actions to publish images and
`different-ai-studio/teamclu-k8s` to release them on ACK. This runbook covers
Cloud API and the existing private platform RDS database (`teamclu_platform`).
Atlas stays dormant. Use the shared [Git workflow](git-workflow.md) for source
promotion. [Belayo](../../deploy/belayo/README.md) and
[Desktop](desktop.md) have their own release procedures. For a Desktop
release that depends on a backend change, verify that change in the target
environment before publishing the client.

## Inspect production with ops-mcp

[TeamClu ops-mcp](../../services/ops-mcp/README.md) gives authorized AI agents
read-only access to Hangzhou Prod. Sign in with WeCom and use the `prod_ops`
role to query business tables with `execute_sql` and access Studio tools.
Use the approved DBA connection to read `_selfhost.schema_migrations` and
follow the database release steps below to apply and verify migrations.

## Plan a dev promotion

Before opening a release PR, record the exact `dev` SHA to promote and the
current `main` SHA. Review the dev PRs represented in the proposed source
diff. Reconcile backports and production hotfixes against `main` so they
are accounted for in the release tree. Read each PR's **Deployment
Dependencies** section using the [dev release guide](hangzhou-dev.md).
Follow the linked changes and verify their actual production status. If
dependency information is missing, clarify it with the owner and record it on
the dev PR or its linked issue before finalizing the release plan. Record the
candidate's dev rollout and smoke evidence. When the candidate did not publish
new workload images, follow the dev guide's
[release receipt rules](hangzhou-dev.md#when-the-candidate-has-no-new-rollout).

Include these sections in the release plan and carry them into the source PR.

1. **Production dependencies.** For each feature, state whether it is enabled in
   this release or deferred. List the required Terraform/RAM, GitOps, environment
   variables and Secret references as applicable. For each dependency, record the
   production status, owner, PR or issue, required order and how to verify it.
   For deferred enablement, record the setting that keeps the feature disabled
   and who owns the follow-up. Keep secret values out of the plan.
2. **Database migrations.** Record the target database, pending SQL filenames
   and the expected ledger change, or state that no migration is planned. List
   DBA steps such as function ownership changes, followed by their readback.
   Reconcile the reviewed batch with the published image inventory and the live
   predecessor ledger before apply, as described below.
3. **Source promotion PR.** Open a TeamClu PR targeting `main` for the
   recorded dev SHA, with the target environments, dependency order and rollout
   verification. Recheck the plan if the selected source or production
   prerequisites change before merge.

For a Hangzhou-only promotion, prefix the actual **merge commit title** with
`[hangzhou-only] ` when the diff would trigger Belayo Cloud API. Check the
other Belayo workflow path filters before merge. Verify the Belayo Cloud API
deploy job is skipped for the resulting `main` SHA.

## Hotfix

Use a hotfix when a production incident needs a code fix before the next
scheduled release. If a known-good release can restore service safely, use
the rollback procedure below. If the impact can wait, include the fix in the
next verified [dev promotion](#plan-a-dev-promotion).

### Plan and release a hotfix

1. Assign one release owner for the affected component and coordinate with any
   production rollout already in progress. Record the incident, affected
   components, running source SHA and image digest, and the known-good digest
   and configuration. Agree on rollout and rollback criteria before merging.
2. Branch from the latest `main` and prepare a minimal PR back to `main`.
   Compare the candidate with the running version, including any commits on
   `main` that have yet to deploy. If the candidate includes unapproved
   changes, revise the release plan before proceeding. Use the incident
   reproduction or a focused regression test to verify the fix. Record the
   target environment, deployment dependencies and smoke checks in the PR.
   Check which workflows the merge triggers and confirm that their deployment
   targets match the approved scope before merging.
3. Merge the reviewed PR after CI passes. Use the image artifact for the exact
   merge SHA and deploy the reviewed digest through GitOps. If the fix needs
   a database migration, follow [database planning](#plan-the-database-release)
   and complete [preflight, apply, and ledger verification](#merge-the-database-release-and-verify-the-ledger)
   before rolling out code that depends on the migration. For Cloud API, use
   the [existing rollout steps](#release-cloud-api).
4. Verify Argo CD is `Synced` and `Healthy` at the reviewed revision or an
   equivalent descendant. Check that the Ready Pods run the expected digest,
   rerun the incident smoke check, and record the results and release links.

### Roll back a hotfix

If the rollout fails, the original fault persists, or the agreed smoke checks
fail, pause further rollout. Recheck the live Argo revision and operation
state, running digest, and database ledger if a migration was involved. Once
the previous operation is terminal, restore the known-good digest and any
required matching configuration through a reviewed GitOps PR if they are
compatible with the current schema. Verify Argo, the running digest and the
same smoke checks after rollback. If the old version cannot run on the current
schema, coordinate a forward fix or a separately approved restore with the
DBA and platform owner. Follow the [migration recovery procedure](#retry-and-rollback)
for a failed or uncertain migration.

### Sync the hotfix back to dev

After production verification, open a `main` → `dev` PR linked to the hotfix
and merge it with a merge commit after the dev checks pass. Resolve conflicts
so that `dev` retains the fix and its existing changes. If production required
a source revert or follow-up fix, reconcile that outcome in the sync PR.
Verify the resulting `dev` revision and confirm the next promotion candidate
still contains the intended fix.

## Release from GitHub

1. Merge the reviewed source PR in [TeamClu](https://github.com/different-ai-studio/teamclu)
   and download the successful production image artifacts.
2. If the release has pending database migrations, coordinate the ledger and
   schema checks with the DBA. Verify the RAM/RRSA, network, Secret references
   and configuration that each migration Job requires before merging that
   Job's PR. In [teamclu-k8s](https://github.com/different-ai-studio/teamclu-k8s),
   merge the reviewed preflight PR, verify its result, then merge the reviewed
   apply PR and verify the apply and ledger readback.
3. Verify the remaining production dependencies before the Cloud API rollout
   in the order recorded in the plan. Apply any GitOps settings that must
   change with the image in the same reviewed rollout PR. Merge it only after
   any applicable migration readback and earlier dependencies are verified.
   With auto-sync on, wait for `Synced` and `Healthy`.

Release operators perform these steps in GitHub. The DBA supplies database
verification. Platform operators handle one-time enrollment and troubleshoot
cluster access when needed.

## One-time enrollment for platform operators

1. Review and merge the TeamClu publishing changes and the independent
   `db-migrations` Application in `teamclu-k8s` through their PRs. Enroll the
   Application in Hangzhou Argo CD using the approved GitOps bootstrap.
   Confirm `argocd/db-migrations` uses the existing workload AppProject,
   targets `teamclu-prod`, and renders the empty overlay at the reviewed Git
   revision. Auto Sync is enabled and prune is disabled. Enrollment has no
   release Job.
2. Provision the dedicated `db-migrate-platform-admin` Secret in
   `teamclu-prod` through the approved credential handoff. It supplies
   `PGUSER` and `PGPASSWORD` for the standing `teamclu_platform_admin`
   migration identity. Check Secret keys without printing their values.
   Confirm private RDS connectivity, ACK DNS and the migration NetworkPolicy.
   Limit use of this Secret to the migration Job. The account has broad
   platform database privileges, so treat workloads that can mount it
   as able to use those privileges. Keep production connection settings in
   private GitOps and credentials in the Secret. Repeat the Job preflight
   after credential rotation.
3. Confirm the Hangzhou ACR Personal repository
   `teamclu/teamclu-prod-db-migrate` is public and reachable from Hangzhou
   ACK. The release preflight Job runs the selected image in ACK before
   the apply PR is merged.
4. Configure the [Argo CD Actions integration](https://github.com/different-ai-studio/teamclu-k8s/blob/main/docs/production-argocd-actions.md).
   GitHub-hosted runners use the scoped Argo CD credentials in repository
   Actions Secrets. Release operators do not need to copy the credentials.

## Build images

Merge source changes through the normal TeamClu CI and PR checks. The **Publish
production images** workflow observes changes between the before and after
commits of a push to `main`. Changes in `services/fc/` publish the Cloud API
image. Top-level SQL changes in `services/supabase/migrations/` or changes in
`deploy/db-migrate-psql/` publish the psql migration image. When both inputs
change, both builds use the same `main` commit. Use **Run workflow** on `main`
to publish current inputs on demand, including AI Gateway and amuxd. This
workflow publishes to `registry.cn-hangzhou.aliyuncs.com/teamclu` using
the existing GitHub Actions ACR credentials. It has no cluster or database access.

Each matrix entry uploads `prod-release-<image-name>-<source-commit>`. Download
`image.json` and record its `image_ref` (the ACR VPC digest reference),
`source_commit` and `build_run`. The DB artifact also includes
`migrations.sha256`, read back from the published image and compared with the
build checkout. Treat those records as inputs to the release plan. Preserve
them and the release receipt in the private GitOps PR before Actions artifacts
expire. The build contains the current public migration SQL inventory. Review
a batch against the live ledger before deciding which files are pending.

### Publish Cloud API to ACR Enterprise

The optional Enterprise publication job copies the Cloud API image from ACR
Personal by its immutable manifest digest. The Personal artifact remains the
input to the existing release process. The Enterprise job verifies the manifest
by tag and digest and reads the config blob back to verify its digest and
`linux/amd64` platform. It records the verified Enterprise digest in the GitHub
Actions summary and has no GitOps or cluster permissions.

Before enabling the job, complete the [Enterprise ACR infrastructure setup](https://github.com/different-ai-studio/teamclu-infra/blob/main/docs/prod-acr.md).
Enable the production Registry public endpoint in `teamclu-infra`. The job runs
on GitHub-hosted `ubuntu-latest` and reaches the registry directly over HTTPS.
Keep the Cloud API repository private and require registry authentication for
push and pull. Create the `hangzhou-prod-acr-publish` GitHub environment and
restrict deployments to the protected `main` branch. In the production account,
allow `cr:GetAuthorizationToken` in a separate statement with `Resource: "*"`,
as required by the ACR API. Scope `cr:PullRepository` and `cr:PushRepository` to
the exact Enterprise repository ARN for
`teamclu/teamclu-prod-cloud-api`. Keep endpoint administration and other
repositories outside the publisher policy. See [ACR RAM authorization](https://help.aliyun.com/en/acr/user-guide/ram-authorization-information).

| GitHub Actions variable | Value |
| --- | --- |
| `HANGZHOU_PROD_ACR_OIDC_PROVIDER_ARN` | OIDC provider ARN in the `hangzhou-prod-acr-publish` environment. |
| `HANGZHOU_PROD_ACR_PUBLISH_ROLE_ARN` | Scoped publisher role ARN in the environment. |
| `HANGZHOU_PROD_ACR_INSTANCE_ID` | Hangzhou production Enterprise ACR instance ID in the environment. |
| `HANGZHOU_PROD_ACR_CLOUD_API_ENABLED` | Repository-level `true` enables copying successful `main` Cloud API publications. Leave unset until manual verification passes. |

On protected `main`, run **Publish Cloud API to Hangzhou ACR Enterprise** with
the currently approved `sha256:…` digest to verify OIDC, public HTTPS
connectivity, and publication before enabling the automatic job. Repeating the
same digest reverifies the existing immutable Enterprise tag. A different digest
at that tag or an authentication failure stops the job. Review the Enterprise
manifest and config digests in the run summary. Production image references
continue to follow the separate reviewed GitOps release.

## Plan the database release

1. Use the approved DBA route to read the current ledger from the platform RDS
   primary. Save the exact filename set privately and compare it with the SQL
   inventory. Imported historical entries can legitimately lack a matching
   current source file. Treat unexplained entries, gaps, or changes to files
   previously applied as blockers. Correct a deployed migration with a new
   file. Use the full filename as the release target since legacy timestamps
   can repeat.
2. Review the pending SQL and dependency order explicitly. Check the current
   object owners and the platform administrator's effective permissions, runtime
   impact, compatibility with the running Cloud API, and backup posture. Use
   SQL that can run in a PostgreSQL transaction through the psql runner. An
   operation that requires its own transaction or cannot run inside one needs
   a separately reviewed release procedure.
3. Copy the exact approved lines from the image's `migrations.sha256`, in
   filename order, into the private GitOps batch manifest. Record the verified
   database identity, the target filename and the predecessor count and digest.
   Obtain the count and digest directly from the DBA readback at the start of a
   new release:

   ```sql
   SELECT count(filename) AS ledger_count,
          md5(string_agg(filename, chr(10) ORDER BY filename COLLATE "C"))
            AS ledger_md5
   FROM _selfhost.schema_migrations;
   ```

   Save the expected final count and digest using the union of that predecessor
   filename set and the approved filenames, with the same sorting and
   newline delimiter (no trailing newline). Keep these expectations fixed for
   a retry of the same batch.
4. In `teamclu-k8s`, prepare the DB PR under
   `teamclu-service/db-migrations/prod`. Put the approved lines in
   `migrations.sha256` and record `image` (the downloaded `image.json`),
   `artifact_url`, `plan_sha256`, `target_filename`,
   `predecessor_ledger: {count, md5}`, the authorized private `rds_ipv4`,
   `mode` and `attempt` in `release.json`. Render the release and include the
   generated `release.yaml` in the prod Kustomization.

   ```sh
   prod=teamclu-service/db-migrations/prod
   python3 -B teamclu-service/db-migrations/render-release.py \
     --release "$prod/release.json" --plan "$prod/migrations.sha256" \
     > "$prod/release.yaml"
   kubectl kustomize "$prod"
   ```

   Review the mounted SQL checksums, Job name, target, runtime identity,
   deadline, Secret references and allowed private IPs in the rendered output.
   Use a dedicated preflight Job with the same release inputs as apply. Prepare
   separate reviewed GitOps PRs for preflight and apply, in that order. Leave
   each PR unmerged until its execution window is open.

## Merge the database release and verify the ledger

1. Schedule the approved release window. Confirm the Job expects
   `teamclu_platform_admin`, its private connection targets the platform
   primary, and the predecessor ledger and prior Job state match the plan.
   Preflight verifies the login, selected role and ledger insert permission.
   The standing account uses its existing privileges for each approved
   release. Record the observed TLS status alongside the approved
   RDS connection settings.
2. Merge the preflight PR during the approved window. Argo CD automatically
   reconciles `db-migrations` from GitOps `main`. Open the
   [Observe Hangzhou Argo CD releases workflow](https://github.com/different-ai-studio/teamclu-k8s/actions/workflows/watch-production-argocd.yml)
   run for the **GitOps merge SHA**. Check the `db-migrations` job summary
   for the expected preflight Job and `Complete`, then reconfirm the
   predecessor with the DBA.
3. Merge the reviewed apply PR during the approved window, with the same
   inputs and a distinct Job name. The merge releases production SQL. Keep
   one database release in flight at a time and avoid auto-merge on migration
   PRs. In the workflow run for the apply merge, require `Complete` for the
   exact apply Job. Record the merge SHA, observed revision, Job name and UID,
   image artifact link, and the GitHub run link. The workflow can accept a later
   `main` revision when it renders the same desired resources. An Argo CD
   sync can succeed while the migration Job is still running. Retained
   historical resources can also leave the DB Application `OutOfSync`
   after the current Job completes.
4. When the Job reaches a terminal state, confirm the migration connection
   closed. Have the DBA independently verify each selected filename and the
   final ledger count and digest on the RDS primary, the expected schema, and
   a read-only PostgREST check when affected. Save that evidence alongside the
   GitHub Job result in the private GitOps receipt. Retain
   the completed Job until the receipt is recorded. Remove retired Jobs and
   their ConfigMaps or policies through the migration Application's scoped
   cleanup procedure after their desired manifests are retired. Before
   cleanup, check app ownership and resource names.

### Recheck a Job in GitHub

On the workflow page, select **Run workflow** on `main`. Set `app` to
`db-migrations`, `revision` to the full preflight or apply GitOps merge
SHA, and `action` to `observe`. This reads the Job state without running
the migration again. The summary reports the exact Job and its terminal
result. Job logs are available to platform operators for troubleshooting.

For `Failed`, a timeout, or an authorization or revision error, hold the
release. A timeout leaves the Job outcome unknown. Have the platform owner
check the current Job and have the DBA confirm its connection and ledger
state before any retry.

### Retry and rollback

A file's SQL and filename insert commit in one transaction. Earlier successful
files can remain committed if a later file fails. Read the ledger and compare
the applied prefix before approving another attempt. For a transient
failure, retain the exact digest, approved batch and predecessor values, and
merge a new reviewed attempt after the previous Job is terminal. The runner
skips recorded files and rejects drift outside the approved prefix. Stop if
correction requires changing migration contents or acknowledging unexpected
commits. Use a new reviewed forward-fix plan. Treat a database restore as a
separate DBA incident procedure.

## Release Cloud API

After the DB receipt is verified, select the Cloud API digest for the reviewed
source commit. The Personal ACR `prod-release-teamclu-prod-cloud-api-*` artifact
provides the build digest. Obtain a signed Enterprise ACR receipt before opening
the separate `teamclu-k8s` release PR.

1. On protected `main`, run
   [Publish Cloud API to Hangzhou ACR Enterprise](https://github.com/different-ai-studio/teamclu/actions/workflows/publish-cloud-api-enterprise.yml).
   Enter the exact build digest. For a digest already in Enterprise ACR,
   select `verify_only` to read back the image without writing to either registry.
   If automatic Enterprise publication is enabled, use its signed receipt from
   the successful build run instead.
2. Download `cloud-api-enterprise-receipt-<run-id>-<attempt>` from the successful
   Actions run. Its `receipt.json` records the immutable Enterprise VPC image ref,
   config digest, platform, OCI source commit, and verification run. Check the
   source commit against the release you reviewed. Keep `receipt.bundle.jsonl`
   with the JSON file so the signature can be verified after the Actions
   artifact expires. You can verify the receipt locally with:

   ```bash
   gh attestation verify receipt.json --bundle receipt.bundle.jsonl \
     --repo different-ai-studio/teamclu \
     --signer-workflow different-ai-studio/teamclu/.github/workflows/publish-cloud-api-enterprise.yml \
     --source-ref refs/heads/main --deny-self-hosted-runners
   ```

3. Use exactly the Enterprise VPC `image_ref` from the receipt in the GitOps PR.
   Save both files in `teamclu-service/cloud-api/prod/releases/verified/` as
   `<digest-hex>.json` and `<digest-hex>.jsonl`, respectively. Keep receipts for
   deployed and rollback versions. Link the Cloud API verification run and the
   database receipt in the PR. If there is no schema change, record the
   compatible deployed schema and skip the DB PR.

Hold the release if the signed receipt is missing, signature verification fails,
the digest differs, or the database Job, ledger, or PostgREST checks fail.

After review and merge, find the `cloud-api` job in the same GitHub workflow
for that GitOps merge SHA. With auto-sync enabled, wait for `Synced` and
`Healthy` at the reviewed revision or an equivalent descendant. To check
again, select **Run workflow** with `app=cloud-api`, the full GitOps merge
SHA, and `action=observe`.

Run manual API smoke checks when the release PR identifies specific behavior
that needs live verification. List those checks in the PR.

Use **manual Sync** only for an approved Cloud API release when auto-sync is
disabled and there is no operation in flight. If auto-sync is off for a
release freeze, honor the freeze until it is lifted. In GitHub select
**Run workflow** on `main`, set `app=cloud-api`, enter the full GitOps
merge SHA as `revision`, and set `action=sync`. The dispatch requires
`TEAMCLU_ENABLE_CLOUD_API_MANUAL_SYNC=true` and the scoped sync credential.
It verifies Argo CD has
compared the reviewed release and that `main` still renders it, then syncs
the configured Git target with prune off. If a manual dispatch times out,
use `observe` and confirm the current operation before dispatching again.
For `db-migrations` with auto-sync disabled, hold the release and coordinate
with the DBA and platform owner.

Use a reviewed GitOps PR to restore a known-good Enterprise VPC digest. Check
that the prior version works with the deployed schema and reuse its signed
receipt. If the receipt is missing, run the protected Enterprise workflow with
that digest and `verify_only` before opening the rollback PR. This reads the
image directly from Enterprise ACR, so a deleted Personal tag cannot block the
verification. Stop if the Enterprise image or signature cannot be verified.
