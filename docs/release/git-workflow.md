# TeamClu Git workflow

This is the shared source for contributors and coding agents. Use the
[dev release guide](hangzhou-dev.md) to prepare deployment dependencies and
verify the dev rollout. Use the [production release runbook](hangzhou-production.md)
to plan and execute a Hangzhou production promotion.

## Branches and merge methods

| Change | Start from | PR target | Merge method |
| --- | --- | --- | --- |
| Day-to-day work | Latest upstream `dev` | `dev` | Squash merge |
| Production promotion | Reviewed, tested `dev` SHA | `main` | Merge commit |
| [Production hotfix](hangzhou-production.md#hotfix) or standalone release bump | Latest `main` | `main` | Use the reviewed PR's merge method |
| Sync a production-only change back | `main` | `dev` | Merge commit |

Use a task branch for each change. Pushes and force-pushes directly to `dev`
or `main` are prohibited by team convention. Keep unfinished work on its
branch. If it needs early integration, use a feature flag that defaults to
off in each production environment and account for schema compatibility.

For a fork, branch from the upstream TeamClu `dev`, then push the task
branch to your fork.

```sh
git remote add upstream https://github.com/different-ai-studio/teamclu.git
git fetch upstream dev
git switch -c feat/your-feature-name upstream/dev
git push -u origin feat/your-feature-name
```

If `upstream` already exists, use the existing remote. For a TeamClu checkout
where `origin` is upstream, fetch and branch from `origin/dev`.

## PRs, checks, and approval

- Link the relevant issue on task and release PRs. Use `Fixes #123` to close
  it or `Refs #123` to link it without closing. TeamClu's
  [dev issue-closing workflow](../../.github/workflows/close-issues-on-dev-merge.yml)
  runs after a push to `dev` and verifies the PR's merge commit before closing
  issues. Use closing keywords in the PR title or body before merging. The
  workflow skips references in code examples and PR text edited after merge.
- Fill in **Deployment Dependencies** for PRs into `dev`. Report required
  checks and how you tested the change. Follow the [contribution checklist](../../CONTRIBUTING.md#pull-request-checklist).
- Keep `main` PRs up to date and pass their required checks. Follow GitHub's
  effective rules for the destination branch. The current `main` ruleset has
  no minimum approval count.
- Coding agents wait for explicit user authorization before pushing a task
  branch or opening a PR. Without it, commit locally and report back. Ask
  before using the `no-issue` label.

## Promote and sync branches

The release owner selects the `dev` revision that passed dev smoke tests and
records the selected SHA and evidence in the
[production release plan](hangzhou-production.md#plan-a-dev-promotion).
Use that exact revision for the source promotion PR. If using the moving
`dev` branch as the PR head, pause dev merges during final review or use
a release branch pinned to the reviewed SHA. Revalidate when the candidate
or its `main` base changes.

Use a merge commit to retain dev history. Record the resulting `main` SHA
and use it for the approved release targets. After a `main`-only change,
including a Desktop version bump, synchronize `main` back to `dev` through
a PR with a merge commit. Resolve conflicts in the sync PR and retain what
each branch already shipped.
