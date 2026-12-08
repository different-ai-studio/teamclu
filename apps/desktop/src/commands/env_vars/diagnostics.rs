//! What the diagnostics panel reports about env storage: which team and
//! personal stores exist, and how many encrypted files each holds.

use serde::Serialize;
use std::path::Path;

/// Diagnostics for the team env-var sync chain, surfaced in the settings UI so
/// a member whose team variables aren't syncing can see *where* the chain is
/// broken. Contains no secret material — only presence/path booleans.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEnvDiagnostics {
    /// A non-empty team id was supplied by the caller.
    pub team_id_present: bool,
    /// The workspace's `team-knowledge` link — the one the daemon maintains
    /// (`apps/daemon/src/config/workspace_link.rs`). The old `teamclu-team`
    /// link is deliberately removed by the daemon now, so checking it reported
    /// every up-to-date workspace as "not linked".
    pub team_link_path: String,
    /// The team dir / link exists on disk.
    pub link_exists: bool,
    /// The team dir entry is a symlink (vs a real directory).
    pub link_is_symlink: bool,
    /// The symlink target path, when the entry is a symlink.
    pub link_target: Option<String>,
    /// The path is accessible following the link (a dangling symlink is false).
    pub target_accessible: bool,
    /// No link, but the team's synced knowledge dir exists in the global store.
    /// The daemon falls back to reading it directly when it cannot create a
    /// link (e.g. Windows without symlink/junction rights), so this is healthy.
    pub link_fallback: bool,
    /// Daemon cloud cache dir exists:
    /// `~/.amuxd/teams/<teamId>/cloud/_secrets`.
    pub secrets_dir_exists: bool,
    /// Count of `*.enc.json` files in the daemon cloud cache (authoritative
    /// after the Cloud API migration).
    pub secret_file_count: usize,
    /// Absolute path of the cloud `_secrets` cache (empty when team id missing).
    pub cloud_secrets_dir: String,
    /// Legacy workspace `teamclu-team/_secrets` still present from the
    /// git/OSS era. Informational only — cloud cache wins at runtime.
    pub legacy_secrets_dir_exists: bool,
    pub legacy_secret_file_count: usize,
    /// A local team secret is resolvable, so shared writes can be encrypted and
    /// existing secrets decrypted.
    pub secret_configured: bool,
}

/// Gather team env-var sync diagnostics for the given workspace/team.
///
/// The workspace is the explicit one when the daemon knows it, else the
/// daemon's default; only its `team-knowledge` link is inspected.
#[tauri::command]
pub async fn team_env_diagnostics(
    team_id: Option<String>,
    workspace_path: Option<String>,
) -> Result<TeamEnvDiagnostics, String> {
    let workspace_path = crate::commands::team::resolve_workspace_path(workspace_path).await?;
    Ok(collect_team_env_diagnostics(
        Path::new(&workspace_path),
        team_id.as_deref(),
    ))
}

/// Name of the workspace link to the team's synced knowledge
/// (`workspace_link::TEAM_KNOWLEDGE_LINK_NAME` in the daemon).
pub(crate) const TEAM_KNOWLEDGE_LINK_NAME: &str = "team-knowledge";

