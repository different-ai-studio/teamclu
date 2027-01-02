//! `/v1/team/members*` and `/v1/team/sessions*` — the team's people, agents
//! and conversations, for `amuxd member` and `amuxd session`.
//!
//! Each route is one Cloud API call made as this daemon's account (its agent
//! actor), so the answer is whatever that account may see: RLS decides, not
//! this file. The paths are built here from the route's own parameters; a
//! caller never names a Cloud API path, so this is not an open proxy.
//!
//! A refusal keeps its status (403 stays 403, 404 stays 404) so the CLI can
//! give it the right exit code instead of reading every failure as a 500.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::approval_token;
use super::auth::{require_scope, Principal};
use super::errors::{ErrorCode, HttpError};
use super::state::HttpState;
use crate::backend::{Backend, CloudReply};

fn backend_and_team(
    state: &HttpState,
) -> Result<(&std::sync::Arc<dyn Backend>, String), HttpError> {
    let backend = state
        .backend
        .as_ref()
        .ok_or_else(|| HttpError::runtime_unavailable("cloud backend unavailable"))?;
    let team_id = backend.team_id().trim().to_string();
    if team_id.is_empty() {
        return Err(HttpError::validation("daemon is not onboarded to a team"));
    }
    Ok((backend, team_id))
}

/// A Cloud API answer as this route's answer.
fn reply(result: crate::backend::BackendResult<CloudReply>) -> Result<Value, HttpError> {
    let reply = result.map_err(|e| HttpError::runtime_unavailable(e.to_string()))?;
    if (200..300).contains(&reply.status) {
        return Ok(reply.body);
    }
    let message = reply.body["error"]["message"]
        .as_str()
        .or_else(|| reply.body.as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Cloud API answered {}", reply.status));
    let code = match reply.status {
        400 => ErrorCode::BadRequest,
        401 => ErrorCode::Unauthorized,
        403 => ErrorCode::Forbidden,
        404 => ErrorCode::NotFound,
        409 => ErrorCode::Conflict,
        422 => ErrorCode::ValidationFailed,
        429 => ErrorCode::RateLimited,
        500..=599 => ErrorCode::RuntimeUnavailable,
        _ => ErrorCode::Internal,
    };
    Err(HttpError::new(code, message))
}

fn enc(s: &str) -> String {
    urlencoding::encode(s).into_owned()
}

/// `key=value` pairs, the empty ones left out.
fn query(pairs: &[(&str, Option<String>)]) -> String {
    let parts: Vec<String> = pairs
        .iter()
        .filter_map(|(k, v)| {
            v.as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(|v| format!("{k}={}", enc(v)))
        })
        .collect();
    if parts.is_empty() {
        String::new()
    } else {
        format!("?{}", parts.join("&"))
    }
}

fn non_empty<'a>(value: &'a str, what: &str) -> Result<&'a str, HttpError> {
    let value = value.trim();
    if value.is_empty() {
        return Err(HttpError::validation(format!("{what} must not be empty")));
    }
    Ok(value)
}

// ── Members ─────────────────────────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct MembersQuery {
    /// `member` or `agent`.
    #[serde(default)]
    pub kind: Option<String>,
}

/// `GET /v1/team/members?kind=` — the team's people and agents.
pub async fn list_members(
    principal: Principal,
    State(state): State<HttpState>,
    Query(q): Query<MembersQuery>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    if let Some(kind) = q.kind.as_deref().filter(|k| !k.is_empty()) {
        if !matches!(kind, "member" | "agent") {
            return Err(HttpError::validation("kind must be member or agent"));
        }
    }
    let (backend, team_id) = backend_and_team(&state)?;
    let path = format!(
        "/v1/teams/{}/actors{}",
        enc(&team_id),
        query(&[("kind", q.kind), ("limit", Some("500".into()))])
    );
    let body = reply(
        backend
            .cloud_request(reqwest::Method::GET, &path, None)
            .await,
    )?;
    Ok(Json(body))
}

