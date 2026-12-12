# Hangzhou dev releases

Use this guide when preparing a TeamClu PR targeting `dev` or checking its
automatic release. The dev release starts after source merge.

## Before opening the dev PR

Fill in **Deployment Dependencies** in the [PR template](../../.github/PULL_REQUEST_TEMPLATE.md).
Write `None` if the change has no deployment dependencies.

- Link each related `teamclu-infra` or `teamclu-k8s` PR or tracking issue.
  Describe the specific dependency, such as a RAM permission, RRSA binding,
  environment variable, feature flag or Secret reference. Record names and
  references only for Secrets.
- List the exact SQL filenames and target database for migrations. Identify
  any required DBA step outside the migration runner and how to verify it.
- Record dev and prod status separately. For each dependency, include the
  owner, rollout order and expected verification. Mark production work that
  still needs a PR or apply, even when the dependency is already live in dev.
- Before merging to `dev`, verify the dependencies needed by the automatic
  rollout are live. If enablement is intentionally deferred, document the
  setting that keeps the merged code compatible and who owns enablement.

## After merge

Check the TeamClu Actions release summary for the merged dev SHA. For releases
with pending Platform SQL, confirm preflight, apply and ledger verification
completed before the workload image update. Follow the linked GitOps PR and
rollout result. See the [migration runner release instructions](../../deploy/db-migrate-psql/README.md#hangzhou-dev-automatic-releases).

Update the PR or linked issue if the actual dependency or rollout order differs
from the plan. The [Hangzhou production runbook](hangzhou-production.md#plan-a-dev-promotion)
uses these records to plan the promotion to `main`.
