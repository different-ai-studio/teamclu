// Re-export for backward compat (other modules use `crate::commands::team::TEAM_REPO_DIR`)
pub use super::TEAM_REPO_DIR;

/// The workspace a config command addresses — see
/// [`crate::commands::daemon_workspaces::resolve`]. The desktop keeps no
/// workspace of its own: an explicit path must be one the daemon knows, and no
/// path means the daemon's default workspace.
pub async fn resolve_workspace_path(workspace_path: Option<String>) -> Result<String, String> {
    super::daemon_workspaces::resolve(workspace_path).await
}
