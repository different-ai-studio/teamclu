//! Desktop HTTP for the session→knowledge review inbox.
//!
//! Same handlers as the control-socket `cmd: knowledge` actions (`propose`,
//! `inbox_*`, `publish`). The review tab talks HTTP; the session agent, once
//! wired, still uses the socket / MCP tool. Neither path writes the vault or
//! the documents library until `publish`.

use axum::{extract::Path, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::config::global_team_store::sync_content_root;
use crate::config::layout;
use crate::knowledge::inbox;
use crate::sync::oss::state::LocalSyncState;

use super::auth::{require_scope, Principal};
use super::errors::{ErrorCode, HttpError};

fn active_team_id() -> Result<String, HttpError> {
    let team_id = layout::active_team();
    if team_id == layout::UNCLAIMED_TEAM {
        return Err(HttpError::validation(
            "daemon is not onboarded to a team; knowledge inbox is team-scoped",
        ));
    }
    Ok(team_id)
}

fn vault_root(team_id: &str) -> std::path::PathBuf {
    sync_content_root(team_id).join("knowledge")
}

fn map_inbox_error(code: &str, message: &str) -> HttpError {
    match code {
        "not_found" => HttpError::not_found(message.to_string()),
        "already_exists" | "not_downloaded" => HttpError::new(ErrorCode::Conflict, message.to_string()),
        "no_team" | "not_pending" | "invalid_id" | "invalid_path" | "invalid_content"
        | "corrupt" | "wiki_read_only" => HttpError::validation(message.to_string()),
        _ => HttpError::internal(message.to_string()),
    }
}

fn inbox_reply(raw: String) -> Result<Json<Value>, HttpError> {
    let v: Value = serde_json::from_str(&raw).map_err(|e| HttpError::internal(e.to_string()))?;
    if v.get("ok") == Some(&Value::Bool(true)) {
        return Ok(Json(v.get("result").cloned().unwrap_or(Value::Null)));
    }
    let code = v
        .get("errorCode")
        .and_then(Value::as_str)
        .unwrap_or("internal");
    let message = v
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("knowledge inbox failed");
    Err(map_inbox_error(code, message))
}

/// `GET /v1/knowledge/health` — page counts and the pages past their freshness
/// window.
pub async fn vault_health(principal: Principal) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let team_id = active_team_id()?;
    // Reads every page, so not on the async executor.
    let raw = tokio::task::spawn_blocking(move || crate::knowledge::vault_health(&team_id))
        .await
        .map_err(|e| HttpError::internal(e.to_string()))?;
    inbox_reply(raw)
}

/// `GET /v1/knowledge/inbox`
pub async fn list_inbox(principal: Principal) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let team_id = active_team_id()?;
    inbox_reply(inbox::inbox_list(&inbox::inbox_dir(&team_id)))
}

