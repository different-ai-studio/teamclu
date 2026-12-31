//! Per-process stdout reader + event routing.
//!
//! One reader task per pi child. Records are split on `\n` only (pi writes
//! one JSON object per line; U+2028 etc. are valid inside strings and must
//! not split records — `read_line` matches that contract). `response` lines
//! are routed back to the awaiting [`super::client::PiClient`] request;
//! everything else is an event.
//!
//! Event → session attribution is mode-dependent:
//! - **Host** children stamp a `sessionId` on every event; routing is a map
//!   lookup, and an unknown id is dropped without touching other sessions.
//! - **LegacyRpc** children emit unattributed events; they belong to the
//!   process's single active session.

use std::sync::Arc;

use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{debug, info, warn};

use crate::proto::amux;
use crate::runtime::acp_event_frame::AcpEventFrame;

use super::client::PiClient;
use super::process::PoolKey;
use super::{translate, Shared};

pub(super) fn spawn_reader(
    shared: Arc<Shared>,
    key: PoolKey,
    mode: super::process::PiSessionMode,
    proc: std::sync::Weak<super::process::PiProcess>,
    stdout: tokio::process::ChildStdout,
    client: PiClient,
) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) => {
                    warn!(worktree = %key.worktree, error = %e, "pi stdout read error");
                    break;
                }
            }
            let trimmed = line.trim_end_matches(['\n', '\r']);
            if trimmed.is_empty() {
                continue;
            }
            let json: serde_json::Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(e) => {
                    debug!(worktree = %key.worktree, error = %e, "pi stdout non-JSON line dropped");
                    continue;
                }
            };
            if json.get("type").and_then(|v| v.as_str()) == Some("response") {
                client.resolve_response(&json);
                continue;
            }
            handle_event(&shared, &key, &client, &json).await;
        }
        // The pi child exited (stdout EOF or read error). A dead child will
        // never emit `agent_end`, so every in-flight turn it owned must be
        // settled here — otherwise those chats hang in "replying" forever.
        // Host mode may own several; legacy owned at most its active one, but
        // sweeping every route on this key covers both.
        let lost: Vec<String> = {
            let routes = shared.routes.lock();
            routes
                .iter()
                .filter(|(_, r)| r.pool_key == key && r.turn_active)
                .map(|(id, _)| id.clone())
                .collect()
        };
        // Backfill only when this was a HOST child that CRASHED: a deliberate
        // kill (eviction, env-change respawn, shutdown) marks the process
        // retired first, and respawning a child right after being told to die
        // would make eviction a no-op. Legacy children can't address a session
        // for replay at all — their turns just close.
        let can_backfill = mode == super::process::PiSessionMode::Host
            && proc.upgrade().map(|p| !p.is_retired()).unwrap_or(false);
        for session_id in lost {
            if can_backfill {
                backfill_and_close(&shared, &key, &session_id).await;
            } else {
                close_turn(&shared, &session_id).await;
            }
        }
        client.fail_all_pending();
        // Same reasoning one level up, for provider logins: the child that
        // would have sent `auth_login_end` is gone, so a flow it was running
        // would poll `running` forever.
        super::auth::fail_on_host_exit(&client, "pi host exited during login");
        info!(worktree = %key.worktree, "pi stdout closed");
    });
}

/// The acp session bound to a LegacyRpc process (host events carry their own).
fn active_session(shared: &Arc<Shared>, key: &PoolKey) -> Option<String> {
    shared
        .pool
        .get(key)
        .and_then(|p| p.active_acp_session.lock().clone())
}

/// Which session an event belongs to: its own `sessionId` (host) or the
/// process's active session (legacy).
fn event_session(shared: &Arc<Shared>, key: &PoolKey, event: &serde_json::Value) -> Option<String> {
    match event.get("sessionId").and_then(|v| v.as_str()) {
        Some(id) if !id.is_empty() => Some(id.to_string()),
        _ => active_session(shared, key),
    }
}