/// Shared by the settings card and the diagnostic bundle so the two can't drift.
pub(crate) fn collect_team_env_diagnostics(ws: &Path, team_id: Option<&str>) -> TeamEnvDiagnostics {
    let team_id_trimmed = team_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let link = ws.join(TEAM_KNOWLEDGE_LINK_NAME);
    let symlink_meta = std::fs::symlink_metadata(&link).ok();
    // Rust reports Windows junctions as symlinks too.
    let link_is_symlink = symlink_meta
        .as_ref()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    let link_target = if link_is_symlink {
        std::fs::read_link(&link)
            .ok()
            .map(|p| p.display().to_string())
    } else {
        None
    };
    // `metadata` follows symlinks: a dangling link yields Err → not accessible.
    let target_accessible = std::fs::metadata(&link).is_ok();
    let link_fallback = symlink_meta.is_none()
        && team_id_trimmed
            .as_deref()
            .map(|id| team_synced_knowledge_dir(id).is_dir())
            .unwrap_or(false);

    let (cloud_secrets_dir, secrets_dir_exists, secret_file_count) =
        team_cloud_secrets_diag(team_id_trimmed.as_deref());

    // Legacy git/OSS-era secrets lived under the old `teamclu-team` link.
    // Presence only — the workspace's `teamclu.json` is the daemon's to read.
    let legacy_secrets_dir = ws
        .join(crate::commands::TEAM_REPO_DIR)
        .join(crate::commands::shared_secrets::SECRETS_DIR);
    let legacy_secrets_dir_exists = legacy_secrets_dir.exists();
    let legacy_secret_file_count = count_enc_json_files(&legacy_secrets_dir);

    // The team key the desktop encrypts with: this machine's personal store.
    let secret_configured = team_id_trimmed
        .as_deref()
        .map(|id| crate::commands::team_secret_store::load_team_secret(id).is_ok())
        .unwrap_or(false);

    TeamEnvDiagnostics {
        team_id_present: team_id_trimmed.is_some(),
        team_link_path: link.display().to_string(),
        link_exists: symlink_meta.is_some(),
        link_is_symlink,
        link_target,
        target_accessible,
        link_fallback,
        secrets_dir_exists,
        secret_file_count,
        cloud_secrets_dir,
        legacy_secrets_dir_exists,
        legacy_secret_file_count,
        secret_configured,
    }
}

/// `<amuxd home>/teams/<teamId>/shared/team-sync/knowledge`.
fn team_synced_knowledge_dir(team_id: &str) -> std::path::PathBuf {
    crate::commands::amuxd_team_dir(team_id)
        .join("shared")
        .join("team-sync")
        .join("knowledge")
}

/// `~/.amuxd/teams/<teamId>/state/cloud/_secrets` presence + `*.enc.json` count.
pub(crate) fn team_cloud_secrets_diag(team_id: Option<&str>) -> (String, bool, usize) {
    let Some(team_id) = team_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return (String::new(), false, 0);
    };
    let dir = crate::commands::amuxd_team_state_dir(team_id)
        .join("cloud")
        .join(crate::commands::shared_secrets::SECRETS_DIR);
    let exists = dir.exists();
    let count = count_enc_json_files(&dir);
    (dir.display().to_string(), exists, count)
}

pub(crate) fn count_enc_json_files(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".enc.json"))
                .count()
        })
        .unwrap_or(0)
}

/// Diagnostics for the personal env-var store + workspace index alignment.
/// Contains no secret values — only paths, counts, and key-name mismatches.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalEnvDiagnostics {
    pub storage_dir: String,
    pub secrets_dir: String,
    pub master_key_exists: bool,
    pub blob_exists: bool,
    pub blob_readable: bool,
    pub blob_error: Option<String>,
    pub stored_var_count: usize,
    pub user_stored_var_count: usize,
    pub workspace_index_count: usize,
    /// Keys listed in the personal env index but absent from the encrypted blob.
    pub index_keys_missing_from_blob: Vec<String>,
    /// Keys in the blob but not listed in the personal env index (non-system).
    pub blob_keys_missing_from_index: Vec<String>,
    /// Personal keys that exist in the host OS env and would override opencode serve spawn.
    pub host_shadowed_keys: Vec<String>,
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn checks_team_knowledge_link_not_legacy_teamclu_team() {
        let ws = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(target.path(), ws.path().join(TEAM_KNOWLEDGE_LINK_NAME))
            .unwrap();

        let diag = collect_team_env_diagnostics(ws.path(), None);
        assert!(diag.team_link_path.ends_with(TEAM_KNOWLEDGE_LINK_NAME));
        assert!(diag.link_exists);
        assert!(diag.link_is_symlink);
        assert!(diag.target_accessible);
        assert!(!diag.link_fallback);
    }

    #[test]
    fn missing_link_without_team_is_not_a_fallback() {
        let ws = tempfile::tempdir().unwrap();
        let diag = collect_team_env_diagnostics(ws.path(), None);
        assert!(!diag.link_exists);
        assert!(!diag.link_fallback);
    }
}