/// `GET /v1/knowledge/inbox/:id`
pub async fn get_inbox(
    principal: Principal,
    Path(id): Path<String>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let team_id = active_team_id()?;
    inbox_reply(inbox::inbox_get(
        &inbox::inbox_dir(&team_id),
        &json!({ "id": id }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposeBody {
    pub title: Option<String>,
    pub content: Option<String>,
    pub body: Option<String>,
    pub suggested_path: Option<String>,
    pub session_id: Option<String>,
    pub source: Option<String>,
    pub summary: Option<String>,
    pub suggestions: Option<Value>,
    /// The library file a `document` draft was distilled from.
    pub document_path: Option<String>,
}

/// The `propose` payload for a request.
fn propose_payload(body: ProposeBody) -> Value {
    let mut payload = serde_json::Map::new();
    let texts = [
        ("title", body.title),
        ("content", body.content.or(body.body)),
        ("suggestedPath", body.suggested_path),
        ("sessionId", body.session_id),
        ("summary", body.summary),
        ("documentPath", body.document_path),
        (
            "source",
            Some(body.source.unwrap_or_else(|| "session-header".into())),
        ),
    ];
    for (key, text) in texts {
        if let Some(text) = text {
            payload.insert(key.into(), Value::String(text));
        }
    }
    if let Some(suggestions) = body.suggestions {
        payload.insert("suggestions".into(), suggestions);
    }
    Value::Object(payload)
}

/// `POST /v1/knowledge/inbox`
pub async fn propose_inbox(
    principal: Principal,
    Json(body): Json<ProposeBody>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let team_id = active_team_id()?;
    inbox_reply(inbox::propose(
        &team_id,
        &inbox::inbox_dir(&team_id),
        &propose_payload(body),
    ))
}

/// `DELETE /v1/knowledge/inbox/:id`
pub async fn discard_inbox(
    principal: Principal,
    Path(id): Path<String>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let team_id = active_team_id()?;
    inbox_reply(inbox::inbox_discard(
        &inbox::inbox_dir(&team_id),
        &json!({ "id": id }),
    ))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PublishBody {
    pub title: Option<String>,
    pub content: Option<String>,
    pub body: Option<String>,
    pub path: Option<String>,
    #[serde(default)]
    pub overwrite: bool,
}

/// `POST /v1/knowledge/inbox/:id/publish`
pub async fn publish_inbox(
    principal: Principal,
    Path(id): Path<String>,
    Json(body): Json<PublishBody>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let team_id = active_team_id()?;
    let mut payload = serde_json::Map::new();
    payload.insert("id".into(), Value::String(id));
    if let Some(title) = body.title {
        payload.insert("title".into(), Value::String(title));
    }
    if let Some(content) = body.content.or(body.body) {
        payload.insert("content".into(), Value::String(content));
    }
    if let Some(path) = body.path {
        payload.insert("path".into(), Value::String(path));
    }
    payload.insert("overwrite".into(), Value::Bool(body.overwrite));
    let blocked = LocalSyncState::peek_forbidden(&team_id);
    let quota = LocalSyncState::peek_quota(&team_id);
    inbox_reply(crate::knowledge::annotate_quota(
        inbox::publish(
            &inbox::inbox_dir(&team_id),
            &vault_root(&team_id),
            &inbox::Library::for_team(&team_id),
            &Value::Object(payload),
            &blocked,
        ),
        quota.as_ref(),
    ))
}

#[cfg(test)]
mod tests {
    use super::{map_inbox_error, propose_payload};
    use crate::http::errors::ErrorCode;

    #[test]
    fn already_exists_is_a_conflict_not_a_validation_miss() {
        let err = map_inbox_error("already_exists", "exists");
        assert_eq!(err.code, ErrorCode::Conflict);
        let err = map_inbox_error("not_downloaded", "cloud only");
        assert_eq!(err.code, ErrorCode::Conflict);
    }

    /// What the desktop's `proposeKnowledgeCandidate` sends.
    #[test]
    fn a_proposal_keeps_the_document_it_came_from() {
        let body = serde_json::json!({
            "title": "合同",
            "content": "要点",
            "source": "document",
            "documentPath": "documents/hr/合同.pdf",
        });
        let payload = propose_payload(serde_json::from_value(body.clone()).unwrap());
        assert_eq!(payload, body);
    }

    #[test]
    fn missing_candidate_is_not_found() {
        let err = map_inbox_error("not_found", "gone");
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    #[test]
    fn bad_inbox_input_is_validation_not_internal() {
        for code in [
            "no_team",
            "not_pending",
            "invalid_id",
            "invalid_path",
            "invalid_content",
            "corrupt",
            "wiki_read_only",
        ] {
            let err = map_inbox_error(code, "nope");
            assert_eq!(err.code, ErrorCode::ValidationFailed, "{code}");
        }
    }

    #[test]
    fn unknown_inbox_errors_stay_internal() {
        let err = map_inbox_error("disk_failed", "io");
        assert_eq!(err.code, ErrorCode::Internal);
    }
}