/// `GET /v1/team/members/:actor_id` — `me` is this daemon's own agent actor.
pub async fn get_member(
    principal: Principal,
    State(state): State<HttpState>,
    Path(actor_id): Path<String>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, _) = backend_and_team(&state)?;
    let actor_id = match actor_id.trim() {
        "me" => backend.actor_id().to_string(),
        other => other.to_string(),
    };
    let path = format!("/v1/actors/{}", enc(non_empty(&actor_id, "actor id")?));
    let body = reply(
        backend
            .cloud_request(reqwest::Method::GET, &path, None)
            .await,
    )?;
    Ok(Json(body))
}

// ── Sessions ────────────────────────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct SessionsQuery {
    /// `all` (default), `regular` or `cron`.
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `GET /v1/team/sessions?kind=&limit=&cursor=` — sessions this agent is in.
pub async fn list_sessions(
    principal: Principal,
    State(state): State<HttpState>,
    Query(q): Query<SessionsQuery>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let path = format!(
        "/v1/sessions{}",
        query(&[
            ("teamId", Some(team_id)),
            ("kind", q.kind),
            ("limit", q.limit.map(|n| n.to_string())),
            ("cursor", q.cursor),
        ])
    );
    let body = reply(
        backend
            .cloud_request(reqwest::Method::GET, &path, None)
            .await,
    )?;
    Ok(Json(body))
}

/// `GET /v1/team/sessions/:id` — the session and who is in it.
pub async fn get_session(
    principal: Principal,
    State(state): State<HttpState>,
    Path(session_id): Path<String>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let id = enc(non_empty(&session_id, "session id")?);
    let session = reply(
        backend
            .cloud_request(
                reqwest::Method::GET,
                &format!("/v1/sessions/{id}{}", query(&[("teamId", Some(team_id))])),
                None,
            )
            .await,
    )?;
    let participants = reply(
        backend
            .cloud_request(
                reqwest::Method::GET,
                &format!("/v1/sessions/{id}/roster"),
                None,
            )
            .await,
    )?;
    Ok(Json(
        json!({ "session": session, "participants": participants }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionBody {
    pub title: String,
    /// Who else to seat, besides this agent.
    #[serde(default)]
    pub participant_actor_ids: Vec<String>,
    /// The agent that answers by default. Default: this agent.
    #[serde(default)]
    pub primary_agent_actor_id: Option<String>,
    /// The cloud workspace this agent runs the session in. Default: the
    /// agent's default workspace (the Cloud API decides).
    #[serde(default)]
    pub workspace_id: Option<String>,
}

/// `POST /v1/team/sessions` — open a session as this agent.
pub async fn create_session(
    principal: Principal,
    State(state): State<HttpState>,
    Json(body): Json<CreateSessionBody>,
) -> Result<(StatusCode, Json<Value>), HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let title = non_empty(&body.title, "title")?;
    let me = backend.actor_id().to_string();
    let mut seats = vec![me.clone()];
    for id in body.participant_actor_ids {
        let id = id.trim().to_string();
        if !id.is_empty() && !seats.contains(&id) {
            seats.push(id);
        }
    }
    let primary = body
        .primary_agent_actor_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| me.clone());
    let mut payload = json!({
        "teamId": team_id,
        "title": title,
        "mode": "collab",
        "participantActorIds": seats,
        "primaryAgentActorId": primary,
    });
    // Only this agent's seat: a folder on this machine means nothing to an
    // agent elsewhere, which keeps its own default.
    if let Some(ws) = body
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        payload["workspaceByActorId"] = json!({ me: ws });
    }
    let created = reply(
        backend
            .cloud_request(reqwest::Method::POST, "/v1/sessions", Some(payload))
            .await,
    )?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(Debug, Default, Deserialize)]
pub struct UpdateSessionBody {
    #[serde(default)]
    pub title: Option<String>,
    /// `true` archives, `false` restores.
    #[serde(default)]
    pub archived: Option<bool>,
}

/// `PATCH /v1/team/sessions/:id` — rename, archive or restore.
pub async fn update_session(
    principal: Principal,
    State(state): State<HttpState>,
    Path(session_id): Path<String>,
    Json(body): Json<UpdateSessionBody>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, _) = backend_and_team(&state)?;
    let id = enc(non_empty(&session_id, "session id")?);
    let mut patch = serde_json::Map::new();
    if let Some(title) = body.title.as_deref() {
        // A rename by hand locks the title, so the generated one never
        // overwrites it (the same as renaming in the app).
        patch.insert("title".into(), json!(non_empty(title, "title")?));
        patch.insert("titleLocked".into(), json!(true));
    }
    if let Some(archived) = body.archived {
        let at = archived.then(|| chrono::Utc::now().to_rfc3339());
        patch.insert("archivedAt".into(), json!(at));
    }
    if patch.is_empty() {
        return Err(HttpError::validation(
            "nothing to change: pass title or archived",
        ));
    }
    let body = reply(
        backend
            .cloud_request(
                reqwest::Method::PATCH,
                &format!("/v1/sessions/{id}"),
                Some(Value::Object(patch)),
            )
            .await,
    )?;
    Ok(Json(body))
}

