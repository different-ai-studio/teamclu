//! `GET /v1/acp/status` — active local runtime (`pi` or `acp`), configured ACP
//! preset/command, binary check, live ACP capabilities/tier, and built-in
//! presets for the Settings UI.

use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;

use super::auth::{require_scope, Principal};
use super::errors::HttpError;
use super::state::HttpState;

#[derive(Debug, Deserialize)]
pub struct AcpStatusQuery {
    #[serde(default, rename = "workspaceId")]
    workspace_id: Option<String>,
    #[serde(default)]
    refresh: bool,
}

async fn resolve_cwd(state: &HttpState, workspace_id: Option<&str>) -> Option<std::path::PathBuf> {
    if let Some(id) = workspace_id.filter(|id| !id.trim().is_empty()) {
        if let Ok(path) = crate::config::workspace_control::decode_workspace_path(id) {
            if path.is_dir() {
                return Some(path);
            }
        }
    }
    if let Some(backend) = state.backend.as_ref() {
        let resolver = crate::config::WorkspaceResolver::new(backend.clone());
        let actor_id = backend.actor_id().to_string();
        let team_id = backend.team_id().to_string();
        let team_id = (!team_id.trim().is_empty()).then_some(team_id.as_str());
        if let Some(path) =
            crate::config::resolve_default_workspace_path(backend, &resolver, team_id, &actor_id)
                .await
        {
            let path = std::path::PathBuf::from(path);
            if path.is_dir() {
                return Some(path);
            }
        }
    }
    None
}

/// `GET /v1/acp/status`
pub async fn get_status(
    principal: Principal,
    State(state): State<HttpState>,
    Query(query): Query<AcpStatusQuery>,
) -> Result<Json<serde_json::Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let Some(supervisor) = state.runtime_supervisor.as_ref() else {
        return Ok(Json(crate::runtime::acp_stdio::pi_status_json()));
    };
    let cwd = resolve_cwd(&state, query.workspace_id.as_deref()).await;
    let payload = supervisor
        .acp_status(cwd.as_deref(), query.refresh)
        .await
        .map_err(HttpError::runtime_unavailable)?;
    Ok(Json(payload))
}
