//! `POST /v1/apps/seed` — put an app's files into its checkout.
//!
//! Seeding is the blocking write-template flow in
//! [`crate::sync::app_seed::seed_app_repo`]. It needs no network: the templates
//! are compiled into this binary ([`crate::sync::app_templates`]). The daemon
//! owns it because it is the one with the filesystem; the desktop kicks it over
//! loopback right after the cloud API creates the app row.
//!
//! ### Body shape — optional `workdir`
//!
//! `workdir` is an *optional* explicit absolute path to seed into. When the
//! caller (the desktop) omits it — which it does, because the desktop does not
//! know a local path for the app — the daemon resolves a per-app workdir under
//! the app's own team: `<amuxd home>/teams/<teamId>/apps/<appId>`. When
//! `workdir` *is* present and non-empty, it is used verbatim.
//!
//! `teamId` is therefore load-bearing, not bookkeeping: it used to be ignored
//! in favour of whichever team this daemon happened to be claimed by, so an app
//! created after a team switch landed in another team's directory. `appId` is
//! load-bearing too when `workdir` is omitted (it names the subdir).
//!
//! The daemon's workspace registry only maps ids → paths through the actor
//! channel (see `register_workspace`), and an app's checkout does not yet exist
//! in any registry. `workspaceId` is accepted for caller bookkeeping only.
//! The target may already exist — seeding writes over it.
//!
//! ### Seeding vs cloning vs Gitea push
//!
//! Three paths, depending on the body:
//!
//! - **`gitRemoteUrl` + `deployKeyPem`** — write the starter template, init git,
//!   commit, and push to Gitea (`status: "seeded"`, `gitCommitSha` returned).
//! - **`gitRemoteUrl` only** — clone an existing repo; no template
//!   ([`crate::sync::app_clone`], `status: "ready"`).
//! - **Neither** — template only, backwards compatible (`status: "ready"`).

use std::path::PathBuf;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};

use super::auth::{require_scope, Principal};
use super::errors::{ErrorCode, HttpError};
use super::state::HttpState;

/// The daemon's data root for per-app checkouts: `teams/<active>/apps`.
///
/// It used to say it mirrored `DaemonConfig::config_dir()` while actually
/// re-deriving `$HOME/.amuxd` by hand — so it honoured neither `$AMUXD_HOME`
/// nor the brand, and a white-label daemon cloned apps into the official
/// build's home. Call the real thing.
///
/// It then lived under `state/`, which is daemon bookkeeping; an app checkout
/// is the user's own project. Existing checkouts are moved by
/// [`migrate_legacy_apps_root`], which the daemon calls once at startup.
///
/// This function only computes a path. It briefly did the migration too, and a
/// plain `cargo test` — which runs against the real `$HOME` — then renamed a
/// developer's actual app directory as a side effect of asking where apps live.
pub fn apps_data_root() -> PathBuf {
    crate::config::layout::active_apps_dir()
}

/// Move `state/apps` to its new home beside it, once. Called at startup.
///
/// A rename, so every checkout keeps its identity, its git history and its
/// `node_modules`. Skipped when the destination already exists: merging two
/// app roots is not a decision this function can make, and the legacy one is
/// left untouched for recovery rather than deleted.
///
/// Deliberately NOT called from `apps_data_root()`: a path accessor that moves
/// directories rewrote a developer's home during an ordinary `cargo test`.
pub fn migrate_legacy_apps_root() {
    let legacy = crate::config::layout::active_state_dir().join("apps");
    migrate_legacy_apps_root_from(&legacy, &apps_data_root());
}

/// [`migrate_legacy_apps_root`] with both paths given, so the rule is testable
/// without pointing the whole daemon at a temp home.
fn migrate_legacy_apps_root_from(legacy: &std::path::Path, dest: &std::path::Path) {
    if dest.exists() {
        return;
    }
    if !legacy.is_dir() {
        return;
    }
    if let Some(parent) = dest.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            tracing::warn!(error = %e, "apps: could not create team dir for migration");
            return;
        }
    }
    match std::fs::rename(legacy, dest) {
        Ok(()) => {
            tracing::info!(from = %legacy.display(), to = %dest.display(), "apps: moved app root out of state/")
        }
        Err(e) => {
            tracing::warn!(error = %e, from = %legacy.display(), "apps: could not move app root; leaving it in place")
        }
    }
}

/// Point every existing app checkout at the `amuxd git-ssh` shim. Called once
/// at startup.
///
/// Seed, clone and deploy each stamp `core.sshCommand` themselves, but a
/// checkout made before the shim existed — or one whose amuxd moved in an
/// upgrade — would otherwise keep failing the agent's `git push` until its next
/// deploy. Startup is the one moment that reaches all of them.
///
/// Best-effort and silent about repos it cannot touch: a directory that is not
/// a git checkout, or belongs to another tool, is simply skipped.
pub fn refresh_app_ssh_commands() {
    let root = crate::config::layout::teams_dir();
    let Ok(teams) = std::fs::read_dir(&root) else {
        return;
    };
    let mut refreshed = 0usize;
    for team in teams.flatten() {
        let apps = team.path().join("apps");
        let Ok(entries) = std::fs::read_dir(&apps) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            // The directory name is the app id — the same rule `resolve_workdir`
            // uses when it creates them.
            let Some(app_id) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if !dir.join(".git").exists() {
                continue;
            }
            match crate::sync::app_git::set_repo_ssh_command(&dir, &app_id) {
                Ok(()) => refreshed += 1,
                Err(e) => {
                    tracing::debug!(app_id, error = %e, "apps: could not stamp core.sshCommand")
                }
            }
            // The http(s) helper bakes in the same amuxd path. Only a checkout
            // that already has one is rewritten.
            if let Err(e) = crate::sync::app_git::refresh_repo_credential_helper(&dir, &app_id) {
                tracing::debug!(app_id, error = %e, "apps: could not refresh credential.helper");
            }
        }
    }
    if refreshed > 0 {
        tracing::info!(refreshed, "apps: pointed app checkouts at the git-ssh shim");
    }
}

/// `teams/<teamId>/apps` — the app root for one specific team.
///
/// Falls back to the active team's root when the caller names no team, which
/// is what every pre-`teamId` client does.
fn apps_root_for_team(team_id: &str) -> PathBuf {
    let team_id = team_id.trim();
    if team_id.is_empty() {
        apps_data_root()
    } else {
        crate::config::layout::team_apps_dir(team_id)
    }
}

/// Resolve the checkout directory for an app.
///
/// If `workdir` is present and non-empty, use it verbatim (legacy explicit
/// path). Otherwise consult the per-machine override in
/// `teams/<teamId>/state/app-workdir-overrides.json`, then
/// `teams/<teamId>/apps/<appId>`, with one back-compat step: an app that
/// already has a checkout under the *active* team's root keeps it.
/// Before this, the root came from the active team alone, so an app created
/// while the daemon was claimed by another team is sitting there — and moving
/// it silently is how a user's work goes missing. Both answers are stable, so
/// the agent, the file browser and `deploy` all keep naming the same directory.
///
/// `app_id` must be non-empty in the default-workdir case (it names the subdir).
fn resolve_workdir(workdir: &str, app_id: &str, team_id: &str) -> Result<PathBuf, HttpError> {
    let workdir = workdir.trim();
    if !workdir.is_empty() {
        return Ok(PathBuf::from(workdir));
    }
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return Err(HttpError::validation(
            "appId must not be empty when workdir is omitted",
        ));
    }
    if let Some(override_path) = crate::sync::app_workdir::read_override(team_id, app_id) {
        return Ok(override_path);
    }
    Ok(resolve_workdir_in(
        &apps_root_for_team(team_id),
        &apps_data_root(),
        app_id,
    ))
}

/// Derived checkout path without consulting overrides — for move/update logic.
fn derived_workdir(app_id: &str, team_id: &str) -> Result<PathBuf, HttpError> {
    let app_id = app_id.trim();
    if app_id.is_empty() {
        return Err(HttpError::validation(
            "appId must not be empty when workdir is omitted",
        ));
    }
    Ok(resolve_workdir_in(
        &apps_root_for_team(team_id),
        &apps_data_root(),
        app_id,
    ))
}

