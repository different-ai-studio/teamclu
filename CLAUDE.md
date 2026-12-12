# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

For **UI / visual design** work, source-of-truth depends on the platform:

- **iOS** (`apps/ios/`): `apps/ios/DESIGN.md` — the Hai 灰 palette, wabi-sabi
  language, and SwiftUI implementation conventions (tokens, Hai sheets, iOS 26
  toolbar rules). Read this before touching anything in `apps/ios/`.
- **Web / desktop** (`packages/app/`): `AGENTS.md` at the repo root — the
  Editorial Calm direction (paper neutrals, coral accent, Chinese-first type).

## Git Workflow

This section is the shared development workflow for contributors and coding
agents. The dev CI-to-GitOps path has been exercised in Hangzhou. Before a
production promotion, confirm the applicable [release steps](#release-to-production)
and the actual triggers for each target.

### Branches and pull requests

| Branch in `teamclu` | Purpose |
| --- | --- |
| `dev` | Integrates day-to-day changes and supplies TeamClu dev on Hangzhou ACK. |
| `main` | Supplies release revisions for TeamClu prod on Hangzhou ACK and the private Belayo (Banana) production deployment. |
| Task branches | One branch per change, normally created from the latest `dev`. |

**Team convention:** Changes to `dev` and `main` go through PRs. Team members
and agents do not push directly or force-push either branch. Follow this
convention independently of GitHub branch protection. Link the relevant issue
or issues on every PR, including a release PR.

1. For normal work, branch from `dev`. Open the PR against `dev` and link the
   issue with `Fixes #123` when the PR completes it, or `Refs #123` when it
   only contributes. GitHub honours closing keywords only on PRs into `main`
   (the default branch), so `close-issues-on-dev-merge.yml` closes the
   `Fixes` / `Closes` / `Resolves` issues when the PR merges into `dev`.
   Follow the existing
   [code review process](CONTRIBUTING.md#code-review-process) and squash-merge
   the task PR.
2. Keep unfinished work on its task branch. If it needs early integration,
   use a feature flag that defaults to off in both production environments.
   Include any schema changes in the compatibility review even when the flag
   is off.
3. **Agents wait for explicit user authorization before pushing a task branch
   or opening a PR.** Instructions such as “open the PR” or “提 PR” authorize
   that step. Otherwise, commit locally and report back. If a change truly
   needs no issue, ask before applying the `no-issue` label.

### Promote a release

1. The rotating release owner selects the `dev` revision that passed smoke
   tests in TeamClu dev. Record its full SHA, included issues, smoke results,
   and any required database migrations. Release the ready batch while other
   work continues on task branches.
2. Open a `dev` → `main` PR and follow the same code review process. Pause
   merges into `dev` during final review. If either branch moves, revalidate
   the candidate before merging.
3. Use a **merge commit** for `dev` → `main` to preserve shared history.
   Record the resulting `main` SHA and use it for both production release
   requests. The two environments can deploy at different times.
4. Production hotfixes branch from `main` and go through an expedited
   `main` PR with review and relevant CI. After any `main`-only change,
   including a desktop release bump, sync `main` → `dev` through a PR using a
   merge commit so future releases include it.

If `SDLC.md` exists at the repo root of this checkout, read it before starting
any change.
It is a local, git-ignored SDLC override that can layer additional personal
workflow (e.g. worktree + preview-integration conventions) on top of the rules
above. It is intentionally not checked in, so it only affects the workspace that
has it.

## Project Overview

TeamClu is an AI Agent Desktop Platform built with Tauri 2.0 + React 19. Three-column layout chat/collaboration tool with local AI agents, team sync (Git / OSS, owned by the amuxd daemon), and multi-channel gateways.

## Commands

```bash
# Install
pnpm install

# Dev
pnpm dev                    # Frontend only (Vite)
pnpm tauri:dev              # Full Tauri desktop app
pnpm tauri:dev -- --skip-setup --skip-daemon-onboarding  # Dev: skip first-run wizards
pnpm rust:check             # Fast Rust compile check with shared .cargo-target
pnpm rust:build             # Rust build with shared .cargo-target
# Always go through these wrappers (scripts/rust-cli.js) rather than bare cargo.
# `binaries/` is gitignored, but tauri.conf.json lists the teamclu-introspect and
# amuxd sidecars under bundle.externalBin (plus the scripts/kb-maintainer
# resource), and tauri-build fails on a fresh checkout where those files do not
# exist yet. The wrappers build/stage the sidecars for real builds and blank
# externalBin/resources for analysis-only runs (check, clippy).
pnpm daemon:run             # Run amuxd from apps/daemon
pnpm ios:run                # Build, install, and launch iOS app on booted Simulator

# Build
pnpm tauri:build            # Production build
pnpm tauri:build:debug      # Debug build
pnpm tauri:build:mac:all    # macOS dual-arch (ARM64 + Intel)
pnpm daemon:build           # Build daemon
pnpm ios:build              # Build iOS simulator app

# Lint & Typecheck
pnpm lint                   # ESLint (frontend)
pnpm typecheck              # TypeScript strict
cargo fmt --check --manifest-path apps/desktop/Cargo.toml
pnpm rust:clippy            # clippy -D warnings; use this over bare `cargo clippy`,
                            # which fails on a fresh checkout (see rust:check below)

# Test
pnpm test:unit              # Vitest unit tests
pnpm test:e2e               # E2E (requires built app + tauri-mcp)
pnpm test:smoke             # Smoke subset
pnpm daemon:test            # Daemon tests
pnpm ios:test:core          # AMUXCore SwiftPM tests
pnpm ios:test               # iOS UI tests

# Deploy: see the Deployment section for environment and release routing.
```

## Architecture

**Monorepo layout:**
- `packages/app/` — React 19 frontend (TypeScript, Tailwind 4, Zustand, Vite)
- `apps/desktop/` — Rust/Tauri backend (Tauri IPC commands, amuxd supervisor)
- `apps/daemon/` — amuxd daemon (pi runtime, MQTT/Supabase bridge)
- `apps/ios/` — iOS app, Xcode project, and Swift packages
- `services/supabase/` — Supabase migrations, seed, and database tests
- `services/fc/` — Cloud API service (Node.js 20). Deploys as a container to
  Hangzhou ACK and Belayo Dokploy.
- `crates/` — shared Rust crates (`teamclu-proto`, `teamclu-types`, `teamclu-transport`,
  `teamclu-gateway`, `teamclu-apps`, `teamclu-binpath`, `teamclu-runtime-env`,
  `teamclu-skillpack`)
- `tests/` — E2E tests (tauri-mcp): `e2e`, `functional`, `regression`, `performance`,
  `stress`, `v2-e2e` (`pnpm test:smoke` runs the v2 PR subset, not a folder)

**Frontend key paths:**
- `packages/app/src/stores/` — Zustand stores (50+ files, global state)
- `packages/app/src/components/` — React components (editors, chat, diff)
- `packages/app/src/lib/` — Utilities (backend client, skills, sync, MQTT)
- `packages/app/src/hooks/` — React hooks

**Rust backend key paths:**
- `apps/desktop/src/commands/` — Tauri IPC commands (oss_sync/, team_share/, gateway/, cron/ proxy, etc.)
- `apps/desktop/binaries/` — sidecar binaries (teamclu-introspect, etc.)

**Desktop-owned surfaces** (they live in the Tauri process and are documented
nowhere else; this describes what exists, it decides nothing):
- **Local cache** — `apps/desktop/src/local_cache/`: a libsql (SQLite) file at
  `<brand home>/local-cache.db` mirroring Cloud API rows (actors, sessions,
  participants, messages, ideas, claims, submissions, outbox, watermarks) for
  offline reads. Commands are `local_cache_*`, all gated on the current team.
- **Introspect API** — `commands/introspect_api.rs`: a loopback HTTP server on
  `127.0.0.1:13144` that the `teamclu-introspect` MCP sidecar calls for WeCom
  sends, env vars, and session archive / participants / export. Requests carry a per-launch bearer token;
  the module header documents the token file and the rejection rules. Calls
  that change state must also come from an agent host amuxd spawned (checked
  against `/internal/runtime-context/verify`; see `introspect_api/caller.rs`).
  Agents cannot change workspace MCP config at all (the tool and its
  approval dialog were removed). Apps are not here: agents manage them with
  `amuxd app` (daemon `/v1/app-ops`), where the platform's grants alone
  decide — no dialog. Cron jobs, skills, roles, channels and team sync are not
  sidecar tools either: `amuxd cron`, `amuxd skill`, `amuxd role`,
  `amuxd channel`, `amuxd team sync`; nor are sessions, members, workspaces
  and the knowledge vault: `amuxd session`, `amuxd member`,
  `amuxd workspace`, `amuxd knowledge`. Verbs and output are one contract
  across these trees (`docs/specs/2026-11-28-amuxd-cli-conventions.md`).

**Daemon-owned workspaces** (ADR-0017): the daemon alone decides which folders
are workspaces — it registers them (`POST /v1/workspaces`, creating the folder),
picks and creates the agent's default (`POST /v1/workspaces/ensure-default`,
`~/<product name>`), seeds AGENTS.md/CLAUDE.md and `.gitignore`, and imports
legacy per-workspace cron files. Nothing the user configures is per workspace
any more: the system prompt is daemon-global (`GET/PUT /v1/system-prompt`,
`<amuxd home>/system-prompt.md`), providers are device-level (`/v1/providers`),
shortcuts are Cloud API data with a per-member localStorage cache, and settings
panels that still need a workspace id use the daemon's default
(`effectiveWorkspacePath`), never the window's folder. The desktop keeps no
workspace of its own: no window↔workspace registry, no saved path, no default
view, no reads or writes of `<ws>/.teamclu/teamclu.json`.
`useWorkspaceStore.workspacePath` is only "the folder this machine's agent is
seated in for the open session" — null with no session, in a members-only or
remote-only session, or for a seat with no folder (`App.tsx` clears it) — and
the Rust file commands (`read_workspace_*`, preview, Quick Look, voice
transcripts) refuse a root the daemon does not list
(`commands/daemon_workspaces.rs`). A local agent's new workspace goes through
the daemon (`createDaemonWorkspace` routes it there); only a remote agent's row
is written straight to the Cloud API.

**Daemon-owned cron** (ADR-0010): scheduler, storage, execution and delivery
live in `apps/daemon/src/cron/`, served at `/v1/cron/*` (`http/cron.rs`). Jobs
are stored team-scoped at `~/.amuxd/teams/<id>/cron/` (`jobs.json` +
`runs/<job>.jsonl`); a workspace job carries `workspacePath`, a global job does
not. Unattended runs default to full access in the daemon. The desktop's
`commands/cron/` is a thin proxy for the settings page plus a one-shot import of
the job files it used to store (renamed `*.migrated` afterwards). Agents
manage jobs with the `amuxd cron` CLI (`apps/daemon/src/cli/cron.rs`), and the
`teamclu-introspect` sidecar's `get_my_capabilities` reads `/v1/cron/*`
directly, so neither needs a desktop running. Jobs made while the daemon is unclaimed are adopted into the team's
store on first load. A headless daemon runs its jobs; a job's model pin is
checked against the workspace catalog.

**Editor system:** Markdown and Code both on CodeMirror 6 (Shiki for highlighting); HTML is CodeMirror plus a sandboxed iframe preview

**Agent runtime:** the amuxd daemon drives **pi** exclusively (ADR-0014) over
stdio JSONL host processes — one pi child per (isolation domain, env revision,
worktree), multiple sessions per host. Legacy opencode / cursor / claude backends
have been removed. See `docs/architecture/pi-agent-backend.md`.

## Backend Access Boundary — Cloud API is the only client backend

**`cloud_api` is the only backend kind for clients. The `supabase` and `pocketbase` backend kinds have been removed from `packages/app/`. Direct `@supabase/supabase-js` usage in client code is forbidden and enforced by a guardrail test (`packages/app/src/lib/backend/__tests__/no-supabase-import.test.ts`).**

The API contract is defined in `docs/openapi/teamclu-api.v1.yaml`. All business data operations must go through the TeamClu Cloud API (`/v1`) rather than direct Supabase client calls.

The Cloud API is a Hono app (`services/fc/src/app.ts`); its `/v1` routes are registered from `services/fc/src/lib/routes/*.ts` (`routes/index.ts` lists them). `services/fc/src/lib/business-api.ts` is only a test bridge that feeds synthetic events into that same app. Clients (Tauri, Expo, iOS, daemon) should use their respective Cloud API providers:

- **Web/Desktop** (`packages/app/`): `getBackend()` (a `TeamCluBackend`) in `packages/app/src/lib/backend/provider.ts`, implemented under `packages/app/src/lib/backend/cloud-api/`
- **Expo** (`apps/expo/`): `createCloudSessionsApi` in `apps/expo/src/features/sessions/cloud-api.ts`
- **iOS** (`apps/ios/`): `CloudAPIClient` / `CloudAPIRepositories` in `apps/ios/Packages/AMUXCore/Sources/AMUXCore/CloudAPI/`
- **daemon** (`apps/daemon/`): `cloud_api` backend module in `apps/daemon/src/backend/cloud_api/`

Direct Supabase client usage (e.g. `supabase.from('sessions').select()`) is **reserved for internal FC repository implementation only** (`services/fc/src/lib/supabase-repo.ts` and `services/fc/src/lib/supabase-repo/`). The FC facade forwards caller bearer tokens to Supabase, preserving RLS and auth semantics.

**When adding new business endpoints:**

1. Define the endpoint in `docs/openapi/teamclu-api.v1.yaml` first.
2. Add the behaviour to the repository contract in `services/fc/src/lib/repository-contract.ts`.
3. Add the route handler in the matching `services/fc/src/lib/routes/<area>.ts` (register a new file in `routes/index.ts`).
4. Implement the Supabase passthrough in `services/fc/src/lib/supabase-repo.ts` (or its `supabase-repo/` modules).
5. Add tests in `services/fc/test/` (route, repository, contract).
6. Wire the endpoint into client Cloud API providers.

Do not bypass the Cloud API and call Supabase directly from client code. The facade exists so future backend replacements (MySQL, other storage) happen inside FC without client rewrites.

## Streaming Architecture (Critical)

Single source of truth principle — **never mix content sources**:
- **Streaming phase**: display from the v2 stream entry (`useV2StreamingStore`,
  built from the delta buffer); the v1 `useStreamingStore` is gone
- **Completed phase**: display from `message.content` (built from `message.parts[]`)
- **Never** write to `msg.content` during streaming
- **Never** use "longest content" strategy on completion

**The one exception, and where it lives.** Completed content is reconciled in
exactly one place: `deriveAgentReplyContent` in
`packages/app/src/lib/agent/agent-reply-transcript.ts`, and the finalize path in
`stores/v2-stream-parts.ts` goes through its `reconcileEquivalentAgentReplyText`.
When the streamed text and the daemon's final content are the *same text after
whitespace normalization*, that helper keeps the longer one, because MQTT QoS0
can drop post-tool deltas and the daemon final carries the tail. Texts that
differ are never merged by length. `pickCanonicalAgentReplyText` may be imported
only by that module; `lib/__tests__/agent-reply-single-reconciliation.test.ts`
fails the build on a second importer.

## Team Collaboration

Team sync is owned by the amuxd daemon (OSS engine). The legacy iroh-based P2P
mode has been removed, and so has git share — team sync never invokes `git`.
(`git` is still spawned elsewhere, none of it for team share: the per-app Gitea
checkout and clone in `apps/daemon/src/sync/app_git.rs` / `app_clone.rs`, the
desktop's git-credential helper setup in `apps/desktop/src/commands/git_credential.rs`,
and the knowledge-base maintainer's wiki rollback in
`apps/desktop/src/commands/kb_maintainer.rs`.)

**There is no share-mode switch any more.** It was a one-shot cloud flag with no
producer left in the product — nothing shipped a call that set it — so every team
created since read as "off", and everything branching on it silently did nothing
(the sync button, the status poll, the daemon's sync, and a link sweep that
*removed* the team links it exists to create). The only remaining precondition
is the auto-sync toggle checked where the sync runs (`sync::dispatch::run_once`):
off and not forced → `skipped`; otherwise → sync. The **team secret is fetched,
not required**: knowledge content is uploaded as **plaintext** (see ADR-0008),
and the secret is only derived to decrypt blobs written before that switch and
to seal the local `state/secrets.enc`. A team without a secret syncs fine.

The `teams.share_mode` column and its Postgres enum are still there (in-use enum
values cannot be dropped, and dropping the column is a one-way door on
production data), but no code reads or writes them. Do not reintroduce a branch
on them.

Shared: the sync content root is `~/.amuxd/teams/<id>/shared/team-sync/`, and
`global_team_store::SHARED_PREFIXES` is the whole of it — `knowledge/` and
`documents/`, surfaced in a workspace as the `team-knowledge` and
`team-documents` symlinks. `skills` moved to the skills registry; `.mcp` and
`_secrets` moved to the Cloud API. The `teamclu-team` workspace link still
exists but is daemon-owned and sits *outside* the synced tree.

## Versioning & Release

**Version numbers** — Desktop version must match across **five** places: `package.json`,
`apps/desktop/Cargo.toml`, `apps/desktop/tauri.conf.json`, `apps/daemon/Cargo.toml`
(bundled `amuxd` sidecar), and **`Cargo.lock`** (the `teamclu` and `amuxd` entries).

`Cargo.lock` is not optional: CI builds the daemon with `--locked`
(`cargo test/check/build -p amuxd --locked`), which fails outright when the lockfile
disagrees with the manifests. Verify with `cargo metadata --locked` before tagging.

`pnpm release:bump <version>` rewrites all five; `pnpm release:check` verifies all
five.

**Release process (official GitHub release):**
1. On a branch, `pnpm release:bump <version>` (all 5 places above)
2. Open a PR and merge it — the bump goes through review like any other change
   (`pnpm release:desktop` scripts the bump → PR → merge → tag sequence)
3. `git tag v<desktop-version> && git push origin v<desktop-version>` on the merged commit
4. Tag push triggers `release.yml` (macOS + Windows desktop)

**Beta releases** do not follow these steps. `nightly-release-oss.yml` is
dispatched by hand (it has no schedule); the workflow itself computes the next
`-beta.N`, runs the bump script, and lands `chore(release): nightly beta v…` on
`main` through a pull request it opens and squash-merges itself (`main` is
protected by the repository ruleset "main": changes only through a pull
request, no bypass). Then it dispatches `release-oss.yml` for each OSS brand.
See `docs/release/desktop.md`.

## iOS TestFlight Release

**Version file:** `apps/ios/project.yml` — `MARKETING_VERSION` (e.g. `1.2`) +
`CURRENT_PROJECT_VERSION`.

`CURRENT_PROJECT_VERSION` does NOT decide what TestFlight receives. fastlane asks
App Store Connect for the latest build number and increments that at build time, so
the uploaded build comes from ASC. This field governs local builds only. The two
drift far apart — on the 1.2 release the file said 25 while ASC was already at 52,
so the upload went out as 53. Setting it by hand cannot fix a rejected upload.

**Release process:**
1. Bump `MARKETING_VERSION` if the user-facing version changes; `CURRENT_PROJECT_VERSION`
   is cosmetic (see above) but keep it moving so the checked-in value stays honest
2. Open a PR with the change and merge it
3. `git tag ios-v<version>-<build> && git push origin ios-v<version>-<build>`
   - Example: `git tag ios-v1.2-25 && git push origin ios-v1.2-25`
4. Tag push triggers `.github/workflows/testflight.yml` (runs `fastlane beta` on CI)

**Tag format must be `ios-v*`** — other formats (e.g. `ios-1.1.5-4`) do not trigger the workflow.

`testflight.yml` also runs on pushes to `dev` (not `main`) touching `apps/ios/**`,
so every iOS merge into `dev` reaches TestFlight after a 5-minute debounce. Tagging a
commit the push already covers fires it twice for the same commit. A `guard` job
handles that: after the debounce it checks whether HEAD carries an `ios-v*` tag and
stands down if so, leaving the tag's run to publish. A dev push with no tag behind
it still releases as before. The Expo Android beta APK (`release-android.yml`)
follows the same branch: pushes to `dev` touching `apps/expo/**`.

## Deployment

- **TeamClu dev** is the shared development environment on Hangzhou ACK. It
  shares ACK and Argo CD with TeamClu prod and uses dedicated namespaces,
  databases, object storage, and logs.
- **TeamClu prod** is the first-party production environment on Hangzhou ACK.
  GitHub Actions publishes images to Hangzhou ACR. Release operators promote
  a pinned digest through a reviewed production PR in `teamclu-k8s`.
  [Hangzhou production release runbook](docs/release/hangzhou-production.md)
- **Belayo (Banana)** is a separate private production deployment on Dokploy.
  It has its own database, configuration, release window, and smoke tests.
  [Belayo deployment contract](deploy/belayo/README.md)
- **`deploy/self-host/`** is the Docker Compose stack for local development and
  third-party self-hosting. No team environment runs on it any more: the old
  self-host test ECS was released in 2026-12, along with its deploy, daemon
  rollout and canary workflows. Use TeamClu dev for integration testing.
  `prod-images.yml` still builds `deploy/self-host/amuxd/Dockerfile` and CI
  still runs `deploy/self-host/init/apply-migrations.sh`; move those before
  removing the stack.

When adding a Cloud API environment variable, update the affected deployment
configuration and the Belayo key manifest where applicable. Keep the existing
`services/fc/test/deploy-env-parity.test.ts` contract in mind while the
Compose stack remains in the repo.

### Deploy TeamClu dev

1. **TeamClu CI publishes images.** A merge to `teamclu/dev` triggers branch
   CI and image publication to Hangzhou ACR for affected services. Use
   `image.json` from the exact push run's `dev-release-*` artifact. Check CI
   success, the full source SHA, and the published ACR manifest digest.
2. **The release agent prepares the dev rollout.** Read the actual running
   Pod's `imageID` and trace it to its source commit. Compare that source
   against the candidate, including the service and its migration
   dependencies. For a release without SQL, verify that the candidate works
   with the deployed schema and check the dev ledger and schema when the
   diff includes migration dependencies. For a release requiring SQL, use
   the approved dev migration path and record its ledger result before
   rolling out dependent services.
3. **Pin the image in GitOps.** Open a `teamclu-k8s` PR with the ACR digest in
   the target dev overlay. Compare rendered manifests with the current
   GitOps base and confirm the change is limited to the intended dev
   workload. Follow the repository's review and merge requirements. Argo CD
   follows `teamclu-k8s/main` and syncs the dev overlay. CI ends at image
   publication.
4. **Verify the rollout.** Record the merged GitOps SHA and confirm the dev
   Argo Application is Synced and Healthy at that revision. In the
   `teamclu-dev` namespace, verify the new Pod is Ready and its actual
   `imageID` matches the ACR digest. Run the service's dev smoke tests and
   record the commands or probes and results. Serialize dev rollouts and
   confirm the intended revision before retrying an older run.

#### Ops MCP dev smoke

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

#### Verified dev release · 2026-12-06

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
The exercise covered the dev release path.

### Release to production

Use the approved full `main` SHA for both targets and record each target's
image digest, deployed version, migration evidence, and smoke result. Release
to TeamClu prod first by default, then release to Belayo in its deployment
window. Each target has its own approval and rollback decision.

- **TeamClu prod.** Follow the existing GitOps runbook. For a database
  release, complete preflight, apply, and ledger verification before
  merging the application rollout PR. Verify Argo CD health and run smoke
  tests after rollout, including releases with no schema changes.
- **Belayo.** Follow the existing [Belayo deployment contract](deploy/belayo/README.md)
  for Dokploy releases. Confirm the exact source revision and existing
  triggers before promotion. Verify Belayo's database changes independently
  before deploying a dependent image. Run its smoke tests and record the result.

For an application rollback, use the previous verified image compatible with
the current schema. Handle database recovery through the target's database
runbook. Desktop builds follow the [desktop release process](docs/release/desktop.md)
and wait for any required backend changes in the target environment.

### Workflow cutover

The workflow above describes the agreed branch and environment model.
The Actions and deployment configuration need a separate rollout.

1. Before the first `dev` → `main` release, verify Belayo's current
   triggers in GitHub and account for them in the release plan. Relevant
   pushes to `main` can deploy to Belayo, and AI Gateway still has a
   scheduled deployment.
2. Use `dev` for feature PRs. Its CI, ACR publication, and GitOps handoff
   are covered by the [verified dev release](#verified-dev-release--2026-12-06).
3. Validate production promotion separately with a small compatible release
   requiring no SQL. The legacy ECS deploy, daemon rollout and canary jobs
   are gone (the canary now probes TeamClu prod). Check for active consumers
   before removing Compose files or shared build inputs.

Cloud API endpoints: see `docs/openapi/teamclu-api.v1.yaml` (the contract) —
`/v1/teams`, `/v1/sessions`, `/v1/messages`, `/v1/invites`, plus `/ai/*`.

Team share onboarding endpoints (see `docs/openapi/teamclu-api.v1.yaml`):

- `GET  /v1/teams/:id/workspace-config` — merged shape `{ syncMode, llm }`. A team with no stored `llm_base_url` is served the deployment's own gateway (`<request origin>/ai/v1/teams/:id` + the three tiers) whenever FC has `AI_GATEWAY_INTERNAL_URL`/`AI_GATEWAY_SERVICE_TOKEN`; a stored baseUrl always wins, and `enabled=false` **with** a baseUrl is how a team opts out (`services/fc/src/lib/team-llm-defaults.ts`).
- `PUT  /v1/teams/:id/llm-config` — sets the team's AI gateway (`{ enabled, baseUrl, models }`). FC no longer provisions LiteLLM; the gateway is configured, not minted.

<!-- seahelm:suggest:start -->
## Quick options for the user (seahelm)

When you finish a turn and can anticipate the user's likely next steps, end your
reply with one final plain-text line formatted exactly as:

    ::seahelm-suggest:: first option | second option

Give 2-5 short imperative phrases separated by ` | `. seahelm turns that line into
clickable buttons for the user. Make it the LAST line of your message; do NOT run
a tool or shell command to produce it.
<!-- seahelm:suggest:end -->

<!-- seahelm:worktree:start -->
## Moving into another worktree (seahelm)

seahelm draws one card per git worktree, and your pane is filed under the one it
started in. If you move into a different worktree and start working there, say so:

    seahelm pane move "$SEAHELM_PANE_ID" <absolute-worktree-path>

Your pane — and everything running in it — moves to that worktree's card, instead
of a stray empty pane appearing there while you keep reporting under the old one.

Only when you actually work in it. Creating a worktree you do not move into needs
nothing. seahelm often notices on its own; saying it means it is never missed.
<!-- seahelm:worktree:end -->