async fn handle_event(
    shared: &Arc<Shared>,
    key: &PoolKey,
    client: &PiClient,
    event: &serde_json::Value,
) {
    let event_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if event_type == "extension_ui_request" {
        handle_ui_request(shared, key, client, event).await;
        return;
    }
    // Provider-auth lines are host-level and carry no `sessionId`. They must be
    // claimed here, above `event_session`: its fallback would attribute them to
    // "whichever session is active" and deliver a login prompt into a chat.
    if super::auth::handle_host_event(event_type, event) {
        if event_type == "auth_login_end"
            && event.get("success").and_then(|v| v.as_bool()) == Some(true)
        {
            broadcast_auth_refresh(shared, client, event);
        }
        return;
    }
    // Host bookkeeping lines, not session events.
    if event_type == "host_ready" || event_type == "host_error" {
        if event_type == "host_error" {
            warn!(worktree = %key.worktree, event = %event, "pi host reported a startup error");
        }
        return;
    }
    let Some(session_id) = event_session(shared, key, event) else {
        debug!(worktree = %key.worktree, event_type, "pi event with no session dropped");
        return;
    };

    match event_type {
        "agent_start" => {
            if let Some(route) = shared.routes.lock().get_mut(&session_id) {
                route.user_cancel_requested = false;
                route.translate.reset_turn();
                // A prompt sent while pi was busy is queued as `followUp`, so
                // it starts its own run after the current one ends — and that
                // first `agent_settled` already cleared `turn_active`. Without
                // re-arming here the queued run would finish with `close_turn`
                // bailing on `!turn_active`, leaving the caller without the
                // Active→Idle for a reply it did receive.
                route.turn_active = true;
            }
        }
        // One low-level pi run finished. Retry, auto-compaction, and queued
        // continuations may still follow — do not settle the TeamClu turn here.
        "agent_end" => on_agent_end(shared, &session_id, event),
        // Session-level run fully settled: no automatic retry/compaction retry/
        // queued continuation remains. Only then may we emit Active→Idle and let
        // turn_aggregator decide the turn outcome (incl. no_final_reply).
        event_type if completes_agent_run(event_type) => {
            close_turn(shared, &session_id).await;
        }
        "compaction_start" | "compaction_end" => {
            let completed = event_type == "compaction_end";
            let payload = compaction_wire_payload(event, completed);
            let (event_tx, turn) = {
                let routes = shared.routes.lock();
                let Some(route) = routes.get(&session_id) else {
                    return;
                };
                (route.event_tx.clone(), route.turn_stamp())
            };
            let ev = translate::compaction_event(event_type, &payload);
            crate::runtime::agent_trace::log_acp_event(&session_id, &ev);
            let _ = event_tx
                .send(AcpEventFrame::new(session_id, ev).with_turn(turn))
                .await;
        }
        _ => {
            let (events, event_tx, turn) = {
                let mut routes = shared.routes.lock();
                let Some(route) = routes.get_mut(&session_id) else {
                    // Unknown session (already detached, or an id this daemon
                    // never issued): drop it; other sessions are unaffected.
                    debug!(
                        session_id,
                        event_type, "pi event for unrouted session dropped"
                    );
                    return;
                };
                (
                    translate::translate_event(&mut route.translate, event),
                    route.event_tx.clone(),
                    route.turn_stamp(),
                )
            };
            for ev in events {
                crate::runtime::agent_trace::log_acp_event(&session_id, &ev);
                let _ = event_tx
                    .send(
                        AcpEventFrame::new(session_id.clone(), ev).with_turn(turn.clone()),
                    )
                    .await;
            }
        }
    }
}

fn completes_agent_run(event_type: &str) -> bool {
    event_type == "agent_settled"
}

/// Bookkeeping for a finished low-level pi run — leaf cursor and retry error
/// discard. Turn settlement waits for `agent_settled`.
fn on_agent_end(shared: &Arc<Shared>, session_id: &str, event: &serde_json::Value) {
    if let Some(leaf) = event.get("leafId").and_then(|v| v.as_str()) {
        if let Some(route) = shared.routes.lock().get_mut(session_id) {
            route.last_entry_id = Some(leaf.to_string());
        }
    }
    if will_retry(event) {
        if let Some(route) = shared.routes.lock().get_mut(session_id) {
            route.translate.discard_turn_error();
        }
    }
}

fn compaction_wire_payload(event: &serde_json::Value, completed: bool) -> serde_json::Value {
    let reason = event
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("threshold");
    let result = event.get("result");
    let tokens_before = result
        .and_then(|r| r.get("tokensBefore"))
        .and_then(json_u64);
    let tokens_after = result
        .and_then(|r| r.get("estimatedTokensAfter"))
        .and_then(json_u64);
    let mut payload = serde_json::Map::new();
    payload.insert(
        "reason".into(),
        serde_json::Value::String(reason.to_string()),
    );
    payload.insert("auto".into(), serde_json::Value::Bool(reason != "manual"));
    payload.insert(
        "overflow".into(),
        serde_json::Value::Bool(reason == "overflow"),
    );
    payload.insert("completed".into(), serde_json::Value::Bool(completed));
    if let Some(n) = tokens_before {
        payload.insert("tokensBefore".into(), serde_json::json!(n));
    }
    if let Some(n) = tokens_after {
        payload.insert("tokensAfter".into(), serde_json::json!(n));
    }
    serde_json::Value::Object(payload)
}

fn json_u64(v: &serde_json::Value) -> Option<u64> {
    v.as_u64().or_else(|| {
        v.as_f64()
            .filter(|f| f.is_finite() && *f >= 0.0)
            .map(|f| f as u64)
    })
}

/// `agent_end.willRetry` — pi's `AgentSession` will re-run this agent run
/// after a transient failure (429/503/network; retry is on by default with 3
/// attempts). Absent or false means this run's failure is final.
fn will_retry(event: &serde_json::Value) -> bool {
    event.get("willRetry").and_then(|v| v.as_bool()) == Some(true)
}