#[derive(Debug, Default, Deserialize)]
pub struct MessagesQuery {
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `GET /v1/team/sessions/:id/messages?limit=&cursor=`
pub async fn list_messages(
    principal: Principal,
    State(state): State<HttpState>,
    Path(session_id): Path<String>,
    Query(q): Query<MessagesQuery>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, _) = backend_and_team(&state)?;
    let id = enc(non_empty(&session_id, "session id")?);
    let path = format!(
        "/v1/sessions/{id}/messages{}",
        query(&[
            ("limit", q.limit.map(|n| n.to_string())),
            ("cursor", q.cursor),
        ])
    );
    let body = reply(
        backend
            .cloud_request(reqwest::Method::GET, &path, None)
            .await,
    )?;
    Ok(Json(body))
}

#[derive(Debug, Deserialize)]
pub struct SendMessageBody {
    pub content: String,
}

/// `POST /v1/team/sessions/:id/messages` — post a message as this agent.
pub async fn send_message(
    principal: Principal,
    State(state): State<HttpState>,
    Path(session_id): Path<String>,
    Json(body): Json<SendMessageBody>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let id = enc(non_empty(&session_id, "session id")?);
    if body.content.trim().is_empty() {
        return Err(HttpError::validation("message must not be empty"));
    }
    let payload = json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "teamId": team_id,
        "senderActorId": backend.actor_id(),
        "kind": "text",
        "content": body.content,
    });
    let body = reply(
        backend
            .cloud_request(
                reqwest::Method::POST,
                &format!("/v1/sessions/{id}/messages"),
                Some(payload),
            )
            .await,
    )?;
    Ok(Json(body))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddParticipantBody {
    pub actor_id: String,
}

/// `POST /v1/team/sessions/:id/participants` — seat someone.
pub async fn add_participant(
    principal: Principal,
    State(state): State<HttpState>,
    Path(session_id): Path<String>,
    Json(body): Json<AddParticipantBody>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, _) = backend_and_team(&state)?;
    let id = enc(non_empty(&session_id, "session id")?);
    let payload = json!({ "actorId": non_empty(&body.actor_id, "actor id")?, "role": "member" });
    let body = reply(
        backend
            .cloud_request(
                reqwest::Method::POST,
                &format!("/v1/sessions/{id}/participants"),
                Some(payload),
            )
            .await,
    )?;
    Ok(Json(body))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalSubmitBody {
    pub action: String,
    pub params: Value,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub caller: Option<ApprovalCaller>,
}

/// Which conversation ran the command, with the host token that backs it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCaller {
    pub backend_session_id: String,
    pub host_generation_id: String,
    pub backend_kind: String,
    pub token: String,
}

/// Leaves the token out: this ends up in whatever logs the body.
impl std::fmt::Debug for ApprovalCaller {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalCaller")
            .field("backend_session_id", &self.backend_session_id)
            .field("host_generation_id", &self.host_generation_id)
            .field("backend_kind", &self.backend_kind)
            .finish_non_exhaustive()
    }
}

