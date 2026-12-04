//! The desktop's only source of workspace paths: amuxd.
//!
//! The daemon owns workspaces — registration, the agent's default, the list of
//! folders that exist on this machine (`GET /v1/workspaces`). The desktop keeps
//! none of that state. It used to: a window ↔ folder registry, a "current
//! workspace" fallback, a `~/<app>` default it created on disk, and reads of
//! each folder's `teamclu.json`. Every one of those could disagree with the
//! daemon, and when they did the desktop acted on a folder the daemon did not
//! know (#1579: a teammate's path stuck in this client and every new session
//! was refused with WORKSPACE_PATH_UNAVAILABLE).
//!
//! What is left is two questions this module answers by asking the daemon:
//!
//! - [`resolve`]: which workspace does a config call address? The explicit
//!   path when the daemon knows it, else the daemon's default.
//! - [`ensure_known_root`]: may a file command read under this root? Only a
//!   daemon workspace (or a folder inside one), or the amuxd home — which the
//!   webview's fs scope already grants statically and which holds the team's
//!   synced knowledge and documents.
//!
//! The daemon's list is cached briefly and refetched once on a miss, so a
//! workspace registered a moment ago is accepted without waiting for the TTL.

use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::daemon_client::{self as daemon, wire, RequestSpec, NO_BODY};

pub const WORKSPACE_READ: &[&str] = &["workspace:read"];
pub const WORKSPACE_WRITE: &[&str] = &["workspace:write"];

/// How long a fetched list is trusted before a hit triggers a refetch.
const LIST_TTL: Duration = Duration::from_secs(30);

struct CachedList {
    fetched_at: Instant,
    paths: Vec<String>,
}

static KNOWN: Mutex<Option<CachedList>> = Mutex::new(None);

/// base64url (no padding) of the absolute path — the `:id` segment of every
/// `/v1/workspaces/:id/*` route (`workspace_control::decode_workspace_path`).
pub fn encode_id(path: &str) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(path)
}

/// `GET /v1/workspaces` — this agent's workspaces that exist on this machine.
pub async fn list() -> Result<Vec<wire::WorkspaceRecord>, String> {
    let endpoint = daemon::discover()?;
    let listed: wire::ListWorkspacesResponse = daemon::call(
        &endpoint,
        RequestSpec::get("/v1/workspaces", WORKSPACE_READ),
        NO_BODY,
    )
    .await?;
    remember(listed.workspaces.iter().map(|w| w.path.clone()).collect());
    Ok(listed.workspaces)
}

/// `GET /v1/agent/default-workspace` — the daemon's default worktree, if any.
pub async fn default_path() -> Result<Option<String>, String> {
    let endpoint = daemon::discover()?;
    let resp: wire::DefaultWorkspaceResponse = daemon::call(
        &endpoint,
        RequestSpec::get("/v1/agent/default-workspace", WORKSPACE_READ),
        NO_BODY,
    )
    .await?;
    Ok(resp.path.filter(|p| !p.trim().is_empty()))
}

/// `POST /v1/workspaces/ensure-default` — the daemon's default workspace,
/// created and registered by the daemon if it has none yet.
pub async fn ensure_default() -> Result<wire::WorkspaceRecord, String> {
    let endpoint = daemon::discover()?;
    let record: wire::WorkspaceRecord = daemon::call(
        &endpoint,
        RequestSpec::post("/v1/workspaces/ensure-default", WORKSPACE_WRITE),
        NO_BODY,
    )
    .await?;
    forget();
    Ok(record)
}

fn remember(paths: Vec<String>) {
    if let Ok(mut slot) = KNOWN.lock() {
        *slot = Some(CachedList {
            fetched_at: Instant::now(),
            paths,
        });
    }
}

/// Drop the cached list — the daemon's registry changed under us.
pub fn forget() {
    if let Ok(mut slot) = KNOWN.lock() {
        *slot = None;
    }
}

fn cached_paths(max_age: Duration) -> Option<Vec<String>> {
    let slot = KNOWN.lock().ok()?;
    let cached = slot.as_ref()?;
    (cached.fetched_at.elapsed() <= max_age).then(|| cached.paths.clone())
}

/// Lexical normalization: absolute, `.`/`..` folded, no trailing separator.
fn lexical(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
}

/// Both spellings of a path worth comparing: as given, and as the filesystem
/// resolves it (the daemon canonicalizes on registration, the frontend does not).
fn spellings(path: &Path) -> Vec<PathBuf> {
    let mut out = Vec::with_capacity(2);
    if let Some(lex) = lexical(path) {
        out.push(lex);
    }
    if let Ok(canon) = std::fs::canonicalize(path) {
        let canon = strip_verbatim(canon);
        if !out.contains(&canon) {
            out.push(canon);
        }
    }
    out
}

/// `\\?\C:\x` → `C:\x`, so a canonicalized Windows path compares with a plain one.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return PathBuf::from(rest.to_string());
            }
        }
    }
    path
}

/// Whether `candidate` is one of `roots` or inside one, under any spelling.
pub(crate) fn is_within_any(candidate: &Path, roots: &[PathBuf]) -> bool {
    let candidates = spellings(candidate);
    roots.iter().any(|root| {
        spellings(root)
            .iter()
            .any(|r| candidates.iter().any(|c| c.starts_with(r)))
    })
}