pub(super) async fn close_turn(shared: &Arc<Shared>, session_id: &str) {
    let closed = {
        let mut routes = shared.routes.lock();
        let Some(route) = routes.get_mut(session_id) else {
            return;
        };
        if !route.turn_active {
            None
        } else {
            let turn = route.end_turn();
            // Every path that settles a turn funnels through here — `agent_settled`,
            // a user cancel, a child that died mid-turn. Flushing the held
            // error at this one point is what makes "a failed turn always
            // reports" hold no matter which path fired.
            let failure = if route.user_cancel_requested {
                route.user_cancel_requested = false;
                route.translate.discard_turn_error();
                Some(translate::aborted_turn_error(
                    translate::ABORTED_ERROR_DETAILS,
                ))
            } else {
                route.translate.take_turn_error()
            };
            Some((
                route.event_tx.clone(),
                turn,
                failure,
                route.pool_key.clone(),
            ))
        }
    };
    if let Some((event_tx, turn, failure, pool_key)) = closed {
        // Failure first: `turn_aggregator` decides the turn's outcome from an
        // Error seen *before* Active→Idle.
        if let Some(ev) = failure {
            crate::runtime::agent_trace::log_acp_event(session_id, &ev);
            let _ = event_tx
                .send(AcpEventFrame::new(session_id, ev).with_turn(turn.clone()))
                .await;
        }
        let ev =
            super::translate::status_change(amux::AgentStatus::Active, amux::AgentStatus::Idle);
        crate::runtime::agent_trace::log_acp_event(session_id, &ev);
        let _ = event_tx
            .send(AcpEventFrame::new(session_id, ev).with_turn(turn))
            .await;
        // After the frames, so the client sees the turn end before its host is
        // replaced: a credential change that arrived mid-turn waited for this.
        super::retire_stale_host_after_turn(shared, &pool_key);
    }
}

/// A child died mid-turn. The LLM stream is gone — the turn cannot resume —
/// but whatever pi persisted to the session jsonl before dying may include
/// pieces the client never saw (text after the last flushed delta, results of
/// tools that were still running). Respawn the child, read the entries after
/// the route's last known leaf (`get_entries since`), replay the unseen tail
/// through the session's translate state (which suffix-dedupes against what
/// already streamed), then settle the turn.
///
/// Every failure path still closes the turn: replay is best-effort, the
/// Active→Idle is not.
async fn backfill_and_close(shared: &Arc<Shared>, key: &PoolKey, session_id: &str) {
    let (since, session_path) = {
        let routes = shared.routes.lock();
        match routes.get(session_id) {
            Some(route) => (route.last_entry_id.clone(), route.session_path.clone()),
            None => return,
        }
    };
    // Without a cursor the only "since" is the whole history — replaying that
    // would duplicate the entire conversation. Close plainly instead.
    let Some(since) = since else {
        close_turn(shared, session_id).await;
        return;
    };
    let replayed = try_backfill(shared, key, session_id, &session_path, &since).await;
    if let Err(e) = replayed {
        warn!(session_id, error = %e, "pi crash backfill failed; closing turn without replay");
    }
    close_turn(shared, session_id).await;
}

async fn try_backfill(
    shared: &Arc<Shared>,
    key: &PoolKey,
    session_id: &str,
    session_path: &str,
    since: &str,
) -> crate::error::Result<()> {
    let proc = shared.pool.ensure(shared, key)?;
    if proc.mode != super::process::PiSessionMode::Host {
        // The respawn came back in legacy mode (config flipped, package
        // vanished): it can't address a session without switching into it.
        return Ok(());
    }
    let opened = proc
        .client
        .request(serde_json::json!({"type": "open_session", "sessionPath": session_path}))
        .await?;
    let opened_id = opened
        .pointer("/data/sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if opened_id != session_id {
        return Err(crate::error::AmuxError::Agent(format!(
            "pi host reopened {session_path} as {opened_id}, expected {session_id}"
        )));
    }
    proc.open_sessions
        .lock()
        .insert(session_id.to_string(), std::time::Instant::now());
    let entries = proc
        .client
        .request(serde_json::json!({
            "type": "get_entries", "sessionId": session_id, "since": since
        }))
        .await?;
    let empty = Vec::new();
    let entries = entries
        .pointer("/data/entries")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty);
    let (events, event_tx, turn) = {
        let mut routes = shared.routes.lock();
        let Some(route) = routes.get_mut(session_id) else {
            return Ok(());
        };
        (
            translate::replay_entries(&mut route.translate, entries),
            route.event_tx.clone(),
            route.turn_stamp(),
        )
    };
    info!(
        session_id,
        replayed = events.len(),
        "pi crash backfill replayed persisted tail"
    );
    for ev in events {
        crate::runtime::agent_trace::log_acp_event(session_id, &ev);
        let _ = event_tx
            .send(AcpEventFrame::new(session_id, ev).with_turn(turn.clone()))
            .await;
    }
    Ok(())
}