/// The TeamClu session a caller speaks for. A caller that does not check out is
/// refused; falling back to "the only turn running" could name someone else.
fn caller_session(state: &HttpState, caller: &ApprovalCaller) -> Result<String, HttpError> {
    let service = state
        .runtime_context
        .as_ref()
        .ok_or_else(|| HttpError::runtime_unavailable("runtime context service unavailable"))?;
    let request = crate::runtime::context_registry::ResolveRuntimeContextRequest {
        backend_session_id: caller.backend_session_id.clone(),
        host_generation_id: caller.host_generation_id.clone(),
        backend_kind: caller.backend_kind.clone(),
    };
    service
        .resolve_with_token(caller.token.trim(), &request)
        .map(|resolved| resolved.teamclu_session_id)
        .map_err(|e| {
            HttpError::forbidden(format!(
                "cannot tell which conversation is asking ({})",
                e.code()
            ))
        })
}

/// `POST /v1/team/approval-requests` — submit as this agent, attaching the
/// caller's session and the human message that started its turn. A skill
/// never names those itself.
pub async fn submit_approval(
    principal: Principal,
    State(state): State<HttpState>,
    Json(body): Json<ApprovalSubmitBody>,
) -> Result<(StatusCode, Json<Value>), HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let action = non_empty(&body.action, "action")?;
    let (session_id, trigger_message_id) = asking_turn(&state, body.caller.as_ref()).await?;
    let mut payload = json!({
        "action": action,
        "params": body.params,
        "sessionId": session_id,
        "triggerMessageId": trigger_message_id,
    });
    if let Some(reason) = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        payload["reason"] = json!(reason);
    }
    let created = reply(
        backend
            .cloud_request(
                reqwest::Method::POST,
                &format!("/v1/teams/{}/approval-requests", enc(&team_id)),
                Some(payload),
            )
            .await,
    )?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Said when a command does not name the conversation it runs in.
const NO_CALLER: &str = "cannot tell which running turn this belongs to; run amuxd approval from the agent's own shell";

/// Said when the turn holds more than one person's messages.
const MIXED_SENDERS: &str = "more than one person's messages are part of this turn, so it has no single requester; ask them to send their requests separately";