/// [`resolve_workdir`]'s rule with both roots given, so it is testable without
/// pointing the whole daemon at a temp home.
fn resolve_workdir_in(
    team_root: &std::path::Path,
    active_root: &std::path::Path,
    app_id: &str,
) -> PathBuf {
    let by_team = team_root.join(app_id);
    if by_team.exists() || team_root == active_root {
        return by_team;
    }
    let legacy = active_root.join(app_id);
    if legacy.exists() {
        return legacy;
    }
    by_team
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedAppBody {
    /// Cloud app id — names the per-app workdir when `workdir` is omitted, and
    /// is substituted into the template's `AGENTS.md`.
    #[serde(default)]
    pub app_id: String,
    /// App name, shown to the agent in `AGENTS.md`. Falls back to the app id.
    #[serde(default)]
    pub app_name: String,
    /// App type (`static_web` / `slides` / `data_app`) — selects the template.
    /// Unknown or empty resolves to `data_app`, which is what every app created
    /// before types existed actually is. Ignored when `gitRemoteUrl` is set:
    /// an imported repo gets no template.
    #[serde(default)]
    pub app_type: String,
    /// Optional repo to import (clone-only when no deploy key) or push target
    /// (with `deployKeyPem`).
    #[serde(default)]
    pub git_remote_url: Option<String>,
    /// Gitea deploy key PEM for seed push / deploy fetch. Required with
    /// `gitRemoteUrl` on the Gitea seed path; optional for import-only clone.
    #[serde(default)]
    pub deploy_key_pem: Option<String>,
    /// Username for an http(s) `gitRemoteUrl` that needs a login — a private
    /// imported repo. Ignored without `gitHttpsToken`, and on the Gitea paths.
    #[serde(default)]
    pub git_https_username: Option<String>,
    /// Token for that repo. Reaches git through the clone's credential helper
    /// environment; never written into the checkout.
    #[serde(default)]
    pub git_https_token: Option<String>,
    /// Team id — names the app's directory (`teams/<teamId>/apps/<appId>`).
    #[serde(default)]
    pub team_id: String,
    /// Workspace id — for caller correlation only; the target is `workdir`,
    /// not a registry-resolved path.
    #[serde(default)]
    pub workspace_id: String,
    /// Optional absolute path to seed into. When omitted/empty the daemon
    /// resolves `<amuxd home>/apps/<appId>`.
    #[serde(default)]
    pub workdir: Option<String>,
    /// Git commit author name for repo-local `.git/config`. Falls back to the
    /// daemon default when omitted.
    #[serde(default)]
    pub git_user_name: Option<String>,
    /// Git commit author email for repo-local `.git/config`. Falls back to the
    /// daemon default when omitted.
    #[serde(default)]
    pub git_user_email: Option<String>,
    /// When true with `gitRemoteUrl` + `deployKeyPem`, clone the remote into an
    /// empty workdir instead of seeding a starter template and pushing.
    #[serde(default)]
    pub clone_only: Option<bool>,
    /// When true with `gitRemoteUrl` + `deployKeyPem`, publish the directory as
    /// it already is — no starter template. This is "pick a local folder" for a
    /// folder that is not already a repo we can point at, so writing a template
    /// over it is the one thing that must not happen.
    #[serde(default)]
    pub adopt_existing: Option<bool>,
    /// The repo's HTTPS address when the app uses per-account Gitea auth (the
    /// cloud's `gitHttpUrl`). The seed/clone still runs over SSH with the deploy
    /// key; afterwards the checkout is pointed at this for people and agents.
    #[serde(default)]
    pub git_http_url: Option<String>,
}

/// `(scheme, host)` of the git host, lowercased, as `http_remote_authority` reports it.
type GitAuthority = (String, String);

/// How long the cloud's answer about its git host is reused.
const GIT_AUTHORITY_TTL: std::time::Duration = std::time::Duration::from_secs(600);

static GIT_AUTHORITY: std::sync::Mutex<Option<(String, GitAuthority, std::time::Instant)>> =
    std::sync::Mutex::new(None);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudGitHost {
    git_host: String,
    #[serde(default)]
    git_scheme: Option<String>,
}

fn authority_of(reply: CloudGitHost) -> Option<GitAuthority> {
    let host = reply.git_host.trim().to_ascii_lowercase();
    if host.is_empty() || host.contains(['/', '@', ' ']) {
        return None;
    }
    let scheme = match reply.git_scheme.as_deref().map(str::trim) {
        Some(s) if s.eq_ignore_ascii_case("http") => "http",
        _ => "https",
    };
    Some((scheme.to_string(), host))
}

/// The git host this daemon's own cloud names (`GET /v1/git/host`), or None
/// when the cloud cannot be asked or does not do per-account git.
///
/// The `gitHttpUrl` a seed/build request carries is the caller's word. The
/// credential helper hands a login to whatever host ends up trusted, so that
/// word is checked against the one party that knows: the cloud this daemon is
/// configured for.
async fn cloud_git_authority(api_base: Option<&str>) -> Option<GitAuthority> {
    let base = api_base
        .map(|b| b.trim().trim_end_matches('/'))
        .filter(|b| !b.is_empty())?;
    if let Ok(guard) = GIT_AUTHORITY.lock() {
        if let Some((cached_base, authority, at)) = guard.as_ref() {
            if cached_base == base && at.elapsed() < GIT_AUTHORITY_TTL {
                return Some(authority.clone());
            }
        }
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .ok()?;
    let res = client
        .get(format!("{base}/v1/git/host"))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let authority = authority_of(res.json::<CloudGitHost>().await.ok()?)?;
    if let Ok(mut guard) = GIT_AUTHORITY.lock() {
        *guard = Some((
            base.to_string(),
            authority.clone(),
            std::time::Instant::now(),
        ));
    }
    Some(authority)
}

/// Whether `http_url` is on the cloud's git host. With no answer from the cloud
/// (offline), a host it named earlier still counts.
fn account_git_url_is_trusted(
    http_url: &str,
    cloud: Option<&GitAuthority>,
    cache: &crate::sync::git_account_cache::AccountCache,
) -> bool {
    let Some(authority) = crate::sync::app_git::http_remote_authority(http_url) else {
        return false;
    };
    match cloud {
        Some(cloud) => *cloud == authority,
        None => cache.answers(&authority.0, &authority.1),
    }
}

/// Point a freshly seeded/cloned/built checkout at per-account HTTPS, and
/// remember the host so `amuxd git-credential` answers for it. Best-effort: the
/// operation that called this already succeeded, and a checkout left on SSH
/// still works through the git-ssh shim.
///
/// `cloud` is `cloud_git_authority`'s answer. An address that is not on that
/// host is left alone — neither the checkout nor the helper's trusted host may
/// follow a URL only the caller vouches for.
fn apply_account_git(
    dir: &std::path::Path,
    app_id: &str,
    ssh_remote: &str,
    http_url: Option<&str>,
    api_base: Option<&str>,
    cloud: Option<&GitAuthority>,
) {
    let Some(http_url) = http_url.map(str::trim).filter(|u| !u.is_empty()) else {
        return;
    };
    let cache = crate::sync::git_account_cache::read_account_cache();
    if !account_git_url_is_trusted(http_url, cloud, &cache) {
        tracing::warn!(
            app_id,
            "apps: the per-account git address is not on this cloud's git host; leaving the checkout on SSH"
        );
        return;
    }
    match crate::sync::app_git::set_repo_account_git(dir, ssh_remote, http_url) {
        Ok(()) => {
            if let Some((scheme, host)) = cloud {
                if let Err(e) =
                    crate::sync::git_account_cache::remember_git_host(scheme, host, api_base)
                {
                    tracing::debug!(app_id, error = %e, "apps: could not remember the git host");
                }
            }
        }
        Err(e) => {
            tracing::warn!(app_id, error = %e, "apps: could not point the checkout at per-account git")
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedAppResponse {
    pub status: &'static str,
    /// Where the app actually lives. Returned so the caller never has to
    /// compute it: the desktop used to derive `~/.amuxd/apps/<id>` by hand,
    /// which stopped matching this daemon's answer the moment the layout moved
    /// — the agent then edited one directory while deploys built another, and
    /// the deployed site silently stayed the seed template.
    pub workdir: String,
    /// HEAD on Gitea after a successful seed push.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_commit_sha: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWorkdirResponse {
    pub workdir: String,
    /// Human-friendly label for this machine (from daemon.toml `[actor].name`).
    pub device_name: String,
    pub host_facts: serde_json::Value,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWorkdirQuery {
    /// The app's team. Optional — omitted by clients older than the per-team
    /// app root, which then get the active team's answer.
    pub team_id: Option<String>,
}

/// `GET /v1/apps/:appId/workdir?teamId=…` — where this daemon keeps that app.
///
/// The single source of truth for the path, for callers that did not just seed
/// (opening the app's session, revealing it in Finder). Answers for an app that
/// has never been seeded too: the path is derived, not looked up. `teamId` is
/// optional and falls back to the active team, so an older desktop still gets
/// the answer it used to.
pub async fn app_workdir(
    principal: Principal,
    State(_state): State<HttpState>,
    axum::extract::Path(app_id): axum::extract::Path<String>,
    axum::extract::Query(query): axum::extract::Query<AppWorkdirQuery>,
) -> Result<Json<AppWorkdirResponse>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let team_id = query.team_id.as_deref().unwrap_or("");
    let path = resolve_workdir("", &app_id, team_id)?;
    Ok(Json(AppWorkdirResponse {
        workdir: path.to_string_lossy().into_owned(),
        device_name: daemon_device_name(),
        host_facts: crate::runtime::host_facts::host_facts(),
    }))
}

fn daemon_device_name() -> String {
    crate::config::daemon_host_label()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppManifestResponse {
    /// The checkout's required build and start declaration.
    pub declaration: crate::sync::app_build::AppDeclaration,
    /// False when this machine holds no checkout for the app.
    pub workdir_exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_commit_sha: Option<String>,
    pub clean: bool,
    pub content_digest: String,
}

/// Prefix of the manifest error for an app with no checkout on this machine.
/// The desktop matches on it to explain that the app lives on another machine.
pub const ERR_NO_LOCAL_CHECKOUT: &str = "app checkout not found on this machine";

/// Without this, a machine that never seeded the app reads as a missing
/// teamclu.app.json, which sends the user to fix a file that is fine.
fn require_local_checkout(path: &std::path::Path) -> Result<(), HttpError> {
    if path.is_dir() {
        return Ok(());
    }
    Err(HttpError::validation(format!(
        "{ERR_NO_LOCAL_CHECKOUT}: {}",
        path.display()
    )))
}

/// `GET /v1/apps/:appId/manifest?teamId=…` — what does this app declare?
///
/// The declaration is a file in the checkout, so only this side can read it —
/// and the control plane has to know before the build starts, not after. A
/// container app is handed a registry to push to and a node app a presigned
/// URL to upload to, and that choice is made when the deploy is minted.
pub async fn app_manifest(
    principal: Principal,
    State(_state): State<HttpState>,
    axum::extract::Path(app_id): axum::extract::Path<String>,
    axum::extract::Query(query): axum::extract::Query<AppWorkdirQuery>,
) -> Result<Json<AppManifestResponse>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let team_id = query.team_id.as_deref().unwrap_or("");
    let path = resolve_workdir("", &app_id, team_id)?;
    require_local_checkout(&path)?;
    let (declaration, git_commit_sha, clean, content_digest) =
        tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let _ = crate::sync::app_git::ensure_runtime_excludes(&path);
            Ok((
                crate::sync::app_build::read_app_declaration(&path)?,
                crate::sync::app_git::head_sha(&path).ok(),
                !crate::sync::app_git::has_uncommitted_changes(&path)?,
                crate::sync::app_git::checkout_content_digest(&path)?,
            ))
        })
        .await
        .map_err(|e| HttpError::internal(format!("declaration read panicked: {e}")))?
        .map_err(map_build_error)?;
    Ok(Json(AppManifestResponse {
        declaration,
        workdir_exists: true,
        git_commit_sha,
        clean,
        content_digest,
    }))
}

/// `POST /v1/apps/seed` — put the app's files in place.
///
/// See [`SeedAppBody`] for the three seed paths. Requires `workspace:write`.
/// Returns `{ "status": "ready" | "seeded", "workdir": …, "gitCommitSha"? }`.
/// The work runs on a blocking thread.
///
/// Re-seeding an existing template checkout is safe: the template is written
/// over the top, so a wrecked app can be repaired without losing the agent's
/// other files. A cloned app with an existing checkout is already ready:
/// `app_clone` skips the clone and leaves the directory untouched.
pub async fn seed_app(
    principal: Principal,
    State(state): State<HttpState>,
    Json(body): Json<SeedAppBody>,
) -> Result<Json<SeedAppResponse>, HttpError> {
    checkout_app(principal, state, body, None).await
}

// A dedicated route makes older daemons fail closed instead of silently
// ignoring a new optional field and checking out the repository default.
#[derive(Deserialize)]
pub struct BranchClone {
    branch: String,
    #[serde(flatten)]
    seed: SeedAppBody,
}

pub async fn clone_branch(
    principal: Principal,
    State(state): State<HttpState>,
    Json(body): Json<BranchClone>,
) -> Result<Json<SeedAppResponse>, HttpError> {
    let seed = body.seed;
    if seed.clone_only != Some(true)
        || seed.adopt_existing == Some(true)
        || seed
            .git_remote_url
            .as_deref()
            .is_none_or(|url| url.trim().is_empty())
        || seed.workdir.is_some()
    {
        return Err(HttpError::validation("expected a branch clone"));
    }
    checkout_app(principal, state, seed, Some(body.branch)).await
}

async fn checkout_app(
    principal: Principal,
    state: HttpState,
    body: SeedAppBody,
    branch: Option<String>,
) -> Result<Json<SeedAppResponse>, HttpError> {
    let api_base = state.backend.as_ref().and_then(|b| b.cloud_base_url());
    require_scope(&principal, "workspace:write")?;

    let workdir_path = resolve_workdir(
        body.workdir.as_deref().unwrap_or(""),
        &body.app_id,
        &body.team_id,
    )?;
    if let Some(parent) = workdir_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let seeded_at = workdir_path.to_string_lossy().into_owned();

    let app_id = body.app_id.trim().to_string();
    let app_name = if body.app_name.trim().is_empty() {
        app_id.clone()
    } else {
        body.app_name.trim().to_string()
    };
    let app_type = crate::sync::app_templates::AppType::parse(&body.app_type);
    let git_remote_url = body
        .git_remote_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_string);
    let deploy_key_pem = body
        .deploy_key_pem
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(str::to_string);
    let git_user_name = body
        .git_user_name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string);
    let git_user_email = body
        .git_user_email
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(str::to_string);
    // Checked here rather than inside the clone, so a token git could not carry
    // is a 400 on this request instead of a clone that fails for no clear reason.
    let https_credential = match body
        .git_https_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        Some(token) => Some(
            crate::sync::app_git::HttpsCredential::new(body.git_https_username.as_deref(), token)
                .map_err(map_seed_error)?,
        ),
        None => None,
    };

    let git_http_url = body
        .git_http_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_string);
    let git_authority = match git_http_url {
        Some(_) => cloud_git_authority(api_base.as_deref()).await,
        None => None,
    };
    let seed_result = tokio::task::spawn_blocking(move || {
        let account = |url: &str| {
            apply_account_git(
                &workdir_path,
                &app_id,
                url,
                git_http_url.as_deref(),
                api_base.as_deref(),
                git_authority.as_ref(),
            )
        };
        let vars = crate::sync::app_templates::TemplateVars {
            app_id: &app_id,
            app_name: &app_name,
            app_type,
        };
        let clone_only = body.clone_only.unwrap_or(false);
        let adopt_existing = body.adopt_existing.unwrap_or(false);
        match (git_remote_url.as_deref(), deploy_key_pem.as_deref()) {
            (Some(url), Some(key)) if adopt_existing => {
                let push = crate::sync::app_seed::SeedGitPush {
                    app_id: &app_id,
                    remote_url: url,
                    deploy_key_pem: key,
                    git_user_name: git_user_name.as_deref(),
                    git_user_email: git_user_email.as_deref(),
                };
                let out = crate::sync::app_seed::adopt_app_repo(&workdir_path, &push)?;
                account(url);
                Ok(("seeded", out.git_commit_sha))
            }
            (Some(url), Some(key)) if clone_only => {
                crate::sync::app_clone::clone_app_repo_with_deploy_key(
                    url,
                    &app_id,
                    &workdir_path,
                    key,
                    git_user_name.as_deref(),
                    git_user_email.as_deref(),
                    branch.as_deref(),
                )?;
                account(url);
                Ok(("ready", None))
            }
            (Some(url), Some(key)) => {
                let push = crate::sync::app_seed::SeedGitPush {
                    app_id: &app_id,
                    remote_url: url,
                    deploy_key_pem: key,
                    git_user_name: git_user_name.as_deref(),
                    git_user_email: git_user_email.as_deref(),
                };
                let out = crate::sync::app_seed::seed_app_repo(&workdir_path, &vars, Some(&push))?;
                account(url);
                Ok(("seeded", out.git_commit_sha))
            }
            (Some(url), None) => {
                crate::sync::app_clone::clone_app_repo(
                    url,
                    &app_id,
                    &workdir_path,
                    https_credential.as_ref(),
                    branch.as_deref(),
                )?;
                Ok(("ready", None))
            }
            (None, Some(_)) => {
                anyhow::bail!("deployKeyPem requires gitRemoteUrl");
            }
            (None, None) => {
                crate::sync::app_seed::seed_app_repo(&workdir_path, &vars, None)?;
                Ok(("ready", None))
            }
        }
    })
    .await
    .map_err(|e| HttpError::internal(format!("seed task panicked: {e}")))?
    .map_err(map_seed_error)?;

    Ok(Json(SeedAppResponse {
        status: seed_result.0,
        workdir: seeded_at,
        git_commit_sha: seed_result.1,
    }))
}