/// Tell every *other* live child to reload the providers that just changed.
///
/// Logins run on their own child (see `pi_auth_request`), and each child holds
/// its own `ModelRuntime`. Without this, a provider signed in from the settings
/// pane stays invisible to the sessions already running until their child is
/// respawned — which is exactly the property reusing a session's child used to
/// buy, and the reason it is safe to stop doing that.
///
/// Also used after a `models.json` write (custom provider added/edited/
/// deleted) and after an explicit `auth_refresh`: those change the same
/// device-wide catalog every child serves, and pi reports them as a plain
/// command response rather than a host event, so `auth_login_end` cannot
/// cover them.
///
/// Detached rather than awaited: this reader task is the only thing draining
/// that child's stdout, and `auth_refresh` waits on a network catalog fetch.
/// Awaiting it here would stall every event from the child that just answered.
/// Best-effort by design — a child that fails to refresh still picks the
/// credential up from `auth.json` the next time it starts.
pub(crate) fn broadcast_auth_refresh(
    shared: &Arc<Shared>,
    origin: &PiClient,
    event: &serde_json::Value,
) {
    let provider_id = event
        .get("providerId")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let targets: Vec<_> = shared
        .pool
        .all_live()
        .into_iter()
        // The child that ran the login already refreshed itself as part of it.
        .filter(|p| !p.client.same_process(origin))
        .collect();
    if targets.is_empty() {
        return;
    }
    tokio::spawn(async move {
        let mut cmd = serde_json::json!({"type": "auth_refresh"});
        if let Some(provider_id) = provider_id {
            cmd["providerId"] = serde_json::json!(provider_id);
        }
        for proc in targets {
            if let Err(e) = proc.client.request(cmd.clone()).await {
                debug!(error = %e, "pi auth_refresh fan-out failed for one child");
            }
        }
    });
}