/// The session and human message behind this command.
///
/// The command has to say which conversation it runs in. "The only turn
/// running on this machine" is not an answer: it can be someone else's.
async fn asking_turn(
    state: &HttpState,
    caller: Option<&ApprovalCaller>,
) -> Result<(String, String), HttpError> {
    let caller = caller.ok_or_else(|| HttpError::new(ErrorCode::Conflict, NO_CALLER))?;
    let session = caller_session(state, caller)?;
    let mut triggers = state.runtime.active_approval_triggers().await;
    triggers.retain(|trigger| trigger.session_id == session);
    match triggers.as_slice() {
        [] => Err(HttpError::new(
            ErrorCode::Conflict,
            "no active session turn; run amuxd approval from the skill while answering a person",
        )),
        // Neither the first sender nor the latest would do: either way one
        // person's instruction would run with another person's permissions.
        [one] if one.mixed_senders => Err(HttpError::new(ErrorCode::Conflict, MIXED_SENDERS)),
        [one] => Ok((one.session_id.clone(), one.message_id.clone())),
        _ => Err(HttpError::new(ErrorCode::Conflict, NO_CALLER)),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCallBody {
    pub connection: String,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub body: Value,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub caller: Option<ApprovalCaller>,
}

/// Said whenever a write may have gone out. The CLI recognises it.
pub(crate) const CALL_RESULT_UNKNOWN: &str = "the result is unknown and the change may have been made; check the business system, do not retry";

/// `POST /v1/team/approval-calls` — one write request to a business system.
///
/// Who sends it depends on the connection. For a token connection the cloud
/// signs who asked and this machine sends the request; the business system
/// answers, refuses, or holds it for approval. For any other connection the
/// cloud sends it now or holds it for approval. Either way a lost answer must
/// not read as "unavailable, try again": the write may already have happened.
pub async fn approval_call(
    principal: Principal,
    State(state): State<HttpState>,
    Json(body): Json<ApprovalCallBody>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let connection = non_empty(&body.connection, "connection")?;
    let (session_id, trigger_message_id) = asking_turn(&state, body.caller.as_ref()).await?;
    let reason = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Ask for a token first. Only the digest of the body goes to the cloud.
    let method = body.method.trim().to_ascii_uppercase();
    let body_text = approval_token::body_text(&body.body)?;
    let mut ask = json!({
        "connection": connection,
        "method": method,
        "path": body.path,
        "bodySha256": approval_token::body_digest(&body_text),
        "sessionId": session_id,
        "triggerMessageId": trigger_message_id,
    });
    if let Some(reason) = reason {
        ask["reason"] = json!(reason);
    }
    let granted = backend
        .cloud_request(
            reqwest::Method::POST,
            &format!("/v1/teams/{}/approval-tokens", enc(&team_id)),
            Some(ask),
        )
        .await;
    if !approval_token::cloud_sends_it(&granted) {
        // Nothing has been sent yet, so a refusal here is an ordinary one.
        let grant = approval_token::Grant::read(&reply(granted)?)?;
        return approval_token::send_and_report(
            backend, &team_id, &grant, &method, &body.path, &body_text,
        )
        .await
        .map(Json);
    }

    let mut payload = json!({
        "connection": connection,
        "method": body.method,
        "path": body.path,
        "body": body.body,
        "sessionId": session_id,
        "triggerMessageId": trigger_message_id,
    });
    if let Some(reason) = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        payload["reason"] = json!(reason);
    }
    let answer = backend
        .cloud_request(
            reqwest::Method::POST,
            &format!("/v1/teams/{}/approval-calls", enc(&team_id)),
            Some(payload),
        )
        .await;
    if !matches!(&answer, Ok(r) if r.status < 500) {
        return Err(HttpError::new(ErrorCode::Conflict, CALL_RESULT_UNKNOWN));
    }
    Ok(Json(reply(answer)?))
}

/// Caller context on a GET, same fields as the JSON `caller` object.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCallerQuery {
    #[serde(default)]
    pub backend_session_id: Option<String>,
    #[serde(default)]
    pub host_generation_id: Option<String>,
    #[serde(default)]
    pub backend_kind: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
}

fn caller_from_query(q: &ApprovalCallerQuery) -> Option<ApprovalCaller> {
    Some(ApprovalCaller {
        backend_session_id: q.backend_session_id.as_deref()?.trim().to_string(),
        host_generation_id: q.host_generation_id.as_deref()?.trim().to_string(),
        backend_kind: q.backend_kind.as_deref()?.trim().to_string(),
        token: q.token.as_deref()?.trim().to_string(),
    })
    .filter(|c| {
        !c.backend_session_id.is_empty()
            && !c.host_generation_id.is_empty()
            && !c.backend_kind.is_empty()
            && !c.token.is_empty()
    })
}

fn take_caller(body: &mut Value) -> Option<ApprovalCaller> {
    let raw = body.as_object_mut()?.remove("caller")?;
    serde_json::from_value(raw).ok()
}

async fn attach_admin_trigger(
    state: &HttpState,
    caller: Option<&ApprovalCaller>,
    body: &mut Value,
) -> Result<(), HttpError> {
    let (session_id, trigger_message_id) = asking_turn(state, caller).await?;
    if let Some(obj) = body.as_object_mut() {
        obj.insert("sessionId".into(), json!(session_id));
        obj.insert("triggerMessageId".into(), json!(trigger_message_id));
    }
    Ok(())
}

