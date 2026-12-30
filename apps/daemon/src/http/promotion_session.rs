//! Desktop installs a Cloud-issued grant. Only an unambiguous managed
//! process on the Unix socket may exercise it. Execution additionally requires Pi.
use std::{net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    body::Bytes,
    extract::{ConnectInfo, State},
    Extension, Json,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{
    auth::{require_scope, Principal},
    errors::HttpError,
    runtime_context_unix::UnixPeer,
    state::HttpState,
};
use crate::runtime::context_registry::HostCaller;

#[derive(Default)]
pub(super) struct Bindings(Mutex<Vec<Arc<Binding>>>);

struct Binding {
    input: Install,
    host: HostCaller,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Resolve {
    session_id: String,
}

#[derive(Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Identity {
    agent_id: String,
    device_id: String,
    session_id: String,
    host_generation_id: String,
}

// Never derive Debug or Serialize for the install payload.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Install {
    app_id: Uuid,
    app_environment_id: Uuid,
    request_id: Uuid,
    execution_id: Uuid,
    agent_id: String,
    device_id: String,
    session_id: String,
    host_generation_id: String,
    expires_at: i64,
    grant: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selector {
    app_id: Option<Uuid>,
    app_environment_id: Option<Uuid>,
    request_id: Option<Uuid>,
    execution_id: Option<Uuid>,
}

fn denied() -> HttpError {
    HttpError::forbidden("promotion session unavailable")
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn local_admin(principal: &Principal, peer: SocketAddr) -> Result<(), HttpError> {
    require_scope(principal, "admin")?;
    if !peer.ip().is_loopback() {
        return Err(denied());
    }
    Ok(())
}

fn identity(state: &HttpState, session: &str) -> Result<(Identity, HostCaller), HttpError> {
    let service = state.runtime_context.as_ref().ok_or_else(denied)?;
    let (host, worktree) = service.promotion_host(session).ok_or_else(denied)?;
    let meta = &state.meta;
    if super::app_ops::is_main_session_worktree(&worktree)
        || meta.actor_id.trim().is_empty()
        || meta.device_id.trim().is_empty()
        || state
            .backend
            .as_ref()
            .is_none_or(|b| b.actor_id() != meta.actor_id)
    {
        return Err(denied());
    }
    Ok((
        Identity {
            agent_id: meta.actor_id.clone(),
            device_id: meta.device_id.clone(),
            session_id: session.into(),
            host_generation_id: host.host_generation_id.clone(),
        },
        host,
    ))
}

pub(super) async fn resolve(
    principal: Principal,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<HttpState>,
    Json(input): Json<Resolve>,
) -> Result<Json<Identity>, HttpError> {
    local_admin(&principal, peer)?;
    Ok(Json(identity(&state, &input.session_id)?.0))
}

pub(super) async fn install(
    principal: Principal,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<HttpState>,
    body: Bytes,
) -> Result<Json<Value>, HttpError> {
    local_admin(&principal, peer)?;
    // A JSON extractor's rejection can echo an offending string.
    let input: Install = serde_json::from_slice(&body).map_err(|_| denied())?;
    let (id, host) = identity(&state, &input.session_id)?;
    if input.agent_id != id.agent_id
        || input.device_id != id.device_id
        || input.host_generation_id != id.host_generation_id
        || input.grant.trim().is_empty()
        || input.grant.len() > 8192
    {
        return Err(denied());
    }
    let mut bindings = state.promotions.0.lock();
    let time = now();
    bindings.retain(|b| b.input.expires_at > time);
    if input.expires_at <= time {
        return Err(denied());
    }
    let receipt = Json(
        json!({"installed":true,"executionId":input.execution_id,"expiresAt":input.expires_at}),
    );
    if let Some(old) = bindings
        .iter()
        .find(|b| b.input.execution_id == input.execution_id)
    {
        let prior = &old.input;
        if old.host != host
            || prior.session_id != input.session_id
            || prior.app_id != input.app_id
            || prior.request_id != input.request_id
            || prior.app_environment_id != input.app_environment_id
            || prior.grant != input.grant
            || prior.expires_at != input.expires_at
        {
            return Err(denied());
        }
        return Ok(receipt);
    }
    if bindings.len() >= 256 {
        return Err(denied());
    }
    bindings.push(Arc::new(Binding { input, host }));
    Ok(receipt)
}

fn select(state: &HttpState, peer: UnixPeer, query: &Selector) -> Result<Arc<Binding>, HttpError> {
    if !peer.is_same_user() {
        return Err(denied());
    }
    let service = state.runtime_context.as_ref().ok_or_else(denied)?;
    let host = service
        .host_for_peer_pid(peer.pid.ok_or_else(denied)?)
        .map_err(|_| denied())?;
    let session = service.unique_host_session(&host).ok_or_else(denied)?;
    let (id, current) = identity(state, &session)?;
    if current != host {
        return Err(denied());
    }
    let mut bindings = state.promotions.0.lock();
    let time = now();
    bindings.retain(|b| b.input.expires_at > time);
    let mut matching = bindings.iter().filter(|b| {
        let i = &b.input;
        b.host == host
            && i.session_id == session
            && i.agent_id == id.agent_id
            && i.device_id == id.device_id
            && query.app_id.is_none_or(|v| v == i.app_id)
            && query
                .app_environment_id
                .is_none_or(|v| v == i.app_environment_id)
            && query.request_id.is_none_or(|v| v == i.request_id)
            && query.execution_id.is_none_or(|v| v == i.execution_id)
    });
    let selected = matching.next().ok_or_else(denied)?;
    if matching.next().is_some() {
        return Err(denied());
    }
    Ok(selected.clone())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    verified: bool,
    execution_id: Uuid,
    expires_at: i64,
}

pub(super) async fn verify(
    State(state): State<HttpState>,
    Extension(peer): Extension<UnixPeer>,
    Json(query): Json<Selector>,
) -> Result<Json<Receipt>, HttpError> {
    let (binding, response) = dispatch(&state, peer, &query, false).await?;
    let i = &binding.input;
    let result: Receipt = response.json().await.map_err(|_| denied())?;
    if !result.verified
        || result.execution_id != i.execution_id
        || result.expires_at > i.expires_at
        || result.expires_at <= now()
        || !Arc::ptr_eq(&binding, &select(&state, peer, &query)?)
    {
        return Err(denied());
    }
    Ok(Json(result))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecutionReceipt {
    execution_id: Uuid,
    state: ExecutionState,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ExecutionState {
    Released,
    Hold,
    Failed,
    Review,
    Merged,
}

fn unknown() -> HttpError {
    HttpError::runtime_unavailable("Promotion outcome unknown. Check the request before retrying.")
}

pub(super) async fn execute(
    State(state): State<HttpState>,
    Extension(peer): Extension<UnixPeer>,
    body: Bytes,
) -> Result<Json<ExecutionReceipt>, HttpError> {
    if !matches!(serde_json::from_slice::<Value>(&body),Ok(Value::Object(fields)) if fields.is_empty())
    {
        return Err(denied());
    }
    let query = Selector::default();
    let (binding, response) = dispatch(&state, peer, &query, true).await?;
    let receipt: ExecutionReceipt = response.json().await.map_err(|_| unknown())?;
    if receipt.execution_id != binding.input.execution_id
        || !Arc::ptr_eq(
            &binding,
            &select(&state, peer, &query).map_err(|_| unknown())?,
        )
    {
        return Err(unknown());
    }
    Ok(Json(receipt))
}

async fn dispatch(
    state: &HttpState,
    peer: UnixPeer,
    query: &Selector,
    execute: bool,
) -> Result<(Arc<Binding>, reqwest::Response), HttpError> {
    let binding = select(state, peer, query)?;
    if execute && binding.host.backend_kind != "pi" {
        return Err(denied());
    }
    let i = &binding.input;
    let (action, timeout) = if execute {
        ("execute", 120)
    } else {
        ("verify", 10)
    };
    let backend = state.backend.as_ref().ok_or_else(denied)?;
    let base = backend.cloud_base_url().ok_or_else(denied)?;
    let url = reqwest::Url::parse(&format!(
        "{}/v1/apps/{}/environments/{}/requests/{}/session/{action}",
        base.trim_end_matches('/'),
        i.app_id,
        i.app_environment_id,
        i.request_id
    ))
    .map_err(|_| denied())?;
    if url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !(url.scheme() == "https"
            || url.scheme() == "http"
                && url
                    .host_str()
                    .is_some_and(|h| matches!(h, "127.0.0.1" | "[::1]" | "localhost")))
    {
        return Err(denied());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|_| denied())?;
    let token = backend.auth_token().await.map_err(|_| denied())?;
    if token.is_empty() || !Arc::ptr_eq(&binding, &select(state, peer, query)?) {
        return Err(denied());
    }
    let response = client
        .post(url)
        .bearer_auth(token)
        .json(&json!({
            "executionId":i.execution_id,"agentId":i.agent_id,"deviceId":i.device_id,
            "sessionId":i.session_id,"hostGenerationId":i.host_generation_id,"grant":i.grant
        }))
        .send()
        .await
        .map_err(|_| if execute { unknown() } else { denied() })?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(if execute { unknown() } else { denied() });
    }
    Ok((binding, response))
}