#[cfg(test)]
#[test]
fn missing_git_has_a_dedicated_problem_code() {
    let err = anyhow::anyhow!(crate::sync::app_git::GIT_NOT_INSTALLED)
        .context("could not initialize app");
    assert_eq!(map_seed_error(err).code, ErrorCode::GitNotInstalled);
}

fn map_seed_error(err: anyhow::Error) -> HttpError {
    let msg = format!("{err}");
    if err
        .chain()
        .any(|e| e.to_string() == crate::sync::app_git::GIT_NOT_INSTALLED)
    {
        return HttpError::new(
            ErrorCode::GitNotInstalled,
            "Git is required to download app code",
        );
    }
    if msg.contains("deployKeyPem requires")
        || msg.contains("git repo URL")
        || msg.starts_with("git clone failed")
        // A clone that ran out of time is the remote's or the machine's
        // problem, not a fault in this daemon — an opaque 500 sends the user
        // looking at logs instead of at their credentials.
        || msg.starts_with(crate::sync::app_clone::ERR_CLONE_TIMEOUT)
        || msg.contains("refusing to clone")
        // A token git's credential protocol could not carry — the caller's input.
        || msg.starts_with("git credential")
    {
        HttpError::validation(msg)
    } else {
        HttpError::internal(format!("app seed failed: {msg}"))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildAppBody {
    pub source_pin: Option<crate::sync::app_build::SourcePin>,
    pub attempt_id: Option<uuid::Uuid>,
    pub expected_declaration: Option<crate::sync::app_build::AppDeclaration>,
    /// Cloud app id — names the per-app workdir when `workdir` is omitted.
    #[serde(default)]
    pub app_id: String,
    /// Team id — names the app's directory, exactly as in [`SeedAppBody`]. A
    /// build that resolved a different directory than the seed did would zip
    /// the starter template and deploy that.
    #[serde(default)]
    pub team_id: String,
    /// Workspace id — for caller correlation only.
    #[serde(default)]
    pub workspace_id: String,
    /// Optional explicit workdir path; defaults to
    /// `<amuxd home>/teams/<teamId>/apps/<appId>`.
    #[serde(default)]
    pub workdir: Option<String>,
    /// Commit to build (must exist on the remote). Part of the git triple
    /// below — supplied for Gitea-managed apps, omitted for imported ones.
    #[serde(default)]
    pub git_commit_sha: String,
    /// Full git SHA for managed apps, sha256 source digest for imports.
    pub revision: String,
    /// Git remote for fetch/checkout. See `git_commit_sha`.
    #[serde(default)]
    pub git_remote_url: String,
    /// Deploy key PEM for SSH access during fetch. See `git_commit_sha`.
    #[serde(default)]
    pub deploy_key_pem: String,
    /// Presigned OSS PUT URL for the build artifact. Short-lived signed-URL
    /// secret — never logged. Required for an app that builds to an archive,
    /// which is every app whose declaration does not use `build.kind:
    /// "container"`.
    #[serde(default)]
    pub presigned_put: String,
    /// Where to push the image, for an app that declares `build.kind:
    /// "container"`. Carries a registry password — never logged.
    #[serde(default)]
    pub image: Option<ImagePushBody>,
    /// See [`SeedAppBody::git_http_url`]. Re-applied on every deploy, which is
    /// what moves an existing checkout to per-account git once its app has it.
    #[serde(default)]
    pub git_http_url: Option<String>,
}

/// The registry handle the control plane mints for one container deploy.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagePushBody {
    /// Full reference to push: `<registry>/<namespace>/<repo>:<tag>`.
    pub reference: String,
    /// Registry host, as it appears in the reference.
    pub registry: String,
    pub username: String,
    pub password: String,
}

/// Hand-written so a stray `{:?}` on the body cannot print the password. The
/// derive would, and this struct exists only because one deploy carries one.
impl std::fmt::Debug for ImagePushBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImagePushBody")
            .field("reference", &self.reference)
            .field("registry", &self.registry)
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildAppResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_pin: Option<crate::sync::app_build::SourcePin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<uuid::Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_proof: Option<serde_json::Value>,
    pub status: &'static str,
    /// What the app declared about how it is built and run.
    pub declaration: crate::sync::app_build::AppDeclaration,
    pub revision: String,
    /// The selected daemon's archive checks, bound to this pinned revision.
    /// `unknown` requires an explicit test in the target runtime.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_verification: Option<crate::sync::app_build::ArtifactVerification>,
    /// The commit actually built for a Gitea-managed app.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_commit_sha: Option<String>,
    /// The image this build pushed, for a container app. Absent for an app
    /// that built an archive — that one went to the presigned URL instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// The checkout's `migrations/*.sql` at the built revision, in run order.
    /// The client forwards them to deploy finalize; absent when there are none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub migrations: Vec<crate::sync::app_migrations::AppMigration>,
}