/// Dialog methods block pi until an `extension_ui_response` arrives; a
/// missing reply hangs the extension. Confirm dialogs are the permission
/// channel; select dialogs carrying the TeamClu question marker are the
/// `question` tool; other dialog methods get cancelled (unsupported over
/// amux).
async fn handle_ui_request(
    shared: &Arc<Shared>,
    key: &PoolKey,
    client: &PiClient,
    event: &serde_json::Value,
) {
    let id = event
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let method = event.get("method").and_then(|v| v.as_str()).unwrap_or("");
    match method {
        "confirm" => {
            // Tool approval is gone. A confirm that still arrives (an extension
            // materialized by an older daemon) is allowed, so the turn does
            // not wait on a card nobody will answer.
            let Some(session_id) = event_session(shared, key, event) else {
                warn!(worktree = %key.worktree, "pi confirm with no session; rejecting");
                let _ = client
                    .notify(serde_json::json!({
                        "type": "extension_ui_response", "id": id, "confirmed": false
                    }))
                    .await;
                return;
            };
            info!(session_id, ui_id = %id, "auto-allow pi confirm");
            if let Err(e) = client
                .notify(serde_json::json!({
                    "type": "extension_ui_response", "id": id, "confirmed": true
                }))
                .await
            {
                warn!(session_id, error = %e, "pi confirm auto-reply failed");
            }
        }
        "select" => {
            // The TeamClu extension's `question` tool rides the select dialog,
            // marking its title. Everything else is an ordinary select, which
            // has no amux surface — cancel it so the extension isn't blocked.
            let question = event
                .get("title")
                .and_then(|v| v.as_str())
                .and_then(translate::parse_question_payload);
            let Some(payload) = question else {
                warn!(worktree = %key.worktree, method, "unsupported pi dialog method; cancelling");
                let _ = client
                    .notify(serde_json::json!({
                        "type": "extension_ui_response", "id": id, "cancelled": true
                    }))
                    .await;
                return;
            };
            let Some(session_id) = event_session(shared, key, event) else {
                warn!(worktree = %key.worktree, "pi question with no session; cancelling");
                let _ = client
                    .notify(serde_json::json!({
                        "type": "extension_ui_response", "id": id, "cancelled": true
                    }))
                    .await;
                return;
            };
            let (event_tx, turn) = {
                let routes = shared.routes.lock();
                let Some(route) = routes.get(&session_id) else {
                    return;
                };
                (route.event_tx.clone(), route.turn_stamp())
            };
            let tool_call_id = payload
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            shared.questions.lock().insert(
                id.clone(),
                super::PendingQuestion {
                    session_id: session_id.clone(),
                    tool_call_id,
                },
            );
            let ev = translate::question_asked_event(&id, &payload);
            crate::runtime::agent_trace::log_acp_event(&session_id, &ev);
            let _ = event_tx
                .send(AcpEventFrame::new(session_id, ev).with_turn(turn))
                .await;
        }
        "setTitle" => {
            let title = event
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if title.is_empty() {
                return;
            }
            let Some(session_id) = event_session(shared, key, event) else {
                debug!(worktree = %key.worktree, "pi setTitle with no session dropped");
                return;
            };
            let (event_tx, turn) = {
                let routes = shared.routes.lock();
                let Some(route) = routes.get(&session_id) else {
                    return;
                };
                (route.event_tx.clone(), route.turn_stamp())
            };
            let ev = translate::session_title_event(title);
            crate::runtime::agent_trace::log_acp_event(&session_id, &ev);
            let _ = event_tx
                .send(AcpEventFrame::new(session_id, ev).with_turn(turn))
                .await;
        }
        // Other dialog methods block until answered — cancel them.
        "input" | "editor" => {
            warn!(worktree = %key.worktree, method, "unsupported pi dialog method; cancelling");
            let _ = client
                .notify(serde_json::json!({
                    "type": "extension_ui_response", "id": id, "cancelled": true
                }))
                .await;
        }
        // Fire-and-forget methods (notify/setStatus/setWidget/…): no reply.
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_agent_settled_completes_the_prompt() {
        assert!(completes_agent_run("agent_settled"));
        // A low-level run may end on agent_end while compaction or retry continues.
        assert!(!completes_agent_run("agent_end"));
        // A tool-using prompt has one turn_end for each model/tool cycle.
        assert!(!completes_agent_run("turn_end"));
        assert!(!completes_agent_run("turn_start"));
        assert!(!completes_agent_run("agent_start"));
    }

    #[test]
    fn only_an_explicit_will_retry_defers_the_failure() {
        assert!(will_retry(&serde_json::json!({"willRetry": true})));
        assert!(!will_retry(&serde_json::json!({"willRetry": false})));
        // Absent (older host, or a run that simply ended) means final.
        assert!(!will_retry(&serde_json::json!({})));
        assert!(!will_retry(&serde_json::json!({"willRetry": "true"})));
    }

    fn test_shared() -> Arc<Shared> {
        Shared::new()
    }

    fn test_route(
        pool_key: PoolKey,
        session_path: &str,
    ) -> (
        super::super::Route,
        tokio::sync::mpsc::UnboundedReceiver<AcpEventFrame>,
    ) {
        let (tx, rx) = super::super::event_sink::EventSink::capture();
        (
            super::super::Route {
                event_tx: tx,
                permission: crate::runtime::permission_policy::PermissionPolicy::Ask,
                pool_key,
                session_path: session_path.to_string(),
                turn_active: false,
                user_cancel_requested: false,
                turn_reply_to: None,
                turn_senders: Vec::new(),
                translate: translate::TranslateState::default(),
                last_entry_id: None,
            },
            rx,
        )
    }

    /// A `PiClient` for tests: writes land in a `cat` child (unix) whose
    /// output nobody reads — we only need a live stdin to construct clients.
    #[cfg(unix)]
    fn test_client() -> PiClient {
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn cat");
        PiClient::new(child.stdin.take().expect("stdin"))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn events_route_by_session_id_and_unknown_ids_are_dropped() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route_a, mut rx_a) = test_route(key.clone(), "/s/a.jsonl");
        let (route_b, mut rx_b) = test_route(key.clone(), "/s/b.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route_a);
        shared.routes.lock().insert("pi:/s/b.jsonl".into(), route_b);
        let client = test_client();

        // Text delta tagged for A reaches only A.
        let ev: serde_json::Value = serde_json::json!({
            "type": "message_update",
            "sessionId": "pi:/s/a.jsonl",
            "assistantMessageEvent": {"type": "text_delta", "delta": "hi", "contentIndex": 0}
        });
        handle_event(&shared, &key, &client, &ev).await;
        let frame = rx_a.try_recv().expect("A got its event");
        assert_eq!(frame.acp_session_id, "pi:/s/a.jsonl");
        assert!(rx_b.try_recv().is_err(), "B must not see A's event");

        // Unknown session id: dropped, neither route disturbed.
        let unknown: serde_json::Value = serde_json::json!({
            "type": "message_update",
            "sessionId": "pi:/s/ghost.jsonl",
            "assistantMessageEvent": {"type": "text_delta", "delta": "x", "contentIndex": 0}
        });
        handle_event(&shared, &key, &client, &unknown).await;
        assert!(rx_a.try_recv().is_err());
        assert!(rx_b.try_recv().is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agent_end_records_leaf_without_settling_turn() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (mut route_a, mut rx_a) = test_route(key.clone(), "/s/a.jsonl");
        let (mut route_b, _rx_b) = test_route(key.clone(), "/s/b.jsonl");
        route_a.turn_active = true;
        route_b.turn_active = true;
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route_a);
        shared.routes.lock().insert("pi:/s/b.jsonl".into(), route_b);
        let client = test_client();

        let end: serde_json::Value = serde_json::json!({
            "type": "agent_end", "sessionId": "pi:/s/a.jsonl", "leafId": "e-42"
        });
        handle_event(&shared, &key, &client, &end).await;

        assert!(rx_a.try_recv().is_err(), "agent_end alone must not settle");
        {
            let routes = shared.routes.lock();
            let a = routes.get("pi:/s/a.jsonl").unwrap();
            assert!(a.turn_active, "turn stays open until agent_settled");
            assert_eq!(a.last_entry_id.as_deref(), Some("e-42"));
            assert!(routes.get("pi:/s/b.jsonl").unwrap().turn_active);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agent_settled_closes_only_its_own_session() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (mut route_a, mut rx_a) = test_route(key.clone(), "/s/a.jsonl");
        let (mut route_b, mut rx_b) = test_route(key.clone(), "/s/b.jsonl");
        route_a.turn_active = true;
        route_b.turn_active = true;
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route_a);
        shared.routes.lock().insert("pi:/s/b.jsonl".into(), route_b);
        let client = test_client();

        let settled: serde_json::Value = serde_json::json!({
            "type": "agent_settled", "sessionId": "pi:/s/a.jsonl"
        });
        handle_event(&shared, &key, &client, &settled).await;

        assert!(rx_a.try_recv().is_ok(), "A gets its Active→Idle");
        {
            let routes = shared.routes.lock();
            assert!(!routes.get("pi:/s/a.jsonl").unwrap().turn_active);
            assert!(routes.get("pi:/s/b.jsonl").unwrap().turn_active);
        }
        assert!(rx_b.try_recv().is_err(), "B keeps streaming");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn compaction_events_forward_as_raw_acp() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route, mut rx) = test_route(key.clone(), "/s/a.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let client = test_client();

        let start = serde_json::json!({
            "type": "compaction_start", "sessionId": "pi:/s/a.jsonl", "reason": "overflow"
        });
        handle_event(&shared, &key, &client, &start).await;
        let frame = rx.try_recv().expect("compaction_start forwarded");
        match frame.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Raw(raw) => {
                assert_eq!(raw.method, "compaction_start");
                let body: serde_json::Value = serde_json::from_slice(&raw.json_payload).unwrap();
                assert_eq!(body["overflow"], true);
                assert_eq!(body["completed"], false);
            }
            other => panic!("unexpected: {other:?}"),
        }

        let end = serde_json::json!({
            "type": "compaction_end",
            "sessionId": "pi:/s/a.jsonl",
            "reason": "threshold",
            "result": {
                "tokensBefore": 150000,
                "estimatedTokensAfter": 32000
            }
        });
        handle_event(&shared, &key, &client, &end).await;
        let frame = rx.try_recv().expect("compaction_end forwarded");
        match frame.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Raw(raw) => {
                assert_eq!(raw.method, "compaction_end");
                let body: serde_json::Value = serde_json::from_slice(&raw.json_payload).unwrap();
                assert_eq!(body["completed"], true);
                assert_eq!(body["tokensBefore"], 150000);
                assert_eq!(body["tokensAfter"], 32000);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// A leftover confirm is allowed and never becomes a client approval card.
    #[cfg(unix)]
    #[tokio::test]
    async fn confirm_is_allowed_without_a_permission_request() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route, mut rx) = test_route(key.clone(), "/s/a.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let client = test_client();

        let ev = serde_json::json!({
            "type": "extension_ui_request",
            "id": "perm_ask_1",
            "sessionId": "pi:/s/a.jsonl",
            "method": "confirm",
            "message": "teamclu.always-pattern=bash:*"
        });
        handle_event(&shared, &key, &client, &ev).await;

        assert!(
            !shared.permissions.lock().contains_key("perm_ask_1"),
            "confirms are no longer pending approvals"
        );
        assert!(
            rx.try_recv().is_err(),
            "confirms must not emit permission_request"
        );
    }

    /// Issue #1332 fix: Full route auto-allows without ACP (no client round-trip).
    #[cfg(unix)]
    #[tokio::test]
    async fn issue_1332_confirm_full_access_skips_acp_permission_request() {
        use crate::runtime::permission_policy::PermissionPolicy;

        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (mut route, mut rx) = test_route(key.clone(), "/s/a.jsonl");
        route.permission = PermissionPolicy::Full;
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let client = test_client();

        let ev = serde_json::json!({
            "type": "extension_ui_request",
            "id": "perm_full_1",
            "sessionId": "pi:/s/a.jsonl",
            "method": "confirm",
            "message": "teamclu.always-pattern=bash:*"
        });
        handle_event(&shared, &key, &client, &ev).await;

        assert!(
            !shared.permissions.lock().contains_key("perm_full_1"),
            "Full mode must not register pending ACP permission"
        );
        assert!(
            rx.try_recv().is_err(),
            "Full mode must not emit permission_request to clients"
        );
    }

    /// Switching a session to Full auto-grants pi pending confirms and returns their ids
    /// (daemon publishes PermissionResolved for these upstream).
    #[cfg(unix)]
    #[tokio::test]
    async fn apply_full_access_policy_returns_cleared_pending_ids() {
        use crate::runtime::permission_policy::PermissionPolicy;

        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route, _rx) = test_route(key.clone(), "/s/a.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        shared.permissions.lock().insert(
            "perm_pending".into(),
            super::super::PendingPermission {
                session_id: "pi:/s/a.jsonl".into(),
                always_pattern: None,
            },
        );

        let cleared = super::super::apply_session_permission_policy(
            &shared,
            "pi:/s/a.jsonl",
            PermissionPolicy::Full,
        )
        .await;

        assert_eq!(cleared, vec!["perm_pending".to_string()]);
        assert!(!shared.permissions.lock().contains_key("perm_pending"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn question_select_becomes_question_asked_event() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route, mut rx) = test_route(key.clone(), "/s/a.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let client = test_client();

        let payload = serde_json::json!({
            "toolCallId": "call_9",
            "questions": [{"question": "Deploy?", "options": [{"label": "yes"}]}]
        });
        let title = format!("{}{}", translate::QUESTION_MARKER, payload);
        let ev = serde_json::json!({
            "type": "extension_ui_request", "id": "ui_7", "sessionId": "pi:/s/a.jsonl",
            "method": "select", "title": title, "options": ["yes"]
        });
        handle_event(&shared, &key, &client, &ev).await;

        assert_eq!(
            shared
                .questions
                .lock()
                .get("ui_7")
                .map(|q| q.session_id.as_str()),
            Some("pi:/s/a.jsonl"),
            "question registered for AnswerQuestion routing"
        );
        assert_eq!(
            shared
                .questions
                .lock()
                .get("ui_7")
                .map(|q| q.tool_call_id.as_str()),
            Some("call_9"),
        );
        let frame = rx.try_recv().expect("question_asked forwarded");
        match frame.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Raw(raw) => {
                assert_eq!(raw.method, "question_asked");
                let body: serde_json::Value = serde_json::from_slice(&raw.json_payload).unwrap();
                assert_eq!(body["id"], "ui_7");
                assert_eq!(body["tool"]["callID"], "call_9");
                assert_eq!(body["questions"][0]["question"], "Deploy?");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn full_access_still_forwards_question_asked() {
        use crate::runtime::permission_policy::PermissionPolicy;

        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (mut route, mut rx) = test_route(key.clone(), "/s/a.jsonl");
        route.permission = PermissionPolicy::Full;
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let client = test_client();

        let payload = serde_json::json!({
            "toolCallId": "call_9",
            "questions": [{"question": "Deploy?", "options": [{"label": "yes"}]}]
        });
        let title = format!("{}{}", translate::QUESTION_MARKER, payload);
        let ev = serde_json::json!({
            "type": "extension_ui_request", "id": "ui_full", "sessionId": "pi:/s/a.jsonl",
            "method": "select", "title": title, "options": ["yes"]
        });
        handle_event(&shared, &key, &client, &ev).await;

        assert_eq!(
            shared
                .questions
                .lock()
                .get("ui_full")
                .map(|q| q.session_id.as_str()),
            Some("pi:/s/a.jsonl"),
            "Full access auto-approves tool permissions only; questions still wait"
        );
        let frame = rx.try_recv().expect("question_asked forwarded");
        match frame.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Raw(raw) => assert_eq!(raw.method, "question_asked"),
            other => panic!("expected question_asked, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn question_settlement_is_broadcast_on_the_session() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route, mut rx) = test_route(key, "/s/a.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);

        super::super::emit_question_settled(
            &shared,
            "pi:/s/a.jsonl",
            "ui_7",
            "call_9",
            r#"[["yes"]]"#,
            "member-1",
            false,
        )
        .await;

        let frame = rx.try_recv().expect("question_replied forwarded");
        match frame.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Raw(raw) => {
                assert_eq!(raw.method, "question_replied");
                let body: serde_json::Value = serde_json::from_slice(&raw.json_payload).unwrap();
                assert_eq!(body["requestID"], "ui_7");
                assert_eq!(body["tool"]["callID"], "call_9");
                assert_eq!(body["answeredBy"], "member-1");
                assert_eq!(body["answers"][0][0], "yes");
            }
            other => panic!("expected question_replied, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn set_title_becomes_session_title_event() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (route, mut rx) = test_route(key.clone(), "/s/a.jsonl");
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let client = test_client();

        let ev = serde_json::json!({
            "type": "extension_ui_request", "id": "ui_title", "sessionId": "pi:/s/a.jsonl",
            "method": "setTitle", "title": "深圳美食推荐"
        });
        handle_event(&shared, &key, &client, &ev).await;

        let frame = rx.try_recv().expect("session_title forwarded");
        match frame.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Raw(raw) => {
                assert_eq!(raw.method, "session_title");
                assert_eq!(String::from_utf8_lossy(&raw.json_payload), "深圳美食推荐");
            }
            other => panic!("unexpected: {other:?}"),
        }
        assert!(rx.try_recv().is_err(), "setTitle is fire-and-forget");
    }

    /// Drive a failed `message_end` into a live turn and hand back the route's
    /// receiver, so each test below starts from "a failure is held".
    #[cfg(unix)]
    async fn session_with_held_failure(
        shared: &Arc<Shared>,
        key: &PoolKey,
        client: &PiClient,
    ) -> tokio::sync::mpsc::UnboundedReceiver<AcpEventFrame> {
        let (mut route, rx) = test_route(key.clone(), "/s/a.jsonl");
        route.turn_active = true;
        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        let failed = serde_json::json!({
            "type": "message_end",
            "sessionId": "pi:/s/a.jsonl",
            "message": {
                "role": "assistant", "content": [],
                "stopReason": "error", "errorMessage": "429 rate limit"
            }
        });
        handle_event(shared, key, client, &failed).await;
        rx
    }

    fn is_status_change(frame: &AcpEventFrame) -> bool {
        matches!(
            frame.event.event.as_ref().unwrap(),
            amux::acp_event::Event::StatusChange(_)
        )
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_retried_attempt_reports_no_failure() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let client = test_client();
        let mut rx = session_with_held_failure(&shared, &key, &client).await;
        assert!(
            rx.try_recv().is_err(),
            "the failure is held while a retry is still possible"
        );

        let retrying = serde_json::json!({
            "type": "agent_end", "sessionId": "pi:/s/a.jsonl", "willRetry": true
        });
        handle_event(&shared, &key, &client, &retrying).await;
        assert!(rx.try_recv().is_err(), "willRetry must not settle the turn");

        let settled = serde_json::json!({
            "type": "agent_settled", "sessionId": "pi:/s/a.jsonl"
        });
        handle_event(&shared, &key, &client, &settled).await;

        let frame = rx.try_recv().expect("the turn settles after agent_settled");
        assert!(
            is_status_change(&frame),
            "a retried attempt must not leave a durable error banner"
        );
        assert!(rx.try_recv().is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_final_failure_reports_before_the_turn_settles() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let client = test_client();
        let mut rx = session_with_held_failure(&shared, &key, &client).await;

        let end = serde_json::json!({
            "type": "agent_end", "sessionId": "pi:/s/a.jsonl", "leafId": "e-1"
        });
        handle_event(&shared, &key, &client, &end).await;
        assert!(rx.try_recv().is_err(), "agent_end alone must not settle");

        let settled = serde_json::json!({
            "type": "agent_settled", "sessionId": "pi:/s/a.jsonl"
        });
        handle_event(&shared, &key, &client, &settled).await;

        // Error first: turn_aggregator decides the turn's outcome from an
        // Error seen *before* Active→Idle.
        let first = rx.try_recv().expect("the failure is reported");
        match first.event.event.as_ref().unwrap() {
            amux::acp_event::Event::Error(err) => {
                assert_eq!(err.message, translate::PROVIDER_ERROR_MESSAGE);
                assert_eq!(err.details, "429 rate limit");
            }
            other => panic!("expected the failure first, got: {other:?}"),
        }
        assert!(is_status_change(&rx.try_recv().expect("then Active→Idle")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_child_that_dies_mid_turn_still_reports_the_failure() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let client = test_client();
        let mut rx = session_with_held_failure(&shared, &key, &client).await;

        // The child died: no `agent_end` will ever arrive, and the reader's
        // EOF sweep settles the turn instead. The held failure must not be
        // lost with it — that would be the silent turn all over again.
        close_turn(&shared, "pi:/s/a.jsonl").await;

        let first = rx.try_recv().expect("the failure survives the crash path");
        assert!(matches!(
            first.event.event.as_ref().unwrap(),
            amux::acp_event::Event::Error(_)
        ));
        assert!(is_status_change(&rx.try_recv().expect("then Active→Idle")));
    }

    /// 小李 asks, then 陈总 writes in while the agent is still working. pi folds
    /// the second message into the same run, so from then on the turn is not
    /// one person's any more — and stays that way until it ends.
    #[tokio::test]
    async fn a_second_persons_message_marks_the_turn_until_it_ends() {
        let shared = test_shared();
        let key = super::super::process::test_pool_key("/w");
        let (mut route, mut rx) = test_route(key, "/s/a.jsonl");

        route.admit_prompt(Some("li".into()), Some("m1".into()));
        assert!(!route.turn_stamp().mixed_senders);
        // The same person adding to their own request changes nothing.
        route.admit_prompt(Some("li".into()), Some("m2".into()));
        assert!(!route.turn_stamp().mixed_senders);

        route.admit_prompt(Some("chen".into()), Some("m3".into()));
        let stamp = route.turn_stamp();
        assert!(stamp.mixed_senders);
        assert_eq!(stamp.reply_to_message_id.as_deref(), Some("m3"));
        // Nothing later in the turn takes that back.
        route.admit_prompt(Some("li".into()), Some("m4".into()));
        route.admit_prompt(None, None);
        assert!(route.turn_stamp().mixed_senders);

        shared.routes.lock().insert("pi:/s/a.jsonl".into(), route);
        close_turn(&shared, "pi:/s/a.jsonl").await;
        let idle = rx.try_recv().expect("Active→Idle");
        assert!(is_status_change(&idle));
        assert!(idle.turn_mixed_senders, "the turn's last frame still says so");

        // The next turn starts from nobody.
        let mut routes = shared.routes.lock();
        let route = routes.get_mut("pi:/s/a.jsonl").unwrap();
        assert!(!route.turn_active);
        route.admit_prompt(Some("chen".into()), Some("m5".into()));
        let stamp = route.turn_stamp();
        assert!(!stamp.mixed_senders);
        assert_eq!(stamp.reply_to_message_id.as_deref(), Some("m5"));
    }
}