/// `GET /v1/team/approval-connections` — list connections. The daemon attaches
/// the asking turn; the skill never names the session itself.
pub async fn list_approval_connections(
    principal: Principal,
    State(state): State<HttpState>,
    Query(q): Query<ApprovalCallerQuery>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let caller = caller_from_query(&q);
    let (session_id, trigger_message_id) = asking_turn(&state, caller.as_ref()).await?;
    let path = format!(
        "/v1/teams/{}/approval-connections{}",
        enc(&team_id),
        query(&[
            ("sessionId", Some(session_id)),
            ("triggerMessageId", Some(trigger_message_id)),
        ])
    );
    let body = reply(
        backend
            .cloud_request(reqwest::Method::GET, &path, None)
            .await,
    )?;
    Ok(Json(body))
}

/// `POST /v1/team/approval-connections`
pub async fn create_approval_connection(
    principal: Principal,
    State(state): State<HttpState>,
    Json(mut body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let caller = take_caller(&mut body);
    attach_admin_trigger(&state, caller.as_ref(), &mut body).await?;
    let created = reply(
        backend
            .cloud_request(
                reqwest::Method::POST,
                &format!("/v1/teams/{}/approval-connections", enc(&team_id)),
                Some(body),
            )
            .await,
    )?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// `PATCH /v1/team/approval-connections/:connection_id`
pub async fn update_approval_connection(
    principal: Principal,
    State(state): State<HttpState>,
    Path(connection_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let id = enc(non_empty(&connection_id, "connection id")?);
    let caller = take_caller(&mut body);
    attach_admin_trigger(&state, caller.as_ref(), &mut body).await?;
    let updated = reply(
        backend
            .cloud_request(
                reqwest::Method::PATCH,
                &format!("/v1/teams/{}/approval-connections/{id}", enc(&team_id)),
                Some(body),
            )
            .await,
    )?;
    Ok(Json(updated))
}

/// `GET /v1/team/approval-actions` — any team member, including this agent.
pub async fn list_approval_actions(
    principal: Principal,
    State(state): State<HttpState>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let body = reply(
        backend
            .cloud_request(
                reqwest::Method::GET,
                &format!("/v1/teams/{}/approval-actions", enc(&team_id)),
                None,
            )
            .await,
    )?;
    Ok(Json(body))
}

/// `POST /v1/team/approval-actions/test-read`
pub async fn test_approval_read(
    principal: Principal,
    State(state): State<HttpState>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let caller = take_caller(&mut body);
    attach_admin_trigger(&state, caller.as_ref(), &mut body).await?;
    let out = reply(
        backend
            .cloud_request(
                reqwest::Method::POST,
                &format!("/v1/teams/{}/approval-actions/test-read", enc(&team_id)),
                Some(body),
            )
            .await,
    )?;
    Ok(Json(out))
}

/// `PUT /v1/team/approval-actions/:code`
pub async fn put_approval_action(
    principal: Principal,
    State(state): State<HttpState>,
    Path(code): Path<String>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let code = enc(non_empty(&code, "action code")?);
    let caller = take_caller(&mut body);
    attach_admin_trigger(&state, caller.as_ref(), &mut body).await?;
    let saved = reply(
        backend
            .cloud_request(
                reqwest::Method::PUT,
                &format!("/v1/teams/{}/approval-actions/{code}", enc(&team_id)),
                Some(body),
            )
            .await,
    )?;
    Ok(Json(saved))
}

/// `PUT /v1/team/approval-actions/:code/roles`
pub async fn put_approval_action_roles(
    principal: Principal,
    State(state): State<HttpState>,
    Path(code): Path<String>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let code = enc(non_empty(&code, "action code")?);
    let caller = take_caller(&mut body);
    attach_admin_trigger(&state, caller.as_ref(), &mut body).await?;
    let saved = reply(
        backend
            .cloud_request(
                reqwest::Method::PUT,
                &format!("/v1/teams/{}/approval-actions/{code}/roles", enc(&team_id)),
                Some(body),
            )
            .await,
    )?;
    Ok(Json(saved))
}

/// `GET /v1/team/roles` — org roles, not workspace `ROLE.md` files.
pub async fn list_org_roles(
    principal: Principal,
    State(state): State<HttpState>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let body = reply(
        backend
            .cloud_request(
                reqwest::Method::GET,
                &format!("/v1/teams/{}/roles", enc(&team_id)),
                None,
            )
            .await,
    )?;
    Ok(Json(body))
}

/// `GET /v1/team/approval-requests/:id` — one request this agent may see.
pub async fn get_approval(
    principal: Principal,
    State(state): State<HttpState>,
    Path(request_id): Path<String>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:read")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let id = enc(non_empty(&request_id, "request id")?);
    let body = reply(
        backend
            .cloud_request(
                reqwest::Method::GET,
                &format!("/v1/teams/{}/approval-requests/{id}", enc(&team_id)),
                None,
            )
            .await,
    )?;
    Ok(Json(body))
}

/// `POST /v1/team/approval-requests/:id/run` — send a request that was
/// approved on a token connection.
///
/// The cloud hands back the request as it was stored, with a token that also
/// names the approver. It does so once, and only to the agent that submitted
/// the request, so nothing here names a session or a message, and the model
/// does not put the request together again.
pub async fn run_approved(
    principal: Principal,
    State(state): State<HttpState>,
    Path(request_id): Path<String>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, team_id) = backend_and_team(&state)?;
    let id = enc(non_empty(&request_id, "request id")?);
    let granted = reply(
        backend
            .cloud_request(
                reqwest::Method::POST,
                &format!("/v1/teams/{}/approval-requests/{id}/token", enc(&team_id)),
                Some(json!({})),
            )
            .await,
    )?;
    let grant = approval_token::Grant::read(&granted)?;
    let stored = &granted["request"];
    let (Some(method), Some(path), Some(body_text)) = (
        stored["method"].as_str(),
        stored["path"].as_str(),
        stored["bodyText"].as_str(),
    ) else {
        return Err(HttpError::runtime_unavailable(
            "the Cloud API answered without the stored request; nothing was sent",
        ));
    };
    approval_token::send_and_report(backend, &team_id, &grant, method, path, body_text)
        .await
        .map(Json)
}

/// `DELETE /v1/team/sessions/:id/participants/:actor_id`
pub async fn remove_participant(
    principal: Principal,
    State(state): State<HttpState>,
    Path((session_id, actor_id)): Path<(String, String)>,
) -> Result<Json<Value>, HttpError> {
    require_scope(&principal, "workspace:write")?;
    let (backend, _) = backend_and_team(&state)?;
    let path = format!(
        "/v1/sessions/{}/participants/{}",
        enc(non_empty(&session_id, "session id")?),
        enc(non_empty(&actor_id, "actor id")?)
    );
    reply(
        backend
            .cloud_request(reqwest::Method::DELETE, &path, None)
            .await,
    )?;
    Ok(Json(json!({ "removed": actor_id.trim() })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refusals_keep_their_status() {
        let status = |code: u16| {
            reply(Ok(CloudReply {
                status: code,
                body: json!({ "error": { "code": "x", "message": "no" } }),
            }))
            .unwrap_err()
            .code
            .http_status()
            .as_u16()
        };
        assert_eq!(status(403), 403);
        assert_eq!(status(404), 404);
        assert_eq!(status(409), 409);
        assert_eq!(status(400), 400);
        assert_eq!(status(500), 503);
        let ok = reply(Ok(CloudReply {
            status: 201,
            body: json!({ "id": "s" }),
        }))
        .unwrap();
        assert_eq!(ok["id"], "s");
    }

    #[test]
    fn the_cloud_message_is_kept() {
        let err = reply(Ok(CloudReply {
            status: 403,
            body: json!({ "error": { "message": "not a member of this team" } }),
        }))
        .unwrap_err();
        assert_eq!(err.detail, "not a member of this team");
    }

    #[test]
    fn empty_query_values_are_left_out() {
        assert_eq!(
            query(&[
                ("teamId", Some("t 1".into())),
                ("cursor", Some(" ".into())),
                ("kind", None)
            ]),
            "?teamId=t%201"
        );
        assert_eq!(query(&[("kind", None)]), "");
    }
}
