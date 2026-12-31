//! Extracted from `server.rs` — methods of `DaemonServer` grouped by concern.
//! See `server.rs` for the struct definition and core lifecycle.

use super::*;

/// How long a completed workspace add suppresses re-running its side effects
/// for the same (path, team, cloud row). The desktop registers the same
/// workspace several times while it starts (onboarding check, workspace
/// switch, file-tree mount), and on a Windows box each round re-linked the
/// team dir, re-prepared skills, re-prewarmed pi and kicked another full team
/// sync — four times in 13 seconds. Long enough to absorb a startup burst,
/// short enough that a user re-adding a workspace minutes later still gets a
/// full refresh.
pub(super) const RECENT_WORKSPACE_ADD_TTL: Duration = Duration::from_secs(120);

/// One completed workspace add; see [`RECENT_WORKSPACE_ADD_TTL`].
#[derive(Debug, Clone)]
pub(crate) struct RecentWorkspaceAdd {
    workspace_id: String,
    team_id: String,
    at: Instant,
}

impl RecentWorkspaceAdd {
    /// True when an add of the same path that just resolved to
    /// `workspace_id` under `team_id` can skip the side effects.
    fn covers(&self, workspace_id: &str, team_id: &str, now: Instant) -> bool {
        self.workspace_id == workspace_id
            && self.team_id == team_id
            && now.saturating_duration_since(self.at) < RECENT_WORKSPACE_ADD_TTL
    }
}

impl DaemonServer {
    pub(crate) async fn handle_fetch_peers(
        &self,
        request: &crate::proto::teamclu::RpcRequest,
    ) -> crate::proto::teamclu::RpcResponse {
        use crate::proto::teamclu::{rpc_response, FetchPeersResult, RpcResponse};

        // The members.toml peer handshake is gone, so no peer ever registers;
        // iOS still asks, and gets the same empty list it always got.
        let peers = Vec::new();
        RpcResponse {
            request_id: request.request_id.clone(),
            success: true,
            error: String::new(),
            requester_client_id: request.requester_client_id.clone(),
            requester_actor_id: request.requester_actor_id.clone(),
            result: Some(rpc_response::Result::FetchPeersResult(FetchPeersResult {
                peers,
            })),
        }
    }

    pub(crate) async fn handle_fetch_workspaces(
        &self,
        request: &crate::proto::teamclu::RpcRequest,
    ) -> crate::proto::teamclu::RpcResponse {
        use crate::proto::teamclu::{rpc_response, FetchWorkspacesResult, RpcResponse};

        let workspaces = self.cloud_workspace_list().await;
        RpcResponse {
            request_id: request.request_id.clone(),
            success: true,
            error: String::new(),
            requester_client_id: request.requester_client_id.clone(),
            requester_actor_id: request.requester_actor_id.clone(),
            result: Some(rpc_response::Result::FetchWorkspacesResult(
                FetchWorkspacesResult { workspaces },
            )),
        }
    }