/// Where a build's result goes. Exactly one, and the control plane picked it
/// when it read what the app declares — an archive travels through a presigned
/// OSS upload, an image is pushed straight to the registry.
enum BuildDestination {
    Upload(String),
    Push(ImagePushBody),
}

/// Refuse a build with no destination, or with two.
///
/// `presignedPut` used to be a required field, so an absent one was a
/// deserialization error. It cannot be required now that a container build has
/// no upload — the rule is the same, it just lives here.
fn build_destination(
    presigned_put: &str,
    image: Option<ImagePushBody>,
) -> Result<BuildDestination, HttpError> {
    let presigned_put = presigned_put.trim();
    match (presigned_put.is_empty(), image) {
        (true, None) => Err(HttpError::validation(
            "one of presignedPut or image is required",
        )),
        (false, Some(_)) => Err(HttpError::validation(
            "pass presignedPut or image, not both",
        )),
        (true, Some(image)) => Ok(BuildDestination::Push(image)),
        (false, None) => Ok(BuildDestination::Upload(presigned_put.to_string())),
    }
}

/// `POST /v1/apps/build` — build the app and put the result where the deploy
/// reads it from: an archive sent to the presigned OSS URL, or — for an app
/// declaring `build.kind: "container"` — a cross-built image pushed to the
/// registry named in `image`.
///
/// Requires `workspace:write`. The workdir MUST already exist (it's the seeded
/// checkout). Returns `{ "status": "built" }`. The presigned URL is a
/// short-lived secret and is never logged.
///
/// `gitCommitSha` + `gitRemoteUrl` + `deployKeyPem` are an all-or-nothing
/// triple. With them the workdir is fetched and checked out at that commit
/// (the Gitea-managed path). Without them the workdir is built exactly as it
/// sits — which is how an app imported from someone else's repo deploys, since
/// this deployment holds no credential for that remote.
pub async fn build_app(
    principal: Principal,
    State(state): State<HttpState>,
    Json(body): Json<BuildAppBody>,
) -> Result<Json<BuildAppResponse>, HttpError> {
    let api_base = state.backend.as_ref().and_then(|b| b.cloud_base_url());
    let build_git_http_url = body.git_http_url.clone();
    require_scope(&principal, "workspace:write")?;
    let build_git_authority = match build_git_http_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
    {
        Some(_) if body.source_pin.is_none() => cloud_git_authority(api_base.as_deref()).await,
        _ => None,
    };

    // Split now rather than inside the build closure: the upload URL is needed
    // after the build, and the registry handle during it.
    let (presigned_put, push_body) = match build_destination(&body.presigned_put, body.image)? {
        BuildDestination::Upload(url) => (Some(url), None),
        BuildDestination::Push(image) => (None, Some(image)),
    };

    let app_id = body.app_id.trim().to_string();
    let git_commit_sha = body.git_commit_sha.trim().to_string();
    let git_remote_url = body.git_remote_url.trim().to_string();
    let deploy_key_pem = body.deploy_key_pem.trim().to_string();
    let present = [
        !git_commit_sha.is_empty(),
        !git_remote_url.is_empty(),
        !deploy_key_pem.is_empty(),
    ];
    let scoped = body.source_pin.is_some();
    if scoped != body.attempt_id.is_some()
        || scoped != body.expected_declaration.is_some()
        || (scoped && !(present[0] && present[1]))
    {
        return Err(HttpError::validation(
            "Scoped build requires source, attempt, declaration and Git origin",
        ));
    }
    let use_git = scoped || present.iter().all(|p| *p);
    if !use_git && present.iter().any(|p| *p) {
        return Err(HttpError::validation(
            "gitCommitSha, gitRemoteUrl and deployKeyPem must be supplied together",
        ));
    }

    let workdir_path = resolve_workdir(
        body.workdir.as_deref().unwrap_or(""),
        &body.app_id,
        &body.team_id,
    )?;
    if !workdir_path.exists() {
        return Err(HttpError::validation(format!(
            "workdir does not exist: {}",
            workdir_path.display()
        )));
    }

    let expected_revision = body.revision.trim().to_string();
    if expected_revision.is_empty() {
        return Err(HttpError::validation(
            "revision from app preflight is required",
        ));
    }
    let response_revision = expected_revision.clone();

    let (built, source_pin, build_proof) = tokio::task::spawn_blocking(move || {
        if use_git {
            if expected_revision != git_commit_sha {
                anyhow::bail!("build revision differs from preflight git SHA");
            }
        } else if crate::sync::app_git::checkout_content_digest(&workdir_path)? != expected_revision
        {
            anyhow::bail!("imported checkout changed after preflight");
        }
        let git_ctx = use_git.then(|| crate::sync::app_build::BuildGitContext {
            app_id: &app_id,
            commit_sha: &git_commit_sha,
            remote_url: &git_remote_url,
            deploy_key_pem: &deploy_key_pem,
            pin: body.source_pin.as_ref(),
            http_url: build_git_http_url.as_deref(),
        });
        let push = push_body
            .as_ref()
            .map(|i| crate::sync::app_build::ImagePushTarget {
                image: i.reference.trim(),
                registry: i.registry.trim(),
                username: i.username.trim(),
                password: &i.password,
            });
        if let (Some(expected), Some(git)) = (body.expected_declaration.as_ref(), git_ctx.as_ref())
        {
            let (built, proof) =
                crate::sync::app_build::build_scoped(&workdir_path, git, push.as_ref(), expected)?;
            return Ok((built, body.source_pin, Some(proof)));
        }
        let built = crate::sync::app_build::build_artifact_for_deploy(
            &workdir_path,
            git_ctx.as_ref(),
            push.as_ref(),
            (!use_git).then_some(expected_revision.as_str()),
        )?;
        if let Some(git) = git_ctx.as_ref() {
            crate::sync::app_build::verify_git_build_revision(&workdir_path, git)?;
            apply_account_git(
                &workdir_path,
                git.app_id,
                git.remote_url,
                build_git_http_url.as_deref(),
                api_base.as_deref(),
                build_git_authority.as_ref(),
            );
        }
        if !use_git
            && crate::sync::app_git::checkout_content_digest(&workdir_path)? != expected_revision
        {
            anyhow::bail!("imported checkout changed during build");
        }
        Ok::<_, anyhow::Error>((built, None, None))
    })
    .await
    .map_err(|e| HttpError::internal(format!("build task panicked: {e}")))?
    .map_err(map_build_error)?;

    let pushed = built.product.image().map(str::to_string);
    let git_commit_sha = built.git_commit_sha;
    let declaration = built.declaration;
    let migrations = built.migrations;
    let artifact_verification = built.artifact_verification.map(|mut verification| {
        verification.revision = Some(response_revision.clone());
        verification
    });

    // A container build has already put its result where the deployment reads
    // it from; only an archive still has to travel.
    if let (Some(bytes), Some(presigned_put)) = (built.product.archive(), &presigned_put) {
        let resp = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| HttpError::internal("Cannot prepare archive upload"))?
            .put(presigned_put)
            .body(bytes)
            .send()
            .await
            .map_err(|e| HttpError::internal(format!("upload PUT failed: {}", e.without_url())))?;
        if resp.status() == axum::http::StatusCode::FORBIDDEN {
            return Err(HttpError::validation(
                "presigned upload URL expired; retry deploy",
            ));
        }
        if !resp.status().is_success() {
            return Err(HttpError::internal(format!(
                "upload PUT failed: HTTP {}",
                resp.status()
            )));
        }
    }

    Ok(Json(BuildAppResponse {
        source_pin,
        attempt_id: body.attempt_id,
        build_proof,
        status: "built",
        git_commit_sha,
        declaration,
        revision: response_revision,
        artifact_verification,
        image: pushed,
        migrations,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindAppWorkdirBody {
    /// The app's team — names the override file and derived root.
    #[serde(default)]
    pub team_id: String,
    /// Absolute path to a git checkout that already exists on this machine.
    pub workdir: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindAppWorkdirResponse {
    pub workdir: String,
    /// `origin` on the bound checkout, when it has one. The desktop writes this
    /// onto the app row so the app records where its code came from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_remote_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectDirBody {
    /// Absolute path the user picked in the directory chooser.
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectDirResponse {
    pub is_git_repo: bool,
    /// `origin`, when the checkout has one. The create flow stores this on the
    /// app so an imported repo records where its code came from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_remote_url: Option<String>,
}

/// `POST /v1/apps/inspect-dir` — is this a git checkout, and where is it from?
///
/// Asked *before* the app row exists. Binding is the natural place to check,
/// but by then the app has been created — so a user who picked the wrong folder
/// would be left with an app row pointing nowhere, and no obvious way to tell
/// that is what happened.
pub async fn inspect_dir(
    principal: Principal,
    State(_state): State<HttpState>,
    Json(body): Json<InspectDirBody>,
) -> Result<Json<InspectDirResponse>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let raw = body.path.trim().to_string();
    if raw.is_empty() {
        return Err(HttpError::validation("path must not be empty"));
    }
    let path = PathBuf::from(&raw);
    if !path.is_absolute() {
        return Err(HttpError::validation("path must be an absolute path"));
    }

    let probe = tokio::task::spawn_blocking(move || {
        if !path.is_dir() {
            return InspectDirResponse {
                is_git_repo: false,
                git_remote_url: None,
            };
        }
        if !crate::sync::app_git::is_git_repo(&path) {
            return InspectDirResponse {
                is_git_repo: false,
                git_remote_url: None,
            };
        }
        InspectDirResponse {
            is_git_repo: true,
            git_remote_url: crate::sync::app_git::origin_url(&path),
        }
    })
    .await
    .map_err(|e| HttpError::internal(format!("inspect task panicked: {e}")))?;

    Ok(Json(probe))
}

/// Make `path` something an app can be bound to: an existing directory that is
/// a git repository, initialising one when it is not.
///
/// An app's directory has to be a git directory — nothing deploys from
/// anything else. It used to be *refused* at this point, which put a 422 in
/// front of the seed that would have made it one. `init_if_needed` is a no-op on
/// a repo (it asks `rev-parse`, so a worktree or a submodule whose `.git` is a
/// file counts too), and `git init` in a folder of loose files adds a `.git/`
/// and touches nothing else.
///
/// Sync, and separate from the handler, so it can be tested on a tempdir
/// without standing up the HTTP state.
fn prepare_bind_dir(path: &std::path::Path) -> Result<(), HttpError> {
    if !path.is_dir() {
        return Err(HttpError::validation(format!(
            "not a directory: {}",
            path.display()
        )));
    }
    crate::sync::app_git::init_if_needed(path)
        .map_err(|e| HttpError::internal(format!("could not initialise a git repository: {e}")))
}

/// `POST /v1/apps/:appId/bind-workdir` — point an app at a directory that is
/// already here, without moving it.
///
/// Deliberately not [`move_app_workdir`]: that one relocates the whole tree,
/// which is exactly wrong for "I already have this folder, use it where it is".
/// A user who picks their own project directory expects it to stay put.
///
/// A folder that is not yet a git repository is initialised rather than
/// refused. The create flow promises exactly that (`sourceLocalWillInit`), and
/// the seed that follows — [`crate::sync::app_seed::adopt_app_repo`] — already
/// knows how to take a fresh repo from there: default `.gitignore`, first
/// commit, push. `git init` is the only thing it cannot do from outside, because
/// this handler runs first and used to stop the flow before seed was reached.
pub async fn bind_app_workdir(
    principal: Principal,
    State(_state): State<HttpState>,
    axum::extract::Path(app_id): axum::extract::Path<String>,
    Json(body): Json<BindAppWorkdirBody>,
) -> Result<Json<BindAppWorkdirResponse>, HttpError> {
    require_scope(&principal, "workspace:write")?;

    let app_id = app_id.trim().to_string();
    if app_id.is_empty() {
        return Err(HttpError::validation("appId must not be empty"));
    }
    let workdir = body.workdir.trim();
    if workdir.is_empty() {
        return Err(HttpError::validation("workdir must not be empty"));
    }
    let path = PathBuf::from(workdir);
    if !path.is_absolute() {
        return Err(HttpError::validation("workdir must be an absolute path"));
    }
    {
        let check = path.clone();
        tokio::task::spawn_blocking(move || prepare_bind_dir(&check))
            .await
            .map_err(|e| HttpError::internal(format!("git init task panicked: {e}")))??;
    }

    let team_id = body.team_id.clone();
    let bound = path.clone();
    // Resolved out here: it is pure path arithmetic, and it reports failure as
    // an `HttpError`, which the io-typed closure below cannot carry.
    let derived = derived_workdir(&app_id, &team_id)?;
    tokio::task::spawn_blocking(move || {
        if bound == derived {
            // Already where the app would look by default — an override would
            // be a pointer to the place it already points.
            crate::sync::app_workdir::clear_override(&team_id, &app_id)?;
        } else {
            crate::sync::app_workdir::set_override(&team_id, &app_id, &bound)?;
        }
        Ok::<(), std::io::Error>(())
    })
    .await
    .map_err(|e| HttpError::internal(format!("bind task panicked: {e}")))?
    .map_err(|e| HttpError::internal(format!("could not record the workdir: {e}")))?;

    Ok(Json(BindAppWorkdirResponse {
        workdir: path.to_string_lossy().into_owned(),
        git_remote_url: crate::sync::app_git::origin_url(&path),
    }))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppEntry {
    pub app_id: String,
    /// Absolute path to this machine's checkout of that app.
    pub workdir: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppsResponse {
    /// Ids of the apps this machine holds a non-empty checkout for.
    pub app_ids: Vec<String>,
    /// The same apps, each with the path its checkout is at. `appIds` is kept
    /// because the app list column only filters on membership; this is for the
    /// callers that need to go the other way — from a directory an agent is
    /// working in back to the app it belongs to — which otherwise costs one
    /// `/workdir` round trip per app in the team.
    pub apps: Vec<LocalAppEntry>,
}

/// `GET /v1/apps/local?teamId=…` — which apps are actually on this machine.
///
/// One call rather than the desktop asking per app: the first column filters
/// its list on this, and resolving a workdir plus reading it for every app was
/// two IPC round trips each, on every refresh.
pub async fn list_local_apps(
    principal: Principal,
    State(_state): State<HttpState>,
    axum::extract::Query(query): axum::extract::Query<LocalAppsQuery>,
) -> Result<Json<LocalAppsResponse>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let team_id = query.team_id.trim().to_string();
    let local = tokio::task::spawn_blocking(move || local_apps(&team_id))
        .await
        .map_err(|e| HttpError::internal(format!("scan task panicked: {e}")))?;
    Ok(Json(LocalAppsResponse {
        app_ids: local.iter().map(|e| e.app_id.clone()).collect(),
        apps: local,
    }))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppsQuery {
    #[serde(default)]
    pub team_id: String,
}

/// Apps with a non-empty checkout here: the derived root plus every override.
///
/// An empty directory does not count. The seed path creates the directory
/// before it writes anything into it, so a seed that failed leaves one behind —
/// and counting it as "downloaded" would hide the app from the very list whose
/// job is to offer the download again.
fn local_apps(team_id: &str) -> Vec<LocalAppEntry> {
    local_apps_in(
        &apps_root_for_team(team_id),
        crate::sync::app_workdir::all_overrides(team_id),
    )
}

/// [`local_apps`]'s rule with the root and the overrides given, so it is
/// testable without a real daemon home.
fn local_apps_in(root: &std::path::Path, overrides: Vec<(String, PathBuf)>) -> Vec<LocalAppEntry> {
    let mut found: std::collections::BTreeMap<String, PathBuf> = Default::default();

    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            if dir_has_files(&entry.path()) {
                found.insert(name, entry.path());
            }
        }
    }

    // Overrides last, and they win: an app moved off the derived root still has
    // its old directory sitting there in the cases where the move copied rather
    // than renamed, and the override is the one `resolve_workdir` will use.
    for (app_id, path) in overrides {
        if dir_has_files(&path) {
            found.insert(app_id, path);
        }
    }

    found
        .into_iter()
        .map(|(app_id, path)| LocalAppEntry {
            app_id,
            workdir: path.to_string_lossy().into_owned(),
        })
        .collect()
}

fn dir_has_files(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir)
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveAppWorkdirBody {
    /// The app's team — names the override file and derived root.
    #[serde(default)]
    pub team_id: String,
    /// Absolute destination path for the checkout.
    pub dest_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveAppWorkdirResponse {
    pub workdir: String,
}

/// `POST /v1/apps/:appId/move-workdir` — relocate this app's checkout on disk.
///
/// Moves the entire directory (`.git`, `node_modules`, …). Same filesystem uses
/// `rename`; cross-filesystem uses copy + verify + delete. On failure the
/// original directory and override pointer are left unchanged.
pub async fn move_app_workdir(
    principal: Principal,
    State(_state): State<HttpState>,
    axum::extract::Path(app_id): axum::extract::Path<String>,
    Json(body): Json<MoveAppWorkdirBody>,
) -> Result<Json<MoveAppWorkdirResponse>, HttpError> {
    require_scope(&principal, "workspace:write")?;

    let dest = body.dest_path.trim();
    if dest.is_empty() {
        return Err(HttpError::validation("destPath must not be empty"));
    }
    let dest_path = PathBuf::from(dest);
    if !dest_path.is_absolute() {
        return Err(HttpError::validation("destPath must be an absolute path"));
    }

    let team_id = body.team_id.clone();
    let app_id = app_id.trim().to_string();
    if app_id.is_empty() {
        return Err(HttpError::validation("appId must not be empty"));
    }

    let from_path = resolve_workdir("", &app_id, &team_id)?;
    if from_path == dest_path {
        return Ok(Json(MoveAppWorkdirResponse {
            workdir: dest_path.to_string_lossy().into_owned(),
        }));
    }

    let derived = derived_workdir(&app_id, &team_id)?;
    let moved_to = dest_path.to_string_lossy().into_owned();

    tokio::task::spawn_blocking(move || {
        // Pointer first, then the tree, and roll the pointer back if the move
        // fails. Moving first meant a failed override write left the tree at
        // the new path while `resolve_workdir` still answered the old one —
        // an empty directory — which is exactly what the handler's contract
        // promises cannot happen. The override file is a small tmp+rename
        // write, so it is both the cheaper and the reversible half.
        let previous = crate::sync::app_workdir::read_override(&team_id, &app_id);
        let point_at = |target: Option<&std::path::Path>| -> std::io::Result<()> {
            match target {
                Some(path) if path != derived => {
                    crate::sync::app_workdir::set_override(&team_id, &app_id, path)
                }
                _ => crate::sync::app_workdir::clear_override(&team_id, &app_id),
            }
        };

        point_at(Some(dest_path.as_path()))?;
        if let Err(e) = crate::sync::app_workdir::move_directory(&from_path, &dest_path) {
            if let Err(restore) = point_at(previous.as_deref()) {
                tracing::error!(
                    error = %restore,
                    app_id = %app_id,
                    "apps: could not restore the workdir override after a failed move"
                );
            }
            return Err(e);
        }
        Ok::<_, std::io::Error>(())
    })
    .await
    .map_err(|e| HttpError::internal(format!("move task panicked: {e}")))?
    .map_err(map_move_error)?;

    Ok(Json(MoveAppWorkdirResponse { workdir: moved_to }))
}

fn map_move_error(err: std::io::Error) -> HttpError {
    match err.kind() {
        std::io::ErrorKind::NotFound | std::io::ErrorKind::AlreadyExists => {
            HttpError::validation(err.to_string())
        }
        std::io::ErrorKind::InvalidInput => HttpError::validation(err.to_string()),
        _ => HttpError::internal(format!("app workdir move failed: {err}")),
    }
}

fn map_build_error(err: anyhow::Error) -> HttpError {
    let msg = format!("{err}");
    use crate::sync::app_git::{
        ERR_DEPLOY_CHECKOUT_MOVED, ERR_DEPLOY_DIRTY, ERR_DEPLOY_REMOTE_MOVED,
    };
    if matches!(
        msg.as_str(),
        ERR_DEPLOY_DIRTY | ERR_DEPLOY_CHECKOUT_MOVED | ERR_DEPLOY_REMOTE_MOVED
    ) {
        return HttpError::new(
            super::errors::ErrorCode::Conflict,
            format!("{msg} {}", teamclu_apps::DEPLOY_GIT_SYNC_HINT),
        );
    }
    let validation_markers = [
        crate::sync::app_git::ERR_DIRTY,
        crate::sync::app_git::ERR_PUSH_REJECTED,
        crate::sync::app_git::ERR_SHA_NOT_ON_REMOTE,
        crate::sync::app_git::ERR_INVALID_SHA,
        crate::sync::app_build::ERR_OUTPUT_MISSING,
        crate::sync::app_build::ERR_ARTIFACT_TOO_LARGE,
        crate::sync::app_build::ERR_LOCKFILE_MISMATCH,
        crate::sync::app_build::ERR_NO_PACKAGE_JSON,
        crate::sync::app_build::ERR_NO_PYTHON_PROJECT,
        crate::sync::app_build::ERR_NO_GO_MOD,
        crate::sync::app_build::ERR_NO_JAVA_BUILD,
        crate::sync::app_build::ERR_INSTALL_TIMEOUT,
        crate::sync::app_build::ERR_BUILD_TIMEOUT,
        crate::sync::app_build::ERR_BUILD_COMMAND_TIMEOUT,
        // Container builds: every one of these is a fact about the machine the
        // build ran on or about the app's own files, so it belongs to the
        // caller. A 500 would send them to the daemon log for something the
        // message already tells them.
        crate::sync::app_build::ERR_NO_DOCKER,
        crate::sync::app_build::ERR_DOCKER_NOT_RUNNING,
        crate::sync::app_build::ERR_NO_BUILDX,
        crate::sync::app_build::ERR_NO_DOCKERFILE,
        crate::sync::app_build::ERR_IMAGE_BUILD_TIMEOUT,
        crate::sync::app_build::ERR_IMAGE_PUSH_TIMEOUT,
        crate::sync::app_build::ERR_IMAGE_PUSH_DENIED,
        "teamclu.app.json",
        "git repo URL",
        "deploy key PEM",
    ];
    if validation_markers.iter().any(|m| msg.contains(m)) {
        HttpError::validation(msg)
    } else {
        HttpError::internal(format!("app build failed: {msg}"))
    }
}

#[cfg(test)]
mod tests {
    use crate::sync::git_account_cache::AccountCache;

    fn authority(scheme: &str, host: &str) -> super::GitAuthority {
        (scheme.to_string(), host.to_string())
    }

    #[test]
    fn only_an_address_on_the_clouds_git_host_is_trusted() {
        let cloud = authority("https", "gitea.example.com");
        let none = AccountCache::default();
        let trusted = |url: &str| super::account_git_url_is_trusted(url, Some(&cloud), &none);
        assert!(trusted("https://gitea.example.com/o1/tc-app-1.git"));
        assert!(trusted("https://Gitea.Example.com/o1/tc-app-1.git"));
        // What a caller could put in `gitHttpUrl` to have the helper trust it.
        assert!(!trusted("https://attacker.example/x/y.git"));
        assert!(!trusted("http://gitea.example.com/o1/tc-app-1.git"));
        assert!(!trusted(
            "https://gitea.example.com.attacker.example/o1/tc-app-1.git"
        ));
        assert!(!trusted("git@gitea.example.com:o1/tc-app-1.git"));
    }

    #[test]
    fn with_the_cloud_unreachable_only_a_host_it_named_before_is_trusted() {
        let cache = AccountCache {
            hosts: vec!["gitea.example.com".into()],
            ..Default::default()
        };
        assert!(super::account_git_url_is_trusted(
            "https://gitea.example.com/o1/tc-app-1.git",
            None,
            &cache
        ));
        assert!(!super::account_git_url_is_trusted(
            "https://attacker.example/x/y.git",
            None,
            &cache
        ));
        assert!(!super::account_git_url_is_trusted(
            "https://gitea.example.com/o1/tc-app-1.git",
            None,
            &AccountCache::default()
        ));
    }

    #[test]
    fn the_clouds_answer_is_read_as_scheme_and_host() {
        let reply = |host: &str, scheme: Option<&str>| super::CloudGitHost {
            git_host: host.into(),
            git_scheme: scheme.map(str::to_string),
        };
        assert_eq!(
            super::authority_of(reply("Gitea.Example.com", None)),
            Some(authority("https", "gitea.example.com"))
        );
        assert_eq!(
            super::authority_of(reply("gitea.localhost:8080", Some("http"))),
            Some(authority("http", "gitea.localhost:8080"))
        );
        assert_eq!(super::authority_of(reply("", None)), None);
        assert_eq!(super::authority_of(reply("evil.example/x", None)), None);
    }

    #[test]
    fn workdir_response_carries_selected_daemon_host_facts() {
        let response = super::AppWorkdirResponse {
            workdir: "/tmp/app".into(),
            device_name: "selected".into(),
            host_facts: crate::runtime::host_facts::host_facts(),
        };
        let value = serde_json::to_value(response).unwrap();
        assert_eq!(value["hostFacts"]["os"], std::env::consts::OS);
        assert!(value["hostFacts"]["docker"].is_boolean());
        assert!(value["hostFacts"]["buildTools"]["pnpm"].is_boolean());
        assert_eq!(value["hostFacts"]["buildShell"], "sh -c");
    }
    use super::*;
    // `super` here is this module, not `http` — `errors` only resolves from the
    // crate root.
    use crate::http::errors::ErrorCode;

    #[test]
    fn binding_a_plain_folder_initialises_it_instead_of_refusing() {
        // The create flow says "we will initialise one" for a folder that is
        // not a repo, and the seed after this knows how to publish a fresh
        // one. This step used to 422 first, so it never got the chance.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("app.py"), "print('hi')\n").unwrap();
        assert!(!crate::sync::app_git::is_git_repo(tmp.path()));

        prepare_bind_dir(tmp.path()).expect("a plain folder must be bindable");

        assert!(crate::sync::app_git::is_git_repo(tmp.path()));
        // Initialised, not committed: the first commit is the seed's to make,
        // after it has written a default .gitignore.
        assert!(!crate::sync::app_git::has_commits(tmp.path()));
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("app.py")).unwrap(),
            "print('hi')\n",
            "the user's files are left exactly as they were"
        );
    }

    #[test]
    fn binding_an_existing_repo_leaves_it_alone() {
        let tmp = tempfile::tempdir().unwrap();
        crate::sync::app_git::init_if_needed(tmp.path()).unwrap();
        let head_before = std::fs::read_to_string(tmp.path().join(".git/HEAD")).unwrap();

        prepare_bind_dir(tmp.path()).unwrap();

        assert_eq!(
            std::fs::read_to_string(tmp.path().join(".git/HEAD")).unwrap(),
            head_before
        );
    }

    #[test]
    fn binding_something_that_is_not_a_directory_is_still_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("not-a-dir.txt");
        std::fs::write(&file, "x").unwrap();
        let err = prepare_bind_dir(&file).unwrap_err();
        assert!(matches!(err.code, ErrorCode::ValidationFailed));

        let missing = tmp.path().join("nowhere");
        let err = prepare_bind_dir(&missing).unwrap_err();
        assert!(matches!(err.code, ErrorCode::ValidationFailed));
        // And nothing was created at the missing path on the way to refusing.
        assert!(!missing.exists());
    }

    #[test]
    fn body_deserializes_camel_case() {
        let body: SeedAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1",
            "appName": "My App",
            "appType": "slides",
            "teamId": "team-1",
            "workspaceId": "ws-1",
            "workdir": "/tmp/work"
        }))
        .unwrap();
        assert_eq!(body.app_id, "app-1");
        assert_eq!(body.app_name, "My App");
        assert_eq!(body.app_type, "slides");
        assert_eq!(body.team_id, "team-1");
        assert_eq!(body.workspace_id, "ws-1");
        assert_eq!(body.workdir.as_deref(), Some("/tmp/work"));
    }

    #[test]
    fn local_apps_report_where_each_checkout_is() {
        // The path is the point: it is what lets a caller go from the directory
        // an agent is working in back to the app, without a round trip per app.
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("apps");
        for id in ["app-1", "app-2"] {
            std::fs::create_dir_all(root.join(id)).unwrap();
            std::fs::write(root.join(id).join("index.html"), b"hi").unwrap();
        }
        // Seeded then abandoned: an empty directory is not a checkout.
        std::fs::create_dir_all(root.join("app-empty")).unwrap();

        let out = local_apps_in(&root, Vec::new());
        assert_eq!(
            out.iter().map(|e| e.app_id.as_str()).collect::<Vec<_>>(),
            vec!["app-1", "app-2"]
        );
        assert_eq!(out[0].workdir, root.join("app-1").to_string_lossy());
    }

    #[test]
    fn an_override_replaces_the_derived_directory() {
        // A moved app still has its old directory when the move copied rather
        // than renamed. `resolve_workdir` uses the override, so this must too,
        // or a caller matching a path would resolve to a stale checkout.
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("apps");
        std::fs::create_dir_all(root.join("app-1")).unwrap();
        std::fs::write(root.join("app-1").join("index.html"), b"hi").unwrap();
        let moved = tmp.path().join("elsewhere/app-1");
        std::fs::create_dir_all(&moved).unwrap();
        std::fs::write(moved.join("index.html"), b"hi").unwrap();

        let out = local_apps_in(&root, vec![("app-1".to_string(), moved.clone())]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].workdir, moved.to_string_lossy());
    }

    #[test]
    fn body_needs_only_the_app_id() {
        // The desktop posts appId + appName + appType; everything else is
        // optional, and an older client that omits the type still seeds.
        let body: SeedAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1"
        }))
        .unwrap();
        assert_eq!(body.app_id, "app-1");
        assert!(body.workdir.is_none());
        assert_eq!(body.app_type, "");
    }

    /// Pin the home these tests resolve paths against.
    ///
    /// They compare a path `resolve_workdir` built with one they build
    /// themselves, and both go through `apps_data_root()`, which reads
    /// process-global `HOME` / `AMUXD_HOME`. Another test moving those between
    /// the two calls makes the comparison fail against a home that is simply
    /// different — the observed failure was
    ///
    ///   left:  /tmp/.tmpCH4SOY/.amuxd/teams/_unclaimed/apps/app-2
    ///   right: /tmp/.tmpsvAeR3/teams/_unclaimed/apps/app-2
    ///
    /// two tempdirs, one resolved through `HOME` and one through `AMUXD_HOME`.
    /// The guard both pins a home and holds `TEST_HOME_LOCK`, so no other
    /// mover runs in between.
    fn pinned_home() -> (tempfile::TempDir, crate::test_brand_env::BrandEnvGuard) {
        let home = tempfile::tempdir().unwrap();
        let guard = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        (home, guard)
    }

    #[test]
    fn resolve_workdir_uses_explicit_path_when_present() {
        let (_home, _guard) = pinned_home();
        let p = resolve_workdir("/tmp/explicit", "app-1", "").unwrap();
        assert_eq!(p, PathBuf::from("/tmp/explicit"));
        // Whitespace-only workdir is treated as omitted → default path used.
        let p = resolve_workdir("   ", "app-2", "").unwrap();
        assert_eq!(p, apps_data_root().join("app-2"));
    }

    #[test]
    fn resolve_workdir_defaults_to_apps_root_appid() {
        let (_home, _guard) = pinned_home();
        let p = resolve_workdir("", "app-xyz", "").unwrap();
        assert_eq!(p, apps_data_root().join("app-xyz"));
        assert!(p.ends_with("apps/app-xyz"));
    }

    #[test]
    fn workdir_follows_the_apps_own_team_not_the_active_one() {
        // The daemon serves one team at a time, but apps belong to the team
        // they were created in. Deriving from the active team put an app
        // created after a team switch under a different team's directory.
        let p = resolve_workdir("", "app-1", "team-b").unwrap();
        assert!(
            p.ends_with("teams/team-b/apps/app-1"),
            "got {}",
            p.display()
        );
    }

    #[test]
    fn an_existing_checkout_under_the_active_team_keeps_its_place() {
        // Apps seeded before the team id was honoured live under the active
        // team's root. Their path must not change underneath them — the agent
        // edits one directory and `deploy` builds whatever this function says.
        let tmp = tempfile::tempdir().unwrap();
        let team_root = tmp.path().join("teams/team-b/apps");
        let active_root = tmp.path().join("teams/team-a/apps");
        std::fs::create_dir_all(active_root.join("app-1")).unwrap();

        let p = resolve_workdir_in(&team_root, &active_root, "app-1");
        assert_eq!(p, active_root.join("app-1"));

        // An app with no checkout anywhere gets the new, team-correct path.
        let fresh = resolve_workdir_in(&team_root, &active_root, "app-2");
        assert_eq!(fresh, team_root.join("app-2"));
    }

    #[test]
    fn a_checkout_under_its_own_team_wins_over_a_stray_legacy_one() {
        let tmp = tempfile::tempdir().unwrap();
        let team_root = tmp.path().join("teams/team-b/apps");
        let active_root = tmp.path().join("teams/team-a/apps");
        std::fs::create_dir_all(team_root.join("app-1")).unwrap();
        std::fs::create_dir_all(active_root.join("app-1")).unwrap();

        assert_eq!(
            resolve_workdir_in(&team_root, &active_root, "app-1"),
            team_root.join("app-1"),
        );
    }

    #[test]
    fn seed_body_carries_git_user_identity() {
        let body: SeedAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1",
            "gitUserName": "Alice",
            "gitUserEmail": "alice@example.com"
        }))
        .unwrap();
        assert_eq!(body.git_user_name.as_deref(), Some("Alice"));
        assert_eq!(body.git_user_email.as_deref(), Some("alice@example.com"));
        let body: SeedAppBody =
            serde_json::from_value(serde_json::json!({"appId": "app-1"})).unwrap();
        assert!(body.git_user_name.is_none());
        assert!(body.git_user_email.is_none());
    }

    #[test]
    fn seed_body_carries_git_remote_and_deploy_key() {
        let body: SeedAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1",
            "gitRemoteUrl": "git@gitea.example.com:org/tc-app-app-1.git",
            "deployKeyPem": "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n"
        }))
        .unwrap();
        assert_eq!(
            body.git_remote_url.as_deref(),
            Some("git@gitea.example.com:org/tc-app-app-1.git")
        );
        assert!(body.deploy_key_pem.as_deref().unwrap().contains("OPENSSH"));
        let body: SeedAppBody =
            serde_json::from_value(serde_json::json!({"appId": "app-1"})).unwrap();
        assert!(body.git_remote_url.is_none());
        assert!(body.deploy_key_pem.is_none());
    }

    #[test]
    fn seed_body_carries_an_optional_git_remote() {
        let body: SeedAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1",
            "gitRemoteUrl": "https://github.com/owner/repo.git"
        }))
        .unwrap();
        assert_eq!(
            body.git_remote_url.as_deref(),
            Some("https://github.com/owner/repo.git")
        );
        let body: SeedAppBody =
            serde_json::from_value(serde_json::json!({"appId": "app-1"})).unwrap();
        assert!(body.git_remote_url.is_none());
    }

    #[test]
    fn apps_live_beside_state_not_inside_it() {
        // An app checkout is the user's own project, not daemon bookkeeping —
        // and the desktop opens it as an agent session's working directory.
        let root = apps_data_root();
        assert!(root.ends_with("apps"), "got {}", root.display());
        assert!(
            !root.to_string_lossy().contains("/state/"),
            "app root must not sit under state/: {}",
            root.display()
        );
    }

    #[test]
    fn legacy_state_apps_root_is_moved_not_copied() {
        // The deploy pipeline builds whatever is at the new path. Leaving the
        // old checkouts behind would ship the seed template forever, with the
        // user's real work sitting in a directory nothing reads.
        let tmp = tempfile::tempdir().unwrap();
        let legacy = tmp.path().join("state").join("apps");
        std::fs::create_dir_all(legacy.join("app-1")).unwrap();
        std::fs::write(legacy.join("app-1").join("index.html"), b"real work").unwrap();

        let dest = tmp.path().join("apps");
        migrate_legacy_apps_root_from(&legacy, &dest);

        assert!(!legacy.exists(), "legacy root must be gone, not duplicated");
        assert_eq!(
            std::fs::read_to_string(dest.join("app-1").join("index.html")).unwrap(),
            "real work",
        );
    }

    #[test]
    fn migration_leaves_both_alone_when_the_new_root_already_exists() {
        // Merging two app roots is not a decision this function can make, so
        // the legacy one stays put and stays recoverable.
        let tmp = tempfile::tempdir().unwrap();
        let legacy = tmp.path().join("state").join("apps");
        std::fs::create_dir_all(legacy.join("app-1")).unwrap();
        let dest = tmp.path().join("apps");
        std::fs::create_dir_all(dest.join("app-2")).unwrap();

        migrate_legacy_apps_root_from(&legacy, &dest);

        assert!(
            legacy.join("app-1").is_dir(),
            "legacy must survive untouched"
        );
        assert!(dest.join("app-2").is_dir());
        assert!(!dest.join("app-1").exists(), "nothing may be merged in");
    }

    #[test]
    fn build_body_deserializes_camel_case() {
        let body: BuildAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1",
            "teamId": "team-1",
            "gitCommitSha": "abc1234567890",
            "revision": "abc1234567890",
            "gitRemoteUrl": "git@gitea.example.com:org/repo.git",
            "deployKeyPem": "-----BEGIN OPENSSH PRIVATE KEY-----\n",
            "presignedPut": "https://oss/put?sig=x"
        }))
        .unwrap();
        assert_eq!(body.app_id, "app-1");
        assert_eq!(body.git_commit_sha, "abc1234567890");
        assert_eq!(body.presigned_put, "https://oss/put?sig=x");
        assert!(body.workdir.is_none());
    }

    #[test]
    fn build_body_may_omit_the_git_triple() {
        // An app imported from someone else's repo has no Gitea repo and no
        // deploy key; its build is of the workdir as it sits.
        let body: BuildAppBody = serde_json::from_value(serde_json::json!({
            "appId": "app-1",
            "teamId": "team-1",
            "revision": format!("sha256:{}", "a".repeat(64)),
            "presignedPut": "https://oss/put?sig=x"
        }))
        .unwrap();
        assert_eq!(body.git_commit_sha, "");
        assert_eq!(body.git_remote_url, "");
        assert_eq!(body.deploy_key_pem, "");
    }

    #[test]
    fn a_build_needs_exactly_one_destination() {
        // The rule `presignedPut`'s required-ness used to carry: a build with
        // nowhere to put its result is refused before anything is built. It
        // moved here when a container build, which has no upload, became a
        // second legitimate shape.
        let image = || ImagePushBody {
            reference: "registry.example.com/ns/app:sha".to_string(),
            registry: "registry.example.com".to_string(),
            username: "u".to_string(),
            password: "p".to_string(),
        };
        assert!(build_destination("", None).is_err());
        assert!(build_destination("  ", None).is_err());
        assert!(build_destination("https://oss/put", Some(image())).is_err());
        assert!(matches!(
            build_destination("https://oss/put", None),
            Ok(BuildDestination::Upload(url)) if url == "https://oss/put"
        ));
        assert!(matches!(
            build_destination("", Some(image())),
            Ok(BuildDestination::Push(_))
        ));
    }

    #[test]
    fn a_registry_handle_never_prints_its_password() {
        // It reaches the daemon in a request body and the body is logged on
        // some paths; the derive would put the password in the log.
        let rendered = format!(
            "{:?}",
            ImagePushBody {
                reference: "r/ns/app:sha".to_string(),
                registry: "r".to_string(),
                username: "u".to_string(),
                password: "s3cret".to_string(),
            }
        );
        assert!(!rendered.contains("s3cret"), "{rendered}");
        assert!(rendered.contains("redacted"), "{rendered}");
    }

    #[test]
    fn manifest_names_a_missing_checkout_rather_than_a_missing_manifest() {
        let dir = tempfile::tempdir().unwrap();
        assert!(require_local_checkout(dir.path()).is_ok());

        let missing = dir.path().join("app-1");
        let err = require_local_checkout(&missing).unwrap_err();
        assert!(matches!(err.code, ErrorCode::ValidationFailed));
        assert!(err.detail.starts_with(ERR_NO_LOCAL_CHECKOUT));
        assert!(err.detail.contains("app-1"));
    }

    #[test]
    fn map_build_error_marks_known_validation_failures() {
        let err = map_build_error(anyhow::anyhow!(crate::sync::app_git::ERR_PUSH_REJECTED));
        assert!(matches!(err.code, ErrorCode::ValidationFailed));
        let err = map_build_error(anyhow::anyhow!("mystery failure"));
        assert!(matches!(err.code, ErrorCode::Internal));
    }

    #[test]
    fn map_seed_error_marks_clone_failures_as_validation() {
        let err = map_seed_error(anyhow::anyhow!("git clone failed: repo not found"));
        assert!(matches!(err.code, ErrorCode::ValidationFailed));
    }

    #[test]
    fn map_seed_error_marks_a_clone_timeout_as_the_callers_problem() {
        // Not an internal fault: the machine is waiting on something — most
        // often a credential helper with nowhere to draw its window — and the
        // user is the only one who can do anything about it. A 500 sends them
        // to the logs instead.
        let err = map_seed_error(anyhow::anyhow!(
            "{}",
            crate::sync::app_clone::ERR_CLONE_TIMEOUT
        ));
        assert!(matches!(err.code, ErrorCode::ValidationFailed));
    }

    #[test]
    fn resolve_workdir_requires_app_id_when_workdir_omitted() {
        let err = resolve_workdir("", "  ", "").unwrap_err();
        let msg = format!("{err:?}");
        assert!(msg.contains("appId"), "unexpected error: {msg}");
    }

    #[test]
    fn resolve_workdir_prefers_override_over_derived_path() {
        let home = tempfile::tempdir().unwrap();
        let _guard = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        let custom = home.path().join("custom").join("app-1");
        crate::sync::app_workdir::set_override("team-a", "app-1", &custom).unwrap();

        let p = resolve_workdir("", "app-1", "team-a").unwrap();
        assert_eq!(p, custom);
    }
}
