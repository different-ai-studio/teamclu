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
read-only access to Hangzhou Prod through Studio. Sign in with WeCom and use
the `prod_ops` role for Studio tools. Read the platform migration ledger through
`execute_sql` against `_selfhost.schema_migrations`. Follow the database
release steps below to apply migrations and verify the release with the DBA.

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

### Workload checklist for the release PR

Before opening the source promotion PR, list each affected Hangzhou workload
from the included dev PRs, source diff, and linked Terraform and GitOps
changes. Include configuration-only and permission-only changes. Record the
source SHA and expected artifact for an image change, or the running digest
you expect to retain for a configuration-only rollout.

Use one row per workload. The release plan records whether each workload ships
now or is intentionally deferred. When deferring a workload, record the
reason, owner and tracking item.

| Workload | This release | Image or configuration | Dependencies and rollout | Verification or follow-up |
| --- | --- | --- | --- | --- |
| Cloud API | Deploy | New digest from the merged source SHA | Apply any listed Platform migration and verify the ledger before merging the Cloud API GitOps PR | Record the GitOps merge, Ready Pod imageID, and API smoke result |
| Ops MCP | Deferred | New candidate image from the same source SHA | Feature flag, namespaced RBAC and Kubernetes API token/CA projection will ship in a separate GitOps PR | Record the follow-up issue and owner for testing with a real `prod_ops` session |
| AI Gateway | Deploy configuration only | Retain the current reviewed image digest | Link the GitOps configuration PR and apply in the recorded order | Check the live configuration, Ready Pod imageID, and affected gateway behavior |

After the `main` build, reconcile the **Publish production images** results
and `image.json` artifacts against the checklist. Update each image row with
its actual source SHA, build link and immutable ACR digest. Decide whether to
deploy or defer any workload published by the build that was missing from
the plan. Resolve any planned artifact that is missing or comes from an
unexpected SHA before promoting that workload. Keep configuration-only rows
in the plan even when the image workflow publishes nothing for them.

For each workload marked **Deploy**, record the applicable GitOps merge,
Argo CD revision and workload readiness. For an image rollout, also record
the running imageID. Record the smoke result for the affected behavior.
Mark the production release complete when each planned rollout has its
verification and each deferred workload has a tracked handoff.

## Release from GitHub

1. Merge the reviewed source PR in [TeamClu](https://github.com/different-ai-studio/teamclu)
   and download the successful production image artifacts. Reconcile them
   against the [workload checklist](#workload-checklist-for-the-release-pr).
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
4. Follow the workload checklist for the other planned rollouts and record
   their receipts alongside the Cloud API receipt.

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
commits of a push to `main`. Changes in `services/fc/` select the Cloud API
image, and changes in `services/ops-mcp/` select the Ops MCP image.
Top-level SQL changes in `services/supabase/migrations/` or changes in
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

After the DB receipt is verified, open a separate `teamclu-k8s` PR updating
the Cloud API digest and linking the database receipt. If there is no schema
change for the release, record the compatible deployed schema and skip the DB
PR. Job failure, unexpected ledger contents, or an affected PostgREST check
failure keeps the application release on hold.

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

Use a reviewed GitOps PR to restore the prior Cloud API digest if needed.
First check that the prior version works with the schema already committed.