    /// Cloud-sourced workspace enumeration (`amux.workspaces` is the sole
    /// source of truth — no more local `WorkspaceStore`/`workspaces.toml`).
    /// Lists this daemon's team's workspaces and filters to rows that
    /// resolve to a linkable, on-disk path on *this* machine.
    pub(crate) async fn cloud_workspace_list(&self) -> Vec<amux::WorkspaceInfo> {
        let team_id = self.backend.team_id();
        if team_id.trim().is_empty() {
            return Vec::new();
        }
        let rows = match self
            .backend
            .get_workspaces_by_agent(team_id, self.backend.actor_id())
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                warn!(
                    team_id,
                    "cloud_workspace_list: get_workspaces_by_agent failed: {e}"
                );
                return Vec::new();
            }
        };
        rows.into_iter()
            .filter_map(|row| {
                let (path, display_name) =
                    crate::config::workspace_path::listable_local_workspace(&row)?;
                Some(amux::WorkspaceInfo {
                    workspace_id: row.id,
                    path,
                    display_name,
                })
            })
            .collect()
    }

    /// Applies a workspace add. Returns (success, error_text, resulting_workspace_if_any).
    /// Caller publishes any collab event or Notify hint.
    ///
    /// `amux.workspaces` is the sole source of truth — no more local
    /// `WorkspaceStore`/`workspaces.toml` mirror. This upserts directly via
    /// `backend.upsert_workspace`, which dedups server-side by `(team_id,
    /// path)`, so repeated adds of the same path never mint a second UUID.
    /// The returned cloud row's id is the workspace id handed back to callers.
    ///
    /// Deprecated: workspaces are now created via Cloud API `POST /v1/workspaces`.
    /// This RPC handler is retained for backward wire-compat only.
    pub(crate) async fn apply_add_workspace(
        &mut self,
        add: &amux::AddWorkspace,
    ) -> (bool, String, Option<amux::WorkspaceInfo>) {
        if !is_linkable_workspace_path(&add.path) {
            return (
                false,
                format!(
                    "workspace path must not be inside the daemon config directory (~/.amuxd): {}",
                    add.path
                ),
                None,
            );
        }
        let p = Path::new(&add.path);
        if !p.is_dir() {
            return (
                false,
                format!("path is not a directory: {}", add.path),
                None,
            );
        }
        // `dunce`, not `Path::canonicalize`: on Windows the std version returns
        // a verbatim path (`\\?\D:\proj`). That string is what goes to the
        // cloud, and FC's path normalization turns it into `/?/D:/proj` — a
        // path that exists nowhere, so every runtime on the workspace then
        // fails with WORKSPACE_PATH_UNAVAILABLE. dunce drops the prefix
        // whenever the plain form means the same file; elsewhere it is
        // `canonicalize`.
        let canonical = match dunce::canonicalize(p) {
            Ok(c) => c,
            Err(e) => return (false, format!("canonicalize {}: {}", add.path, e), None),
        };
        let canonical_str = canonical.to_string_lossy().to_string();
        let display_name = canonical
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| canonical_str.clone());

        let team_id = self.backend.team_id();
        let row = WorkspaceUpsert {
            team_id,
            agent_id: self.backend.actor_id(),
            name: &display_name,
            path: Some(canonical_str.as_str()),
            archived: false,
            cloud_id: None,
        };
        let remote = match self.backend.upsert_workspace(&row).await {
            Ok(remote) => remote,
            Err(e) => {
                warn!(path = %canonical_str, "workspace cloud upsert failed: {}", e);
                return (false, e.to_string(), None);
            }
        };
        self.workspace_resolver.invalidate_all().await;

        // The upsert above always runs: it is the source of truth, it
        // un-archives a row archived elsewhere, and it yields the id. What
        // follows is local, idempotent but costly — skip it when this exact
        // add (same path, team and cloud row) completed moments ago. The
        // daemon's message pump runs adds one at a time, so a burst of
        // concurrent registrations collapses into one full pass here.
        let now = Instant::now();
        self.recent_workspace_adds
            .retain(|_, add| now.saturating_duration_since(add.at) < RECENT_WORKSPACE_ADD_TTL);
        if self
            .recent_workspace_adds
            .get(&canonical_str)
            .is_some_and(|recent| recent.covers(&remote.id, team_id, now))
        {
            debug!(
                workspace_id = %remote.id,
                path = %canonical_str,
                "workspace add repeated within TTL; skipping link/sync/prepare/prewarm"
            );
            let info = amux::WorkspaceInfo {
                workspace_id: remote.id,
                path: canonical_str,
                display_name,
            };
            return (true, String::new(), Some(info));
        }

        // First-time setup the desktop used to do from `setWorkspace` before
        // the daemon owned workspaces (ADR-0017): starter AGENTS.md/CLAUDE.md
        // in a nearly empty folder (never overwriting), the meta dir in
        // `.gitignore`, and any cron jobs the desktop's old scheduler kept in
        // this folder. All idempotent and best-effort.
        if let Err(e) =
            crate::config::workspace_settings::seed_default_instructions(&canonical, None)
        {
            warn!(path = %canonical_str, error = %e, "seeding workspace instructions failed");
        }
        if let Err(e) = crate::config::workspace_settings::ensure_gitignore_entries(&canonical) {
            warn!(path = %canonical_str, error = %e, "ensuring workspace .gitignore failed");
        }
        {
            let cron = self.cron_service.clone();
            let ws = canonical.clone();
            tokio::spawn(async move { cron.import_legacy_workspace(&ws).await });
        }

        // Promote to the agent's cloud default when none is set yet — mirrors
        // the old "first workspace ever added / no local default" heuristic
        // now that the cloud `agents.default_workspace_id` is the only copy.
        // An archived default is still "set" there but nothing runs in it, so
        // it counts as none. The resolver's cache was dropped above.
        let default_id = self
            .backend
            .get_agent_defaults(self.backend.actor_id())
            .await
            .ok()
            .and_then(|d| d.default_workspace_id);
        let has_default = match default_id {
            Some(id) => !self
                .workspace_resolver
                .resolve(&id)
                .await
                .is_ok_and(|default| default.archived),
            None => false,
        };
        if !has_default {
            if let Err(e) = self.backend.set_agent_default_workspace(&remote.id).await {
                warn!(
                    workspace_id = %remote.id,
                    path = %canonical_str,
                    "workspace default update failed: {}",
                    e
                );
            } else {
                info!(
                    workspace_id = %remote.id,
                    path = %canonical_str,
                    "workspace default set"
                );
            }
        }

        // On-demand link: a workspace bound to a team must materialize the
        // global dir + symlink now, not wait for the next daemon restart.
        if !team_id.trim().is_empty() {
            crate::team_link::materialize_team_link(team_id, &canonical_str);
            // Pull the team's shared tree now instead of waiting for the timer's
            // next tick, so the team dirs (knowledge/, .mcp/) are there by the
            // time the user looks. Fire-and-forget so registration stays
            // responsive; failures (e.g. team secret not delivered yet) are
            // logged and left to the timer / secret self-heal.
            if crate::config::DaemonConfig::team_share_auto_sync_enabled_from_disk() {
                let dispatcher = self.sync_dispatcher.clone();
                let team = team_id.to_string();
                tokio::spawn(async move {
                    let status = dispatcher
                        .sync_team(&team, crate::sync::dispatch::SyncOptions::default())
                        .await;
                    match status.last_error {
                        Some(err) => warn!(
                            team_id = %team,
                            error = %err,
                            "initial team sync after workspace add failed (will retry via timer/self-heal)"
                        ),
                        None if status.skipped => {
                            tracing::debug!(
                                team_id = %team,
                                "initial team sync skipped (team_share.auto_sync disabled)"
                            );
                        }
                        None => {
                            info!(team_id = %team, "initial team sync after workspace add complete")
                        }
                    }
                });
            }
        }
        if let Some(registry) = self.refresh_watch_registry.as_ref() {
            let watch_team_id = if remote.team_id.trim().is_empty() {
                team_id
            } else {
                remote.team_id.as_str()
            };
            registry
                .upsert_workspace(
                    crate::runtime::refresh::refresh_watch::WatchedWorkspace::new(
                        remote.id.clone(),
                        canonical.clone(),
                        Some(watch_team_id),
                    ),
                )
                .await;
        }
        info!(workspace_id = %remote.id, path = %canonical_str, "workspace added");
        if let Err(e) = crate::runtime::supervisor::prepare_workspace(&canonical) {
            warn!(
                path = %canonical_str,
                error = %e,
                "prepare_workspace after workspace add failed"
            );
        }
        // Warm an ACP host for this workspace's real env now, so the user's
        // first session here skips the 20s+ cold spawn. On a fresh install the
        // boot-time prewarm had no workspace to target; this covers the
        // just-created workspace. Fire-and-forget inside.
        self.kick_prewarm_for_workspace(&canonical_str, &remote.id)
            .await;
        self.recent_workspace_adds.insert(
            canonical_str.clone(),
            RecentWorkspaceAdd {
                workspace_id: remote.id.clone(),
                team_id: team_id.to_string(),
                at: Instant::now(),
            },
        );
        let info = amux::WorkspaceInfo {
            workspace_id: remote.id,
            path: canonical_str,
            display_name,
        };
        (true, String::new(), Some(info))
    }

    /// Register a workspace from the HTTP control plane (`POST /v1/workspaces`).
    /// Wraps `apply_add_workspace` (cloud upsert + default + team link, all
    /// idempotent — no local registry write) and publishes the same
    /// `workspaces.changed` notify as the MQTT/RPC path. Returns a JSON line
    /// for the reply channel.
    pub(crate) async fn handle_add_workspace_sock(&mut self, path: &str) -> String {
        let amux_add = amux::AddWorkspace {
            path: path.to_string(),
        };
        let (accepted, error, workspace) = self.apply_add_workspace(&amux_add).await;
        if accepted {
            let publisher = Publisher::new_from_handle(self.publisher_handle.clone(), &self.topics);
            let _ = publisher.publish_notify("workspaces.changed", "").await;
            serde_json::json!({
                "ok": true,
                "result": workspace.map(|w| serde_json::json!({
                    "workspace_id": w.workspace_id,
                    "path": w.path,
                    "display_name": w.display_name,
                })),
            })
            .to_string()
        } else {
            serde_json::json!({ "ok": false, "error": error }).to_string()
        }
    }

    /// Applies a workspace remove. Returns (success, error_text).
    ///
    /// Deprecated no-op: with `amux.workspaces` as the sole source of truth
    /// there is no local registry entry to drop, and the backend trait has
    /// no delete/archive-by-id call whose semantics are safe to invent here
    /// (`Backend::upsert_workspace` would require re-supplying `name`/`path`
    /// to avoid nulling them out on archive — data this caller doesn't have).
    /// No RPC/HTTP/UI client currently calls `RemoveWorkspace` in anger; this
    /// keeps the wire contract answering (`accepted: true`, matching the old
    /// "already removed" success shape) without silently corrupting a row.
    /// A real archive/delete needs its own `Backend` method + FC endpoint.
    pub(crate) async fn apply_remove_workspace(
        &mut self,
        remove: &amux::RemoveWorkspace,
    ) -> (bool, String) {
        warn!(
            workspace_id = %remove.workspace_id,
            "apply_remove_workspace: no-op (WorkspaceStore removed; cloud archive not yet implemented)"
        );
        (true, String::new())
    }

    pub(crate) async fn handle_add_workspace(
        &mut self,
        request: &crate::proto::teamclu::RpcRequest,
        add: &crate::proto::teamclu::AddWorkspaceRequest,
    ) -> crate::proto::teamclu::RpcResponse {
        use crate::proto::teamclu::{rpc_response, AddWorkspaceResult, RpcResponse};

        let amux_add = amux::AddWorkspace {
            path: add.path.clone(),
        };
        let (accepted, error, workspace) = self.apply_add_workspace(&amux_add).await;

        if accepted {
            let publisher = Publisher::new_from_handle(self.publisher_handle.clone(), &self.topics);
            let _ = publisher.publish_notify("workspaces.changed", "").await;
        }

        RpcResponse {
            request_id: request.request_id.clone(),
            success: accepted,
            error: error.clone(),
            requester_client_id: request.requester_client_id.clone(),
            requester_actor_id: request.requester_actor_id.clone(),
            result: Some(rpc_response::Result::AddWorkspaceResult(
                AddWorkspaceResult {
                    accepted,
                    error,
                    workspace,
                },
            )),
        }
    }

    pub(crate) async fn handle_remove_workspace(
        &mut self,
        request: &crate::proto::teamclu::RpcRequest,
        remove: &crate::proto::teamclu::RemoveWorkspaceRequest,
    ) -> crate::proto::teamclu::RpcResponse {
        use crate::proto::teamclu::{rpc_response, RemoveWorkspaceResult, RpcResponse};

        let amux_remove = amux::RemoveWorkspace {
            workspace_id: remove.workspace_id.clone(),
        };
        let (accepted, error) = self.apply_remove_workspace(&amux_remove).await;

        if accepted {
            let publisher = Publisher::new_from_handle(self.publisher_handle.clone(), &self.topics);
            let _ = publisher.publish_notify("workspaces.changed", "").await;
        }

        RpcResponse {
            request_id: request.request_id.clone(),
            success: accepted,
            error: error.clone(),
            requester_client_id: request.requester_client_id.clone(),
            requester_actor_id: request.requester_actor_id.clone(),
            result: Some(rpc_response::Result::RemoveWorkspaceResult(
                RemoveWorkspaceResult { accepted, error },
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::server::tests::{seed_startup_workspace_sync, test_server_with_cloud_api};

    #[test]
    fn recent_add_covers_only_same_row_team_and_ttl() {
        let now = Instant::now();
        let recent = RecentWorkspaceAdd {
            workspace_id: "ws-1".into(),
            team_id: "team-a".into(),
            at: now,
        };
        assert!(recent.covers("ws-1", "team-a", now));
        // Re-claimed into another team, or the path now maps to another row.
        assert!(!recent.covers("ws-1", "team-b", now));
        assert!(!recent.covers("ws-2", "team-a", now));
        // Past the TTL a re-add does the full pass again.
        assert!(!recent.covers("ws-1", "team-a", now + RECENT_WORKSPACE_ADD_TTL));
    }

    /// A startup burst of registrations for one workspace must run the
    /// side effects once: the second add still upserts the cloud row but
    /// does not re-register the refresh watch (stand-in for link / sync /
    /// prepare / prewarm, which sit in the same skipped block).
    #[tokio::test]
    async fn repeated_add_within_ttl_skips_side_effects_but_still_upserts() {
        let mock = Arc::new(crate::backend::mock::MockBackend::with_identity(
            "team-test",
            "agent-actor",
        ));
        let mut ts = test_server_with_cloud_api(mock.clone());
        let registry =
            crate::runtime::refresh::refresh_watch::RefreshWatchRegistry::new(Vec::new());
        ts.server.refresh_watch_registry = Some(registry.clone());
        let tmp = tempfile::tempdir().unwrap();
        let workspace_dir = tmp.path().join("burst");
        std::fs::create_dir_all(&workspace_dir).unwrap();
        seed_startup_workspace_sync(&mock, "burst", "remote-burst");
        let canonical = dunce::canonicalize(&workspace_dir).unwrap();
        let add = amux::AddWorkspace {
            path: workspace_dir.to_string_lossy().to_string(),
        };

        let (ok, err, first) = ts.server.apply_add_workspace(&add).await;
        assert!(ok, "first add failed: {err}");
        assert_eq!(registry.workspace_paths().await, vec![canonical.clone()]);

        registry.remove_workspace_path(&canonical).await;
        let (ok, err, second) = ts.server.apply_add_workspace(&add).await;
        assert!(ok, "second add failed: {err}");
        assert_eq!(
            first.unwrap().workspace_id,
            second.unwrap().workspace_id,
            "repeat add must still answer with the cloud row"
        );
        assert_eq!(mock.state().upserted_workspaces.len(), 2);
        assert!(
            registry.workspace_paths().await.is_empty(),
            "side effects re-ran for a repeat add inside the TTL"
        );

        // Once the entry ages out, the next add does the full pass again.
        for recent in ts.server.recent_workspace_adds.values_mut() {
            recent.at = Instant::now() - RECENT_WORKSPACE_ADD_TTL;
        }
        let (ok, err, _) = ts.server.apply_add_workspace(&add).await;
        assert!(ok, "third add failed: {err}");
        assert_eq!(registry.workspace_paths().await, vec![canonical]);
    }
}