/// Whether the daemon's list (fetched now if the cache is cold or misses)
/// contains `path` or a workspace that `path` is inside.
async fn daemon_knows(path: &Path) -> Result<bool, String> {
    if let Some(paths) = cached_paths(LIST_TTL) {
        if is_within_any(path, &to_paths(&paths)) {
            return Ok(true);
        }
    }
    match list().await {
        Ok(rows) => {
            let mut roots: Vec<PathBuf> = rows.iter().map(|w| PathBuf::from(&w.path)).collect();
            if let Ok(Some(default)) = default_path().await {
                roots.push(PathBuf::from(default));
            }
            Ok(is_within_any(path, &roots))
        }
        // Daemon briefly unreachable (restart): fall back to the last list we
        // had, however old — it was the daemon's answer, not ours.
        Err(e) => match cached_paths(Duration::MAX) {
            Some(paths) => Ok(is_within_any(path, &to_paths(&paths))),
            None => Err(e),
        },
    }
}

fn to_paths(paths: &[String]) -> Vec<PathBuf> {
    paths.iter().map(PathBuf::from).collect()
}

/// Reject a root the daemon does not own.
///
/// Accepted: a daemon workspace or a folder inside one; anything under the
/// brand's amuxd home (team knowledge/documents, app checkouts — already a
/// fixed fs-scope root, so this grants nothing new).
pub async fn ensure_known_root(root: &str) -> Result<PathBuf, String> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return Err("workspace path is empty".to_string());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(format!("workspace path must be absolute: {trimmed}"));
    }
    if is_within_any(&path, &[crate::commands::amuxd_home_dir()]) {
        return Ok(path);
    }
    if daemon_knows(&path).await? {
        return Ok(path);
    }
    Err(format!(
        "WORKSPACE_NOT_REGISTERED: {trimmed} is not a workspace of this machine's agent"
    ))
}

/// The workspace a config call addresses: `explicit` when the daemon knows it,
/// otherwise the daemon's default workspace.
pub async fn resolve(explicit: Option<String>) -> Result<String, String> {
    if let Some(path) = explicit
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
    {
        if !daemon_knows(Path::new(&path)).await? {
            return Err(format!(
                "WORKSPACE_NOT_REGISTERED: {path} is not a workspace of this machine's agent"
            ));
        }
        return Ok(path);
    }
    default_path()
        .await?
        .ok_or_else(|| "No workspace: the local agent has no default workspace yet".to_string())
}

// ─── per-workspace settings (daemon-owned) ──────────────────────────────────

/// `GET/PUT /v1/workspaces/:id/instructions`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct InstructionsBody {
    #[serde(default)]
    pub prompt: String,
}

/// `GET/PUT /v1/workspaces/:id/shortcuts`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ShortcutsBody {
    #[serde(default)]
    pub shortcuts: Vec<serde_json::Value>,
}

pub async fn get_instructions(workspace: &str) -> Result<String, String> {
    let route = format!("/v1/workspaces/{}/instructions", encode_id(workspace));
    let body: InstructionsBody =
        daemon::call_discovered(RequestSpec::get(&route, WORKSPACE_READ), NO_BODY).await?;
    Ok(body.prompt)
}

pub async fn put_instructions(workspace: &str, prompt: String) -> Result<(), String> {
    let route = format!("/v1/workspaces/{}/instructions", encode_id(workspace));
    daemon::call_unit_discovered(
        RequestSpec::put(&route, WORKSPACE_WRITE),
        Some(&InstructionsBody { prompt }),
    )
    .await
    .map_err(Into::into)
}

pub async fn get_shortcuts(workspace: &str) -> Result<Vec<serde_json::Value>, String> {
    let route = format!("/v1/workspaces/{}/shortcuts", encode_id(workspace));
    let body: ShortcutsBody =
        daemon::call_discovered(RequestSpec::get(&route, WORKSPACE_READ), NO_BODY).await?;
    Ok(body.shortcuts)
}

pub async fn put_shortcuts(
    workspace: &str,
    shortcuts: Vec<serde_json::Value>,
) -> Result<(), String> {
    let route = format!("/v1/workspaces/{}/shortcuts", encode_id(workspace));
    daemon::call_unit_discovered(
        RequestSpec::put(&route, WORKSPACE_WRITE),
        Some(&ShortcutsBody { shortcuts }),
    )
    .await
    .map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_id_matches_the_daemon_alphabet() {
        assert_eq!(encode_id("/Users/a/ws"), "L1VzZXJzL2Evd3M");
        assert!(!encode_id("/a?b>c").contains(['+', '/', '=']));
    }

    #[test]
    fn a_root_inside_a_workspace_is_within_it() {
        let ws = tempfile::tempdir().unwrap();
        let sub = ws.path().join("src");
        std::fs::create_dir_all(&sub).unwrap();
        let roots = vec![ws.path().to_path_buf()];
        assert!(is_within_any(ws.path(), &roots));
        assert!(is_within_any(&sub, &roots));
        assert!(is_within_any(&sub.join("missing/../"), &roots));
    }

    #[test]
    fn a_sibling_or_parent_is_not_within() {
        let parent = tempfile::tempdir().unwrap();
        let ws = parent.path().join("ws");
        let other = parent.path().join("ws-other");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let roots = vec![ws.clone()];
        assert!(
            !is_within_any(&other, &roots),
            "prefix match is by component"
        );
        assert!(!is_within_any(parent.path(), &roots));
        assert!(!is_within_any(&ws.join("../ws-other"), &roots));
        assert!(!is_within_any(Path::new("relative"), &roots));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_spelling_of_a_workspace_is_within_it() {
        let parent = tempfile::tempdir().unwrap();
        let real = parent.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = parent.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        // The daemon registered the canonical path; the frontend asks with the link.
        let roots = vec![std::fs::canonicalize(&real).unwrap()];
        assert!(is_within_any(&link, &roots));
    }
}
