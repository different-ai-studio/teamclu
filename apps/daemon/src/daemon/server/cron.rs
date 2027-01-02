//! Cron-style prompt-await handling, extracted from `server.rs`.
//!
//! A "cron turn" is one ACP turn driven to completion for a logical
//! `session_key` (e.g. `"cron/<job_id>/<run_id>"`). The first turn for a key
//! creates a real cloud `sessions` row + spawns the ACP runtime; subsequent
//! turns reuse the cached `(cloud_session_id, acp_session_id)` pair.
//!
//! This is a child module of `daemon::server`, so the `impl DaemonServer`
//! block below can reach the server's private fields directly.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::oneshot;
use tokio::sync::Mutex as AsyncMutex;
use tracing::{info, warn};

use crate::daemon::prompt_await::parse_prompt_await_payload;
use crate::daemon::runtime_resolution::{agent_type_from_name, resolve_requested_agent_type};
use crate::runtime::RuntimeManager;

use super::DaemonServer;

/// Result of a background cron turn, sent from the spawned turn task back to the
/// active run loop for AgentReply persistence + sock reply. `reply_tx` rides
/// along because the reply is written by the loop (which owns `&self.teamclu`,
/// a non-`Send` field the persist step needs), not by the task.
/// Result of driving one cron ACP turn to completion (or budget exhaustion).
pub(crate) struct CronTurnOutcome {
    pub(crate) reply: crate::runtime::turn_aggregator::EmittedMessage,
    /// True when wall-clock or idle silence budget expired (possibly with salvaged text).
    pub(crate) timed_out: bool,
    /// The execution trace of `reply`'s turn. The turn task owns the event
    /// channel for the whole turn, so it records the trace itself rather than
    /// leaving it to the run loop, which only sees best-effort live copies.
    pub(crate) trace: Option<crate::runtime::turn_trace::TurnTrace>,
}

pub(crate) struct CronTurnDone {
    pub(crate) turn_result: anyhow::Result<CronTurnOutcome>,
    /// acp_session_id of the agent that ran the turn (for reply metadata lookup).
    pub(crate) acp_sid: String,
    /// Cloud `sessions.id` the reply is persisted against and returned to the client.
    pub(crate) remote_session_id: String,
    pub(crate) reply_tx: oneshot::Sender<String>,
}

/// One ACP event of a checked-out turn (cron or gateway), sent from the
/// turn task to the active run loop so it can reach `session/live`.
///
/// The turn task owns the agent's event channel for the whole turn, so
/// `poll_events` — and with it `forward_agent_event` — never sees these frames.
/// Publishing is what `forward_agent_event` would have done; it has to happen
/// on the loop because it needs `&self.teamclu`, which is not `Send`.
pub(crate) type CronTurnEvent = crate::runtime::CheckedOutTurnEvent;

/// Caches the `(cloud_session_id, acp_session_id)` pair for each cron logical
/// `session_key`.
///
/// `cloud_session_id` is what we return to the client and stamp into cron run
/// records; `acp_session_id` is what `RuntimeManager` needs to drive the turn.
/// Previously both were packed into a single `"<sb>|<acp>"` string inside a raw
/// `HashMap<String, String>`; storing the pair directly removes that fragile
/// encoding (and the "malformed entry" error path that came with it).
#[derive(Debug, Default)]
pub(crate) struct CronSessionCache {
    inner: HashMap<String, (String, String)>,
    /// Cloud `sessions.id` created eagerly by `cron-prepare-session`, before the
    /// (slow) ACP runtime spawn. Keyed by `session_key`. `handle_prompt_await`
    /// consumes this so it reuses the already-created cloud session instead of
    /// creating a second one. Lets the desktop stamp `session_id` into the run
    /// record — and navigate — seconds after "Run Now", without waiting for the
    /// runtime to cold-start.
    prepared: HashMap<String, String>,
}

impl CronSessionCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Returns the cached `(cloud_session_id, acp_session_id)` for `key`.
    pub(crate) fn get_pair(&self, key: &str) -> Option<(String, String)> {
        self.inner.get(key).cloned()
    }

    /// Caches the `(cloud_session_id, acp_session_id)` pair for `key`.
    pub(crate) fn insert_pair(
        &mut self,
        key: impl Into<String>,
        cloud_session_id: impl Into<String>,
        acp_session_id: impl Into<String>,
    ) {
        self.inner
            .insert(key.into(), (cloud_session_id.into(), acp_session_id.into()));
    }

    /// Records a pre-created cloud session id for `key` (see `prepared`).
    pub(crate) fn insert_prepared(
        &mut self,
        key: impl Into<String>,
        cloud_session_id: impl Into<String>,
    ) {
        self.prepared.insert(key.into(), cloud_session_id.into());
    }

    /// Returns the pre-created cloud session id for `key` without consuming it.
    pub(crate) fn get_prepared(&self, key: &str) -> Option<String> {
        self.prepared.get(key).cloned()
    }

    /// Removes and returns the pre-created cloud session id for `key`.
    pub(crate) fn take_prepared(&mut self, key: &str) -> Option<String> {
        self.prepared.remove(key)
    }

    pub(crate) fn remove_pair(&mut self, key: &str) {
        self.inner.remove(key);
    }

    /// Drop cached cloud + prepared entries for a reuse-session job.
    pub(crate) fn evict_reuse_job(&mut self, job_id: &str) {
        let key = format!("cron/{job_id}");
        self.inner.remove(&key);
        self.prepared.remove(&key);
    }
}

impl DaemonServer {
    fn drain_pending_cron_cache_evicts(&mut self) {
        for job_id in self.cron_service.take_pending_reuse_cache_evicts() {
            self.cron_sessions.evict_reuse_job(&job_id);
            tracing::debug!(job_id = %job_id, "cron: evicted reuse-session cache");
        }
    }

    async fn effective_shared_session_id(
        &self,
        reuse_session: bool,
        cron_job_id: &str,
        wire_shared_session_id: Option<&str>,
    ) -> Option<String> {
        if let Some(id) = wire_shared_session_id.filter(|s| !s.is_empty()) {
            return Some(id.to_string());
        }
        if !reuse_session {
            return None;
        }
        self.cron_service
            .get_job(cron_job_id)
            .await
            .and_then(|job| job.shared_session_id)
            .filter(|id| !id.is_empty())
    }

    /// Whether a cached or prepared cloud session id is still safe to bind.
    async fn cron_cloud_session_usable(
        &self,
        cloud_session_id: &str,
        team_id: &str,
        reuse_session: bool,
        shared_session_id: Option<&str>,
        cron_job_id: &str,
    ) -> bool {
        if reuse_session {
            if let Some(expected) = self
                .effective_shared_session_id(reuse_session, cron_job_id, shared_session_id)
                .await
            {
                if cloud_session_id != expected {
                    return false;
                }
            }
            match self
                .backend
                .cron_reuse_session_eligible(cloud_session_id, team_id, cron_job_id)
                .await
            {
                Ok(ok) => ok,
                Err(e) => {
                    warn!(
                        session_id = %cloud_session_id,
                        error = %e,
                        "cron: shared session eligibility check failed; cache not trusted"
                    );
                    false
                }
            }
        } else {
            self.backend
                .fetch_session_with_participants(cloud_session_id)
                .await
                .is_ok()
        }
    }

    /// Drive one ACP turn to completion for a cron-style session_key.
    ///
    /// On first hit for a session_key the daemon creates a real cloud
    /// `sessions` row (so AgentReply messages land somewhere the desktop UI's
    /// "view session" button can resolve), adds the daemon's primary agent +
    /// admin members as `session_participants`, then spawns the ACP runtime
    /// bound to that cloud session id. `cron_sessions` caches a
    /// `(remote_session_id, acp_session_id)` pair so subsequent turns reuse
    /// the same chat thread AND reach the same agent process.
    ///
    /// Returns `{text, session_id}` where `session_id` is the cloud session UUID —
    /// the client (cron scheduler) stores it in `CronRunRecord.session_id` so
    /// the desktop UI's "view session" button resolves to a real chat session.
    /// Set up a cron turn: resolve workspace/team, create-or-reuse the cloud
    /// session + spawn the ACP runtime, and persist the user prompt. Returns
    /// `(acp_session_id, cloud_session_id, prompt, wall_timeout, idle_timeout)`
    /// for the caller to
    /// drive. Split out of `handle_prompt_await` so the (fast, `&mut self`) setup
    /// runs on the main loop while the (slow) turn runs on a background task.
    async fn prepare_cron_turn(
        &mut self,
        payload: &serde_json::Value,
    ) -> anyhow::Result<(String, String, String, Duration, Duration)> {
        let parsed = parse_prompt_await_payload(payload)?;
        self.drain_pending_cron_cache_evicts();

        let permission = crate::runtime::PermissionPolicy::from_wire(
            parsed.permission_mode,
            crate::runtime::PermissionPolicy::Full,
        );
        let context = self
            .assemble_execution_context(
                parsed.working_directory.unwrap_or_default(),
                parsed.workspace_root,
                None,
                true,
                Some(permission),
            )
            .await
            .map_err(anyhow::Error::msg)?;

        // The daemon must have been onboarded (team_id present) before any
        // cron prompt can be honored — the gateway-session model expects a
        // team. Surface a clean error rather than panicking inside the
        // RuntimeManager call.
        let team_id = self
            .config
            .team_id
            .clone()
            .ok_or_else(|| anyhow::anyhow!("daemon has no team_id; run `amuxd init` first"))?;

        let cron_job_id = parsed
            .cron_job_id
            .as_deref()
            .or_else(|| Self::cron_job_id_from_session_key(parsed.session_key))
            .ok_or_else(|| anyhow::anyhow!("cron: could not resolve job id"))?;

        // Look up or create the per-session_key binding (cloud + acp session
        // ids). Stable keys (`cron/<jobId>` when the job reuses a session) hit
        // the cache; per-run keys (`cron/<jobId>/<runId>`) create each time.
        let mut cached_pair = self.cron_sessions.get_pair(parsed.session_key);
        if let Some((cloud, _acp)) = cached_pair.as_ref() {
            if !self
                .cron_cloud_session_usable(
                    cloud,
                    &team_id,
                    parsed.reuse_session,
                    parsed.shared_session_id.as_deref(),
                    cron_job_id,
                )
                .await
            {
                self.cron_sessions.remove_pair(parsed.session_key);
                cached_pair = None;
            }
        }

        let (remote_session_id, acp_sid): (String, String) = if let Some(pair) = cached_pair {
            pair
        } else {
            // Confirm we have a local primary agent runtime.
            let runtime_count = self.agents.lock().await.agent_count().await;
            if runtime_count == 0 {
                anyhow::bail!("no local agent runtime");
            }

            // Reuse the cloud session `cron-prepare-session` already created
            // for this run (the common path when Run Now goes through the
            // scheduler); otherwise create it now (e.g. scheduled runs).
            let sb_sid = match self.cron_sessions.take_prepared(parsed.session_key) {
                Some(prepared)
                    if self
                        .cron_cloud_session_usable(
                            &prepared,
                            &team_id,
                            parsed.reuse_session,
                            parsed.shared_session_id.as_deref(),
                            cron_job_id,
                        )
                        .await =>
                {
                    prepared
                }
                Some(_) => {
                    self.resolve_cron_cloud_session_id(
                        parsed.session_key,
                        parsed.job_name,
                        parsed.reuse_session,
                        parsed.shared_session_id.as_deref(),
                        cron_job_id,
                    )
                    .await?
                }
                None => {
                    self.resolve_cron_cloud_session_id(
                        parsed.session_key,
                        parsed.job_name,
                        parsed.reuse_session,
                        parsed.shared_session_id.as_deref(),
                        cron_job_id,
                    )
                    .await?
                }
            };

            // Resolve the job's pinned backend (if any) against the
            // daemon's configured agents. `None` (no agent_type on the
            // wire) keeps the "auto" behavior: RuntimeManager falls back to
            // default_agent_type. An explicit-but-unconfigured backend is
            // rerouted by resolve_requested_agent_type rather than failing.
            let agent_type_override = parsed
                .agent_type
                .and_then(agent_type_from_name)
                .map(resolve_requested_agent_type);

            let acp_sid = match self
                .create_cron_gateway_session(
                    &team_id,
                    parsed.session_key,
                    &sb_sid,
                    parsed.model_override.clone(),
                    context,
                    agent_type_override,
                )
                .await
            {
                Ok(acp_sid) => acp_sid,
                Err(e) => {
                    // Spawn failed after the cloud row exists. Put the id back
                    // so the caller can write the failure into that session
                    // instead of leaving it with zero messages.
                    self.cron_sessions
                        .insert_prepared(parsed.session_key, &sb_sid);
                    return Err(e);
                }
            };

            tracing::debug!(
                session_key = %parsed.session_key,
                remote_session_id = %sb_sid,
                acp_session_id = %acp_sid,
                "cron: created cloud session + spawned ACP runtime"
            );

            self.cron_sessions
                .insert_pair(parsed.session_key, &sb_sid, &acp_sid);
            (sb_sid, acp_sid)
        };

        // The model the runtime actually settled on — not `parsed.model_override`,
        // which the daemon drops when the job's pinned pair is no longer in the
        // workspace catalog. A desktop-typed message carries the sender's model
        // the same way; without it "Run Now" navigates into a session whose only
        // message has no model, and the desktop spawns its own runtime on the
        // device MRU instead of the model the job asked for.
        let run_model = {
            let mgr = self.agents.lock().await;
            mgr.agent_id_by_acp_session(&acp_sid)
                .and_then(|runtime_id| mgr.current_model(&runtime_id).cloned())
                .unwrap_or_default()
        };

        // Cron drives the ACP turn directly (bypassing session/live routing),
        // so the job prompt never lands in Cloud the way a desktop-typed
        // message would. Persist it before the turn so "view session" shows
        // both sides of the exchange.
        self.persist_cron_user_prompt(&team_id, &remote_session_id, parsed.message, &run_model)
            .await;

        // A cron turn needs a reply token for the same reason a chat turn does:
        // `send_channel_message` refuses to dispatch a token-addressed send
        // without one. A `cron://` binding
        // resolves to no chat of its own, so this does not hand the job a
        // default destination — it restores its ability to send to one it names
        // explicitly, which is how a job delivers its report.
        let reply_token =
            crate::channels::reply_token::register(&format!("cron://{}", parsed.session_key));
        let prompt = format!(
            "[SYSTEM] Reply token for this run: {reply_token}\n\
Pass it as `reply_token` to the `send_channel_message` tool, together with an explicit \
`target` and `channel`, to deliver a message or file to a chat.\n\n{}",
            parsed.message
        );

        Ok((
            acp_sid,
            remote_session_id,
            prompt,
            Duration::from_secs(parsed.timeout_secs),
            Duration::from_secs(parsed.idle_timeout_secs),
        ))
    }

    async fn create_cron_gateway_session(
        &mut self,
        team_id: &str,
        session_key: &str,
        remote_session_id: &str,
        model_override: Option<(String, String)>,
        context: crate::runtime::execution_context::ExecutionContext,
        agent_type_override: Option<crate::proto::amux::AgentType>,
    ) -> anyhow::Result<String> {
        let workspace_id = context.workspace.as_ref().map(|w| w.workspace_id.clone());
        let mut agents = self.agents.lock().await;
        let agent_type = agents.default_agent_type();
        let acp_sid = agents
            .create_gateway_session_with_model(
                team_id,
                session_key,
                &format!("cron://{session_key}"),
                "cron",
                model_override,
                Some(remote_session_id),
                context,
                agent_type_override,
            )
            .await
            .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
        drop(agents);

        // A session's workspace is this agent's seat on it: the desktop opens
        // the files pane and starts the runtime there, and `session/live`
        // resume reads it too. Cron seats the agent on its default workspace
        // when it creates the session — or on nothing, without one — so point
        // the seat at the workspace the job actually ran in, and record the
        // pi session under that same workspace in `runtimes.toml`. The idle
        // sweep stops this runtime once the job goes quiet; whoever writes in
        // the session afterwards can then resume it, instead of opening a
        // blank pi session that never saw the job.
        if let Some(workspace_id) = workspace_id {
            if let Err(e) = self
                .backend
                .set_session_participant_workspace(
                    remote_session_id,
                    self.backend.actor_id(),
                    &workspace_id,
                )
                .await
            {
                warn!(
                    session_id = %remote_session_id,
                    workspace_id = %workspace_id,
                    "cron: seating the agent on the job's workspace failed: {e}"
                );
            }
            self.upsert_session_binding(remote_session_id, &workspace_id, agent_type, &acp_sid);
        }
        Ok(acp_sid)
    }

    #[cfg(test)]
    pub(super) async fn create_cron_gateway_session_for_propagation_test(
        &mut self,
        context: crate::runtime::execution_context::ExecutionContext,
    ) -> anyhow::Result<String> {
        self.create_cron_gateway_session(
            "team-test",
            "cron/cross-entry/run",
            "cloud-cron-cross-entry",
            None,
            context,
            Some(crate::proto::amux::AgentType::Opencode),
        )
        .await
    }

    /// Handle a `prompt-await` sock command. Runs the (fast) setup inline, then
    /// spawns the (slow) ACP turn onto a background task so the main run loop is
    /// free to service other sock commands meanwhile. The task hands its result
    /// back via `cron_turn_done_tx`; `finalize_cron_turn` (on the loop) persists
    /// the reply and answers `reply_tx`. Owns `reply_tx` so setup failures still
    /// get an `{ ok: false, error }` reply instead of a dropped connection.
    pub(super) async fn handle_prompt_await(
        &mut self,
        payload: &serde_json::Value,
        reply_tx: oneshot::Sender<String>,
    ) {
        let (acp_sid, remote_session_id, message, wall_timeout, idle_timeout) =
            match self.prepare_cron_turn(payload).await {
                Ok(v) => v,
                Err(e) => {
                    // A session created before the prompt (eager prepare, or a
                    // spawn that failed after the row existed) would otherwise
                    // stay empty. No session means nothing to write — a missing
                    // runtime never creates one.
                    if let Some(session_id) = payload
                        .get("session_key")
                        .and_then(|v| v.as_str())
                        .and_then(|key| self.cron_sessions.get_prepared(key))
                    {
                        self.persist_cron_failed_reply(&session_id, "").await;
                    }
                    let _ = reply_tx.send(
                        serde_json::json!({ "ok": false, "error": e.to_string() }).to_string(),
                    );
                    return;
                }
            };

        // Drive the turn off the run loop. `drive_cron_turn` uses the checkout
        // pattern (manager mutex free while awaiting the model), so concurrent
        // cron turns still progress; spawning it additionally frees the run loop
        // itself for the whole turn duration.
        let agents = self.agents.clone();
        let done_tx = self.cron_turn_done_tx.clone();
        let event_tx = self.cron_turn_event_tx.clone();
        tokio::spawn(async move {
            let turn_result = Self::drive_cron_turn(
                &agents,
                &acp_sid,
                &message,
                wall_timeout,
                idle_timeout,
                event_tx,
            )
            .await;
            let _ = done_tx
                .send(CronTurnDone {
                    turn_result,
                    acp_sid,
                    remote_session_id,
                    reply_tx,
                })
                .await;
        });
    }

    /// Persist a finished cron turn's AgentReply and answer the sock client.
    /// Runs on the active run loop (not the turn task) because persistence needs
    /// `&self.teamclu`, which is not `Send`. Always returns the cloud
    /// `session_id` so the desktop stamps it into the run record even when the
    /// turn failed (ACP timeout, etc.); the reply is wrapped `{ ok: true, result }`
    /// to match the pre-refactor sock contract (`agent_error` still rides inside
    /// `result`, so setup-only failures remain the sole `ok: false` case).
    pub(super) async fn finalize_cron_turn(&self, done: CronTurnDone) {
        let CronTurnDone {
            turn_result,
            acp_sid,
            remote_session_id,
            reply_tx,
        } = done;

        let result = match turn_result {
            Ok(outcome) => {
                let CronTurnOutcome {
                    reply,
                    timed_out,
                    trace,
                } = outcome;
                // `send_prompt_and_await_reply` drains the ACP channel directly,
                // bypassing `forward_agent_event`, so we must persist the finalized
                // AgentReply here — same path as collab chat (TOML + live + cloud).
                // Delivery text drops the English status notice; the session still
                // stores it, so the shared thread renders the same strip as chat.
                let session_content = crate::runtime::turn_reply::session_persist_content(
                    &reply.content,
                    &reply.metadata_json,
                );
                if !session_content.is_empty() {
                    if let Some(tc) = self.teamclu.as_ref() {
                        let actor_id = self.actor_id.clone();
                        let (model, seq, reply_to) = {
                            let mut mgr = self.agents.lock().await;
                            let agent_id =
                                mgr.agent_id_by_acp_session(&acp_sid).unwrap_or_default();
                            let model = mgr.current_model(&agent_id).cloned().unwrap_or_default();
                            let seq = mgr
                                .get_handle_mut(&agent_id)
                                .map(|h| h.next_sequence())
                                .unwrap_or(0);
                            let reply_to = mgr
                                .get_handle(&agent_id)
                                .and_then(|h| h.pending_reply_to_message_id.clone())
                                .unwrap_or_default();
                            (model, seq, reply_to)
                        };
                        let metadata_json =
                            self.stamp_session_credits(&remote_session_id, &reply.metadata_json);
                        let persisted = tc
                            .emit_agent_message(
                                &remote_session_id,
                                &actor_id,
                                crate::proto::teamclu::MessageKind::AgentReply,
                                &session_content,
                                &metadata_json,
                                &model,
                                &reply.turn_id,
                                &reply_to,
                                seq,
                                true,
                                Some(&self.backend),
                                None,
                                Vec::new(),
                            )
                            .await;
                        match persisted {
                            crate::teamclu::session_manager::CloudPersist::Persisted {
                                message_id,
                            } => {
                                info!(
                                    session_id = %remote_session_id,
                                    turn_id = %reply.turn_id,
                                    bytes = session_content.len(),
                                    "cron: persisted AgentReply to session/live and cloud"
                                );
                                if let Some(trace) = trace {
                                    crate::runtime::turn_trace::spawn_trace_upload(
                                        self.backend.clone(),
                                        trace,
                                        vec![crate::runtime::turn_trace::TraceTarget {
                                            session_id: remote_session_id.clone(),
                                            message_id,
                                        }],
                                    );
                                }
                            }
                            _ => warn!(
                                session_id = %remote_session_id,
                                turn_id = %reply.turn_id,
                                "cron: AgentReply reached session/live but not the cloud"
                            ),
                        }
                    } else {
                        warn!(
                            session_id = %remote_session_id,
                            "cron: teamclu SessionManager unavailable; AgentReply not persisted"
                        );
                    }
                }
                serde_json::json!({
                    "ok": true,
                    "result": {
                        "text": reply.content,
                        "session_id": remote_session_id,
                        "timed_out": timed_out,
                    },
                })
            }
            Err(e) => {
                // The turn never produced a reply. Store the same failed notice
                // chat persists, so the session is not left with only the prompt.
                // `text` stays absent: delivery and the run summary still see an
                // error, not the English notice.
                self.persist_cron_failed_reply(&remote_session_id, &acp_sid)
                    .await;
                serde_json::json!({
                    "ok": true,
                    "result": { "session_id": remote_session_id, "agent_error": e.to_string() },
                })
            }
        };

        // Persist already took the sum when it wrote a reply. Anything left
        // belongs to a turn that stored nothing, and must not land on the next one.
        let _ = self.runtime_context.turn_credits().take(&remote_session_id);
        let _ = reply_tx.send(result.to_string());
    }

    fn stamp_session_credits(&self, session_id: &str, metadata_json: &str) -> String {
        match self.runtime_context.turn_credits().take(session_id) {
            Some(credits) => crate::runtime::turn_credits::stamp_credits(metadata_json, credits),
            None => metadata_json.to_string(),
        }
    }

    /// Publish one event of a checked-out turn (cron or gateway) to
    /// `session/live`.
    ///
    /// This is `forward_agent_event`'s publish tail and deliberately nothing
    /// else: the turn task has already fed the event to the aggregator, and
    /// ingesting it a second time here would emit the reply twice. Without it
    /// a cron or WeCom session sat frozen — the desktop thread received the
    /// user prompt, then nothing moved until the finished reply.
    pub(super) async fn publish_cron_turn_event(&mut self, ev: CronTurnEvent) {
        use crate::proto::amux;

        let CronTurnEvent {
            agent_id,
            child_acp_session_id,
            mut event,
        } = ev;

        // Same stamping rule as `forward_agent_event`: only agent-reply events
        // are model-attributable.
        if matches!(
            event.event,
            Some(amux::acp_event::Event::Output(_)) | Some(amux::acp_event::Event::Thinking(_))
        ) {
            if let Some(model) = self.agents.lock().await.current_model(&agent_id).cloned() {
                event.model = model;
            }
        }

        let (seq, turn_id) = {
            let mut agents = self.agents.lock().await;
            let seq = agents
                .get_handle_mut(&agent_id)
                .map(|h| h.next_sequence())
                .unwrap_or(0);
            let turn_id = agents
                .aggregator(&agent_id)
                .and_then(|a| a.current_turn_id())
                .unwrap_or("")
                .to_string();
            (seq, turn_id)
        };

        let envelope = amux::Envelope {
            runtime_id: agent_id.clone(),
            actor_id: self.config.actor.id.clone(),
            source_peer_id: String::new(),
            timestamp: chrono::Utc::now().timestamp(),
            sequence: seq,
            turn_id,
            acp_session_id: child_acp_session_id.unwrap_or_default(),
            payload: Some(amux::envelope::Payload::AcpEvent(event)),
        };
        self.history.append(&agent_id, &envelope);
        self.publish_envelope_to_sessions(&agent_id, &envelope)
            .await;
    }

    /// Cron cloud session title, matching what the desktop expects: `Cron: <job
    /// name, first 60 chars>`, falling back to `Cron job`.
    fn cron_session_title(job_name: Option<&str>) -> String {
        match job_name {
            Some(n) if !n.is_empty() => {
                format!("Cron: {}", n.chars().take(60).collect::<String>())
            }
            _ => "Cron job".to_string(),
        }
    }

    /// Create the cloud `sessions` row for a cron run (seeding the primary agent
    /// + human admins as participants so the desktop can see/open it). Returns
    /// the cloud session id. Shared by `cron-prepare-session` and the
    /// prompt-await create path.
    /// Pick the cloud session row for this cron turn: reuse when configured
    /// and still eligible, otherwise create and optionally persist on the job.
    async fn resolve_cron_cloud_session_id(
        &mut self,
        session_key: &str,
        job_name: Option<&str>,
        reuse_session: bool,
        shared_session_id: Option<&str>,
        cron_job_id: &str,
    ) -> anyhow::Result<String> {
        let team_id = self
            .config
            .team_id
            .clone()
            .ok_or_else(|| anyhow::anyhow!("daemon has no team_id; run `amuxd init` first"))?;

        if reuse_session {
            if let Some(existing) = self
                .effective_shared_session_id(reuse_session, cron_job_id, shared_session_id)
                .await
            {
                if self
                    .backend
                    .cron_reuse_session_eligible(&existing, &team_id, cron_job_id)
                    .await
                    .unwrap_or(false)
                {
                    return Ok(existing);
                }
            }
        }

        let created = self
            .create_cron_cloud_session(&team_id, session_key, job_name)
            .await?;

        if reuse_session {
            self.cron_service
                .set_shared_session_id(cron_job_id, Some(created.clone()))
                .await
                .map_err(|e| anyhow::anyhow!("persist shared session id: {e}"))?;
        }

        Ok(created)
    }

    async fn create_cron_cloud_session(
        &self,
        team_id: &str,
        session_key: &str,
        job_name: Option<&str>,
    ) -> anyhow::Result<String> {
        let primary_agent_actor_id = self.actor_id.clone();
        let title = Self::cron_session_title(job_name);
        // session_key is `cron/<jobId>/<runId>`; the job id is the middle
        // segment. Marks the cloud session as scheduled-origin so clients no
        // longer have to scan the daemon's local run history to know.
        let cron_job_id = Self::cron_job_id_from_session_key(session_key);
        self.backend
            .create_cron_session(team_id, &primary_agent_actor_id, &title, cron_job_id)
            .await
            .map_err(|e| anyhow::anyhow!("create_cron_session: {e}"))
    }

    /// Extract `<jobId>` from a `cron/<jobId>/<runId>` session key.
    fn cron_job_id_from_session_key(session_key: &str) -> Option<&str> {
        session_key
            .strip_prefix("cron/")
            .and_then(|rest| rest.split('/').next())
            .filter(|s| !s.is_empty())
    }

    /// Eagerly create the cloud session for a cron run and cache it, returning
    /// `{ "session_id": "<uuid>" }`. Fast (no ACP runtime spawn), so the desktop
    /// scheduler can stamp `session_id` into the run record — and the UI can
    /// navigate to the session — within a second or two of "Run Now", long
    /// before the (cold-starting) runtime finishes the turn. The subsequent
    /// `prompt-await` reuses this cached session instead of creating a new one.
    ///
    /// A local runtime has to exist first. Creating the row and then bailing
    /// with `no local agent runtime` left an empty session behind.
    pub(super) async fn handle_cron_prepare_session(
        &mut self,
        payload: &serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        let session_key = payload
            .get("session_key")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow::anyhow!("cron-prepare-session: missing 'session_key'"))?;
        if !session_key.starts_with("cron/") {
            anyhow::bail!("cron-prepare-session: session_key must start with 'cron/'");
        }
        let job_name = payload
            .get("job_name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let prepare_opts: crate::cron::types::CronPrepareSessionOpts =
            serde_json::from_value(payload.clone()).unwrap_or_default();
        self.drain_pending_cron_cache_evicts();

        let cron_job_id = prepare_opts
            .cron_job_id
            .as_deref()
            .or_else(|| Self::cron_job_id_from_session_key(session_key))
            .ok_or_else(|| anyhow::anyhow!("cron-prepare-session: missing cron job id"))?;

        let team_id = self
            .config
            .team_id
            .clone()
            .ok_or_else(|| anyhow::anyhow!("daemon has no team_id; run `amuxd init` first"))?;

        // Idempotent: if this run's session already exists (prepared or fully
        // paired), return it rather than creating a duplicate.
        if let Some((sb, _)) = self.cron_sessions.get_pair(session_key) {
            if self
                .cron_cloud_session_usable(
                    &sb,
                    &team_id,
                    prepare_opts.reuse_session,
                    prepare_opts.shared_session_id.as_deref(),
                    cron_job_id,
                )
                .await
            {
                return Ok(serde_json::json!({ "session_id": sb }));
            }
            self.cron_sessions.remove_pair(session_key);
        }
        if let Some(sb) = self.cron_sessions.get_prepared(session_key) {
            if self
                .cron_cloud_session_usable(
                    &sb,
                    &team_id,
                    prepare_opts.reuse_session,
                    prepare_opts.shared_session_id.as_deref(),
                    cron_job_id,
                )
                .await
            {
                return Ok(serde_json::json!({ "session_id": sb }));
            }
            self.cron_sessions.take_prepared(session_key);
        }

        // Same gate as `prepare_cron_turn`: no local runtime means the turn
        // cannot start, so do not leave a cloud session with zero messages.
        let runtime_count = self.agents.lock().await.agent_count().await;
        if runtime_count == 0 {
            anyhow::bail!("no local agent runtime");
        }

        let sb_sid = self
            .resolve_cron_cloud_session_id(
                session_key,
                job_name,
                prepare_opts.reuse_session,
                prepare_opts.shared_session_id.as_deref(),
                cron_job_id,
            )
            .await?;
        self.cron_sessions.insert_prepared(session_key, &sb_sid);
        info!(
            session_key = %session_key,
            session_id = %sb_sid,
            reuse_session = prepare_opts.reuse_session,
            "cron: prepared cloud session (eager)"
        );
        Ok(serde_json::json!({ "session_id": sb_sid }))
    }

    /// Write the chat "turn failed" notice into a cron session that already exists.
    ///
    /// Used when the turn returns an error, and when setup fails after the cloud
    /// row was created. A run with no session is left alone. The English body is
    /// the one the session page hides behind the localized failed strip.
    async fn persist_cron_failed_reply(&self, session_id: &str, acp_sid: &str) {
        let metadata = self.stamp_session_credits(session_id, r#"{"turn_status":"failed"}"#);
        let Some(tc) = self.teamclu.as_ref() else {
            warn!(
                session_id,
                "cron: SessionManager unavailable; failed turn not persisted"
            );
            return;
        };
        let (model, seq, reply_to) = if acp_sid.is_empty() {
            (String::new(), 0, String::new())
        } else {
            let mut mgr = self.agents.lock().await;
            let agent_id = mgr.agent_id_by_acp_session(acp_sid).unwrap_or_default();
            let model = mgr.current_model(&agent_id).cloned().unwrap_or_default();
            let seq = mgr
                .get_handle_mut(&agent_id)
                .map(|h| h.next_sequence())
                .unwrap_or(0);
            let reply_to = mgr
                .get_handle(&agent_id)
                .and_then(|h| h.pending_reply_to_message_id.clone())
                .unwrap_or_default();
            (model, seq, reply_to)
        };
        let content = crate::runtime::turn_aggregator::FAILED_AGENT_REPLY_CONTENT;
        let persisted = tc
            .emit_agent_message(
                session_id,
                &self.actor_id,
                crate::proto::teamclu::MessageKind::AgentReply,
                content,
                &metadata,
                &model,
                "",
                &reply_to,
                seq,
                true,
                Some(&self.backend),
                None,
                Vec::new(),
            )
            .await;
        match persisted {
            crate::teamclu::session_manager::CloudPersist::Persisted { .. } => {
                info!(session_id, "cron: persisted failed turn to session");
            }
            _ => warn!(session_id, "cron: failed turn did not reach the cloud"),
        }
    }

    /// Persist the cron job prompt as a `text` message on the cloud session.
    ///
    /// The prompt is written the way a human @-mentioning this daemon's agent
    /// would be — `metadata.mention_actor_ids = [self.actor_id]` — because the
    /// sender is a human admin member, and an un-mentioned inbound message is
    /// treated as drive-by chatter everywhere else in the system: the chat UI
    /// shows no mention, and every catchup re-queues it as silent context
    /// instead of seeing an answered turn.
    ///
    /// The write itself is `SessionManager::emit_session_message` (#933): claim
    /// the id in the dedup gate, broadcast on `session/{id}/live`, write local
    /// TOML, insert into the cloud. This used to be ~70 lines of that sequence
    /// hand-rolled here, which is exactly the second implementation the issue
    /// is about — and the two had already drifted on ordering.
    pub(crate) async fn persist_cron_user_prompt(
        &mut self,
        team_id: &str,
        session_id: &str,
        prompt: &str,
        model: &str,
    ) {
        if self.teamclu.is_none() {
            warn!(
                session_id,
                "cron: SessionManager unavailable; user prompt not persisted"
            );
            return;
        }
        let _ = team_id;

        let sender_actor_id = self
            .backend
            .list_agent_admin_member_actor_ids(&self.actor_id)
            .await
            .ok()
            .and_then(|ids| ids.into_iter().next())
            .unwrap_or_else(|| self.actor_id.clone());

        let metadata_json =
            serde_json::json!({ "mention_actor_ids": [self.actor_id.clone()] }).to_string();

        let backend = self.backend.clone();
        let persisted = {
            let tc = self.teamclu.as_ref().expect("checked above");
            tc.emit_session_message(
                crate::teamclu::session_manager::SessionMessageWrite {
                    session_id,
                    sender_actor_id: &sender_actor_id,
                    kind: crate::proto::teamclu::MessageKind::Text,
                    content: prompt,
                    metadata_json: &metadata_json,
                    model,
                    turn_id: "",
                    reply_to_message_id: "",
                    sequence: 0,
                    // Cron drives this turn itself. Without the claim the
                    // loopback copy would prompt the runtime a second time,
                    // which is why this used to skip the publish entirely —
                    // and skipping it left the desktop to *pull* the prompt,
                    // so "Run Now" opened a thread showing the agent talking
                    // to nobody.
                    claim_before_publish: true,
                    persist_local: true,
                    persist_backend: true,
                    attachments: None,
                    attachment_urls: Vec::new(),
                },
                Some(&backend),
            )
            .await
        };

        if persisted.ok() {
            info!(
                session_id,
                bytes = prompt.len(),
                sender_actor_id = %sender_actor_id,
                mention_actor_id = %self.actor_id,
                "cron: persisted user prompt to session TOML and cloud"
            );
        } else {
            warn!(session_id, "cron: persisting the user prompt failed");
        }
    }

    /// Resolve the working directory to use for a cron turn that didn't pin
    /// an explicit `working_directory` on the wire.
    ///
    /// Cron runs on behalf of the daemon's own primary agent (`self.actor_id`
    /// is the actor performing the turn — see `primary_agent_actor_id` above),
    /// so the natural source of truth is that agent's cloud-configured
    /// default workspace (`agents.default_workspace_id`, fetched via
    /// `Backend::get_agent_defaults` and resolved to a filesystem path
    /// through the shared `workspace_resolver` cache — the same path the
    /// gateway/channels code uses, see `channels.rs`).
    ///
    /// If the agent has no default configured, or the configured id fails to
    /// resolve (deleted workspace, cache miss with backend error, etc.),
    /// falls back to the team's first workspace whose local path still
    /// exists on this machine (`Backend::get_workspaces_by_team`, added in
    /// Task 8) — this mirrors the team-link sweep's approach of trusting
    /// only on-disk paths from the cloud row set.
    async fn resolve_cron_default_workspace(&self) -> Option<String> {
        crate::config::resolve_default_workspace_path(
            &self.backend,
            &self.workspace_resolver,
            self.config.team_id.as_deref(),
            &self.actor_id,
        )
        .await
    }

    /// Drive a single ACP turn for `acp_sid` to its finalized `AgentReply`,
    /// releasing the global `RuntimeManager` mutex while awaiting the model.
    ///
    /// This mirrors the gateway path (`AmuxdAgentHandle::send_prompt`) rather than
    /// the legacy `RuntimeManager::send_prompt_and_await_reply`, which pins the
    /// manager mutex for the entire turn and so serializes every other agent's
    /// activity behind one cron run. Concurrency model:
    ///
    ///   1. Grab the per-agent `turn_lock` under a brief manager lock, release
    ///      the manager mutex, then acquire `turn_lock` (serialises only *this*
    ///      agent's turns; the checkout below cannot then race).
    ///   2. Re-lock the manager *briefly* to check the agent's `event_rx` out
    ///      of its handle and send the prompt.
    ///   3. Drive the aggregator off the local `event_rx.recv().await` with the
    ///      manager mutex free; re-lock only for the sub-millisecond
    ///      `aggregator.ingest(&event)` after each event.
    ///   4. Always check the receiver back in (success or error) so
    ///      `poll_events` resumes draining.
    ///
    /// Reply detection matches `AmuxdAgentHandle::run_turn`: accumulate prose
    /// across tool-call flushes and return once the runtime goes Active→Idle,
    /// or on ACP `Error`, a closed channel, or either timeout budget (wall or
    /// idle silence) is exhausted.
    ///
    /// Takes `agents` explicitly (rather than `&self`) so it can run on a
    /// spawned task after the run loop has moved on — see `handle_prompt_await`.
    async fn drive_cron_turn(
        agents: &Arc<AsyncMutex<RuntimeManager>>,
        acp_sid: &str,
        prompt: &str,
        wall_timeout: Duration,
        idle_timeout: Duration,
        event_tx: tokio::sync::mpsc::Sender<CronTurnEvent>,
    ) -> anyhow::Result<CronTurnOutcome> {
        // 1. Per-agent turn lock (held for the whole turn) under a brief
        //    manager lock.
        let turn_lock = {
            let mgr = agents.lock().await;
            let agent_id = mgr
                .agent_id_by_acp_session(acp_sid)
                .ok_or_else(|| anyhow::anyhow!("no agent for acp_session_id {acp_sid}"))?;
            let handle = mgr
                .get_handle(&agent_id)
                .ok_or_else(|| anyhow::anyhow!("agent {agent_id} disappeared before turn"))?;
            handle.turn_lock.clone()
        };
        let _turn_guard = turn_lock.lock().await;

        // 2. Check out the receiver and send the prompt under a brief lock.
        let (agent_id, mut event_rx) = {
            let mut mgr = agents.lock().await;
            let (turn, _again) = mgr
                .checkout_turn_for_acp(acp_sid)
                .map_err(|e| anyhow::anyhow!("checkout_turn_for_acp: {e}"))?;
            // A `?` here would drop `turn` — destroying the receiver instead of
            // returning it — and `handle.event_rx` would stay None forever.
            // `evict_idle` skips handles with a checked-out receiver, so a single
            // send failure would exempt this runtime from idle eviction for the
            // rest of the daemon's life. Check in before propagating.
            if let Err(e) = mgr
                .send_prompt_raw(&turn.agent_id, prompt, vec![], None, None)
                .await
            {
                mgr.checkin_turn(turn);
                return Err(anyhow::anyhow!("send_prompt_raw: {e}"));
            }
            (turn.agent_id, turn.event_rx)
        };

        // 3. Drive the aggregator off the local receiver without holding the
        //    manager mutex while awaiting the model. Budget is the tighter of
        //    wall-clock (whole turn) and idle (silence since last ACP event).
        let wall_deadline = std::time::Instant::now() + wall_timeout;
        let mut last_activity = std::time::Instant::now();
        let mut tool_deadline: Option<std::time::Instant> = None;
        let mut segments: Vec<String> = Vec::new();
        let mut live = String::new();
        let mut timed_out = false;
        let mut trace: Option<crate::runtime::turn_trace::TurnTrace> = None;
        let result: anyhow::Result<CronTurnOutcome> = loop {
            let now = std::time::Instant::now();
            let wall_remaining = wall_deadline.saturating_duration_since(now);
            let wait_remaining = crate::runtime::turn_reply::wait_remaining_at(
                last_activity,
                idle_timeout,
                tool_deadline,
                now,
            );
            let remaining = wall_remaining.min(wait_remaining);
            if remaining.is_zero() {
                timed_out = true;
                break crate::runtime::turn_reply::salvage_timeout_emitted(&segments, &live)
                    .map(|reply| CronTurnOutcome {
                        reply,
                        timed_out: true,
                        trace: None,
                    })
                    .map_err(anyhow::Error::msg);
            }
            let event = match tokio::time::timeout(remaining, event_rx.recv()).await {
                Ok(Some(ev)) => {
                    last_activity = std::time::Instant::now();
                    crate::runtime::turn_reply::apply_tool_deadline_from_event(
                        &ev.event,
                        &mut tool_deadline,
                        last_activity,
                    );
                    ev
                }
                Ok(None) => {
                    break match crate::runtime::turn_reply::salvage_timeout_emitted(
                        &segments, &live,
                    ) {
                        Ok(reply) => Ok(CronTurnOutcome {
                            reply,
                            timed_out: false,
                            trace: None,
                        }),
                        Err(_) => Err(anyhow::anyhow!("ACP event channel closed before reply")),
                    };
                }
                Err(_) => {
                    timed_out = true;
                    break crate::runtime::turn_reply::salvage_timeout_emitted(&segments, &live)
                        .map(|reply| CronTurnOutcome {
                            reply,
                            timed_out: true,
                            trace: None,
                        })
                        .map_err(anyhow::Error::msg);
                }
            };

            // Hand the loop a copy for `session/live` before consuming it, so
            // the desktop renders the turn as it happens. Best-effort: a full
            // channel drops frames rather than stalling the model turn behind
            // the UI, and the finalized reply lands regardless.
            crate::runtime::forward_checked_out_turn_event(
                Some(&event_tx),
                &agent_id,
                acp_sid,
                &event,
            );

            let child_session = if event.acp_session_id == acp_sid {
                ""
            } else {
                event.acp_session_id.as_str()
            };

            if let Some(crate::proto::amux::acp_event::Event::Error(err)) = &event.event.event {
                match crate::runtime::turn_reply::gateway_error_action(err, &segments, &live) {
                    crate::runtime::turn_reply::GatewayErrorAction::Continue => {
                        tracing::warn!(
                            details = %if err.details.is_empty() {
                                err.message.as_str()
                            } else {
                                err.details.as_str()
                            },
                            "ignoring side-channel ACP error; cron turn continues"
                        );
                    }
                    crate::runtime::turn_reply::GatewayErrorAction::ReturnReply(_) => {
                        tracing::warn!("ACP error after reply text; salvaging for cron");
                        // Not ingested below, so record it into the open turn here.
                        if let Some(trace) = trace.as_mut() {
                            trace.record(0, child_session, &event.event);
                        }
                        break crate::runtime::turn_reply::salvage_timeout_emitted(
                            &segments, &live,
                        )
                        .map(|reply| CronTurnOutcome {
                            reply,
                            timed_out: false,
                            trace: None,
                        })
                        .map_err(anyhow::Error::msg);
                    }
                    crate::runtime::turn_reply::GatewayErrorAction::Fail(details) => {
                        break Err(anyhow::anyhow!("agent turn failed: {details}"));
                    }
                }
            }

            if let Some(crate::proto::amux::acp_event::Event::Output(o)) = &event.event.event {
                live.push_str(&o.text);
            }

            let turn_ended = matches!(
                &event.event.event,
                Some(crate::proto::amux::acp_event::Event::StatusChange(sc))
                    if sc.old_status == crate::proto::amux::AgentStatus::Active as i32
                        && sc.new_status == crate::proto::amux::AgentStatus::Idle as i32
            );

            let (emitted, trace_turn_id) = {
                let mut mgr = agents.lock().await;
                mgr.aggregator_mut(&agent_id)
                    .map(|agg| {
                        let before = agg.current_turn_id().map(str::to_owned);
                        let emitted = agg.ingest(&event.event);
                        // The event that opens a turn only has an id after ingest.
                        let turn_id = before.or_else(|| agg.current_turn_id().map(str::to_owned));
                        (emitted, turn_id)
                    })
                    .unwrap_or_default()
            };
            if let Some(turn_id) =
                trace_turn_id.filter(|_| crate::runtime::turn_trace::is_traced(&event.event))
            {
                if trace.as_ref().is_none_or(|t| t.turn_id() != turn_id) {
                    trace = Some(crate::runtime::turn_trace::TurnTrace::new(turn_id));
                }
                if let Some(trace) = trace.as_mut() {
                    trace.record(0, child_session, &event.event);
                }
            }
            if turn_ended {
                crate::runtime::turn_reply::absorb_emitted(
                    emitted.clone(),
                    &mut segments,
                    &mut live,
                );
                break Ok(CronTurnOutcome {
                    reply: crate::runtime::turn_reply::final_agent_reply_emitted(
                        &segments, &live, &emitted,
                    ),
                    timed_out: false,
                    trace: None,
                });
            }
            crate::runtime::turn_reply::absorb_emitted(emitted, &mut segments, &mut live);
        };

        let result = result.map(|mut outcome| {
            outcome.trace = trace.filter(|t| t.turn_id() == outcome.reply.turn_id);
            outcome
        });

        // 4. Stop occupying the workspace when the budget expired but the
        //    model is still going. ACP cancel alone leaves status Active.
        {
            let mut mgr = agents.lock().await;
            if timed_out {
                mgr.release_after_abandoned_turn(&agent_id).await;
            }
            mgr.checkin_turn(crate::runtime::CheckedOutTurn { agent_id, event_rx });
        }

        result
    }
}

/// [`crate::cron::CronExecutor`] over the daemon's own command channel.
///
/// The scheduler sends exactly the JSON payloads the desktop used to write to
/// `amuxd.sock`, through the same `SockCommand` variants, so a cron turn takes
/// the same path through the main loop it always did — only the sender moved.
pub(crate) struct SockCronExecutor {
    pub(crate) tx: tokio::sync::mpsc::Sender<super::SockCommand>,
    /// Set once the control loop drains `tx`. It starts only after the daemon
    /// has a team, a broker and a token; before that a command would wait
    /// forever, and the run with it.
    pub(crate) control_loop_ready: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

/// Why a cron run fails before the control loop is up.
pub(crate) const CRON_NOT_CONNECTED_ERROR: &str =
    "amuxd is not connected yet (no team claimed, or offline since it started); cron runs need its cloud connection";

impl SockCronExecutor {
    async fn call(
        &self,
        make: impl FnOnce(oneshot::Sender<String>) -> super::SockCommand,
    ) -> Result<serde_json::Value, String> {
        if !self
            .control_loop_ready
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return Err(CRON_NOT_CONNECTED_ERROR.to_string());
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(make(reply_tx))
            .await
            .map_err(|_| "amuxd main loop is gone".to_string())?;
        let body = reply_rx
            .await
            .map_err(|_| "amuxd dropped the reply".to_string())?;
        let v: serde_json::Value =
            serde_json::from_str(body.trim()).map_err(|e| format!("bad reply: {e} ({body:?})"))?;
        if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
            return Err(v
                .get("error")
                .and_then(|e| e.as_str())
                .unwrap_or("unknown amuxd error")
                .to_string());
        }
        Ok(v)
    }
}

fn result_str(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get("result")
        .and_then(|r| r.get(key))
        .and_then(|s| s.as_str())
        .map(str::to_string)
}

#[async_trait::async_trait]
impl crate::cron::CronExecutor for SockCronExecutor {
    async fn prepare_session(
        &self,
        session_key: &str,
        job_name: Option<&str>,
        opts: crate::cron::types::CronPrepareSessionOpts,
    ) -> Result<String, String> {
        let mut payload = serde_json::json!({
            "cmd": "cron-prepare-session",
            "session_key": session_key,
        });
        if let Some(name) = job_name.filter(|s| !s.is_empty()) {
            payload["job_name"] = serde_json::Value::String(name.to_string());
        }
        if let Ok(extra) = serde_json::to_value(&opts) {
            if let (Some(base), Some(merge)) = (payload.as_object_mut(), extra.as_object()) {
                for (k, v) in merge {
                    base.insert(k.clone(), v.clone());
                }
            }
        }
        let v = self
            .call(|reply_tx| super::SockCommand::CronPrepareSession { payload, reply_tx })
            .await?;
        result_str(&v, "session_id").ok_or_else(|| "prepare: missing session_id".to_string())
    }

    async fn prompt_await(
        &self,
        req: crate::cron::PromptAwaitRequest,
    ) -> Result<crate::cron::PromptAwaitResponse, String> {
        let mut payload = serde_json::to_value(&req).map_err(|e| e.to_string())?;
        payload["cmd"] = serde_json::Value::String("prompt-await".into());
        let v = self
            .call(|reply_tx| super::SockCommand::PromptAwait { payload, reply_tx })
            .await?;
        let session_id = result_str(&v, "session_id")
            .ok_or_else(|| "prompt-await: missing session_id".to_string())?;
        if let Some(agent_error) = result_str(&v, "agent_error") {
            return Ok(crate::cron::PromptAwaitResponse {
                text: String::new(),
                session_id,
                agent_error: Some(agent_error),
                timed_out: false,
            });
        }
        // Tool-only turns finish with no prose; that is success, not an error.
        Ok(crate::cron::PromptAwaitResponse {
            text: result_str(&v, "text").unwrap_or_default(),
            session_id,
            agent_error: None,
            timed_out: v
                .get("result")
                .and_then(|r| r.get("timed_out"))
                .and_then(|b| b.as_bool())
                .unwrap_or(false),
        })
    }

    async fn channel_send(&self, channel: &str, target: &str, message: &str) -> Result<(), String> {
        let payload = serde_json::json!({
            "cmd": "channel-send",
            "channel": channel,
            "target": target,
            "message": message,
        });
        let reply = self
            .call(|reply_tx| super::SockCommand::ChannelSend { payload, reply_tx })
            .await?;
        match result_str(&reply, "delivery").as_deref() {
            Some("queued") => Err(
                "queued: WeCom parked the message because the long connection is down; it has not been delivered"
                    .into(),
            ),
            Some("sent") | None => Ok(()),
            Some(other) => Err(format!(
                "channel send finished with delivery {other}; not treated as delivered"
            )),
        }
    }

    async fn resolve_reply_token(
        &self,
        token: &str,
    ) -> Result<crate::cron::ResolvedCronTarget, String> {
        // A pure registry lookup — no main-loop state involved.
        let v: serde_json::Value =
            serde_json::from_str(&super::resolve_reply_token_cron_json(token))
                .map_err(|e| e.to_string())?;
        if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
            return Err(v
                .get("error")
                .and_then(|e| e.as_str())
                .unwrap_or("unknown reply_token error")
                .to_string());
        }
        let field = |k: &str| {
            v.get(k)
                .and_then(|s| s.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(|| format!("resolve-reply-token missing {k}"))
        };
        Ok(crate::cron::ResolvedCronTarget {
            channel: field("channel")?,
            to: field("to")?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::CronSessionCache;
    use crate::backend::mock::MockBackend;
    use crate::backend::{AgentDefaults, Backend, WorkspaceRow};
    use crate::daemon::server::tests::test_server_with_cloud_api;
    use crate::daemon::server::DaemonServer;
    use crate::runtime::execution_context::IsolationDomainKey;
    use crate::runtime::PermissionPolicy;
    use std::sync::Arc;
    use teamclu_runtime_env::team_crypto::{self, SecretEntry};

    #[tokio::test]
    async fn cron_executor_fails_fast_before_the_control_loop_runs() {
        // Unclaimed, or offline since boot: nothing drains the command
        // channel yet, so a sent command would wait forever.
        use crate::cron::CronExecutor;
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let executor = super::SockCronExecutor {
            tx,
            control_loop_ready: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            executor.prepare_session("cron/j/r", Some("j"), Default::default()),
        )
        .await
        .expect("must not wait for the control loop")
        .unwrap_err();
        assert!(err.contains("not connected"), "{err}");
        assert!(rx.try_recv().is_err(), "nothing should be queued");
    }

    #[tokio::test]
    async fn cron_executor_forwards_once_the_control_loop_runs() {
        use crate::cron::CronExecutor;
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let executor = super::SockCronExecutor {
            tx,
            control_loop_ready: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        tokio::spawn(async move {
            if let Some(crate::daemon::server::SockCommand::CronPrepareSession {
                reply_tx, ..
            }) = rx.recv().await
            {
                let _ = reply_tx.send(r#"{"ok":true,"result":{"session_id":"s-1"}}"#.into());
            }
        });
        assert_eq!(
            executor
                .prepare_session("cron/j/r", None, Default::default())
                .await
                .unwrap(),
            "s-1"
        );
    }

    #[test]
    fn cron_job_id_parsed_from_session_key() {
        assert_eq!(
            DaemonServer::cron_job_id_from_session_key("cron/job-abc/run-123"),
            Some("job-abc")
        );
        // Missing run segment still yields the job id.
        assert_eq!(
            DaemonServer::cron_job_id_from_session_key("cron/job-abc"),
            Some("job-abc")
        );
        // Non-cron keys and empty job segments yield None.
        assert_eq!(
            DaemonServer::cron_job_id_from_session_key("gateway/wecom/x"),
            None
        );
        assert_eq!(
            DaemonServer::cron_job_id_from_session_key("cron//run"),
            None
        );
    }

    #[tokio::test]
    async fn resolve_cron_default_workspace_uses_resolvable_agent_default() {
        let dir = tempfile::tempdir().unwrap();
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut st = mock.state();
            st.agent_defaults.insert(
                "agent-actor".to_string(),
                AgentDefaults {
                    default_agent_type: None,
                    default_workspace_id: Some("ws-default".to_string()),
                },
            );
            st.workspaces_by_id.insert(
                "ws-default".to_string(),
                WorkspaceRow {
                    id: "ws-default".to_string(),
                    team_id: "team-test".to_string(),
                    path: Some(dir.path().to_string_lossy().to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
        }
        let backend: Arc<dyn Backend> = Arc::new(mock);
        let test_server = test_server_with_cloud_api(backend);

        let resolved = test_server
            .server
            .resolve_cron_default_workspace()
            .await
            .expect("should resolve agent default workspace");
        assert_eq!(resolved, dir.path().to_string_lossy().to_string());
    }

    #[tokio::test]
    async fn resolve_cron_default_workspace_context_inherits_parent_domain_and_full_environment() {
        let workspace = tempfile::tempdir().unwrap();
        let worktree = workspace.path().join(".worktrees/cron-j1-r1");
        std::fs::create_dir_all(&worktree).unwrap();

        let team_secret = "6a".repeat(32);
        let config_dir = teamclu_runtime_env::workspace_meta_dir_from_env(workspace.path());
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::write(
            config_dir.join("teamclu.json"),
            serde_json::json!({ "team": { "envSecret": team_secret } }).to_string(),
        )
        .unwrap();
        let secrets_dir = workspace.path().join("teamclu-team/_secrets");
        std::fs::create_dir_all(&secrets_dir).unwrap();
        let key = team_crypto::derive_key(&team_secret).unwrap();
        let envelope = team_crypto::encrypt_secret(
            &SecretEntry {
                key_id: "cron_parent_workspace_sentinel".into(),
                key: "from-parent".into(),
                ..Default::default()
            },
            &key,
        )
        .unwrap();
        std::fs::write(
            secrets_dir.join("cron_parent_workspace_sentinel.enc.json"),
            serde_json::to_vec(&envelope).unwrap(),
        )
        .unwrap();

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut state = mock.state();
            state.workspaces_by_id.insert(
                "ws-default".into(),
                WorkspaceRow {
                    id: "ws-default".into(),
                    team_id: "team-test".into(),
                    path: Some(workspace.path().to_string_lossy().into_owned()),
                    archived: false,
                    agent_id: None,
                },
            );
        }
        let backend: Arc<dyn Backend> = Arc::new(mock);
        let test_server = test_server_with_cloud_api(backend);

        let context = test_server
            .server
            .assemble_execution_context(
                worktree.to_string_lossy().as_ref(),
                Some(workspace.path().to_string_lossy().as_ref()),
                None,
                true,
                Some(PermissionPolicy::Full),
            )
            .await
            .unwrap();

        assert_eq!(
            context.isolation_domain,
            IsolationDomainKey::Workspace("ws-default".into())
        );
        assert_eq!(context.working_directory, worktree);
        assert_eq!(
            context
                .spawn_env
                .extra_env
                .get("CRON_PARENT_WORKSPACE_SENTINEL")
                .map(String::as_str),
            Some("from-parent")
        );
        assert!(context.spawn_env.is_gateway);
        assert_eq!(
            context.spawn_env.permission_policy(),
            PermissionPolicy::Full
        );
    }

    #[tokio::test]
    async fn resolve_cron_default_workspace_context_rejects_unrelated_execution_directory() {
        let workspace = tempfile::tempdir().unwrap();
        let unrelated = tempfile::tempdir().unwrap();
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut state = mock.state();
            state.workspaces_by_id.insert(
                "ws-default".into(),
                WorkspaceRow {
                    id: "ws-default".into(),
                    team_id: "team-test".into(),
                    path: Some(workspace.path().to_string_lossy().into_owned()),
                    archived: false,
                    agent_id: None,
                },
            );
        }
        let backend: Arc<dyn Backend> = Arc::new(mock);
        let test_server = test_server_with_cloud_api(backend);

        let result = test_server
            .server
            .assemble_execution_context(
                unrelated.path().to_string_lossy().as_ref(),
                Some(workspace.path().to_string_lossy().as_ref()),
                None,
                true,
                Some(PermissionPolicy::Full),
            )
            .await;
        let error = match result {
            Ok(_) => panic!("unrelated execution directory must not borrow workspace identity"),
            Err(error) => error,
        };

        assert!(
            error.contains("working directory") && error.contains("workspace"),
            "unexpected error: {error}"
        );
    }

    #[tokio::test]
    async fn resolve_cron_default_workspace_falls_back_to_team_first_on_disk_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut st = mock.state();
            // No agent default configured (agent_defaults left empty).
            st.workspaces_by_id.insert(
                "ws-missing".to_string(),
                WorkspaceRow {
                    id: "ws-missing".to_string(),
                    team_id: "team-test".to_string(),
                    path: Some("/definitely/not/on/this/machine/cron-fallback-test".to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
            st.workspaces_by_id.insert(
                "ws-on-disk".to_string(),
                WorkspaceRow {
                    id: "ws-on-disk".to_string(),
                    team_id: "team-test".to_string(),
                    path: Some(dir.path().to_string_lossy().to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
            // Different team; must never be picked.
            st.workspaces_by_id.insert(
                "ws-other-team".to_string(),
                WorkspaceRow {
                    id: "ws-other-team".to_string(),
                    team_id: "team-other".to_string(),
                    path: Some(dir.path().to_string_lossy().to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
        }
        let backend: Arc<dyn Backend> = Arc::new(mock);
        let test_server = test_server_with_cloud_api(backend);

        let resolved = test_server
            .server
            .resolve_cron_default_workspace()
            .await
            .expect("should fall back to team's first on-disk workspace");
        assert_eq!(resolved, dir.path().to_string_lossy().to_string());
    }

    #[tokio::test]
    async fn resolve_cron_default_workspace_none_when_no_candidates() {
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock);
        let test_server = test_server_with_cloud_api(backend);

        assert_eq!(
            test_server.server.resolve_cron_default_workspace().await,
            None
        );
    }

    #[test]
    fn cache_round_trips_the_session_pair() {
        let mut cache = CronSessionCache::new();
        assert_eq!(cache.get_pair("cron/job-1/run-1"), None);

        cache.insert_pair("cron/job-1/run-1", "cloud-sid", "acp-sid");
        assert_eq!(
            cache.get_pair("cron/job-1/run-1"),
            Some(("cloud-sid".to_string(), "acp-sid".to_string()))
        );
        // Distinct keys do not collide.
        assert_eq!(cache.get_pair("cron/job-1/run-2"), None);
    }

    #[test]
    fn insert_pair_overwrites_existing_key() {
        let mut cache = CronSessionCache::new();
        cache.insert_pair("k", "old-cloud", "old-acp");
        cache.insert_pair("k", "new-cloud", "new-acp");
        assert_eq!(
            cache.get_pair("k"),
            Some(("new-cloud".to_string(), "new-acp".to_string()))
        );
    }

    #[tokio::test]
    async fn persist_cron_user_prompt_inserts_text_for_admin_sender() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut st = mock.state();
            st.admin_member_actor_ids
                .insert("agent-actor".to_string(), vec!["human-admin".to_string()]);
        }
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);

        test_server
            .server
            .persist_cron_user_prompt("team-test", "session-1", "check approvals", "")
            .await;

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let snap = mock.state();
        assert_eq!(snap.messages_inserted.len(), 1);
        assert_eq!(snap.messages_inserted[0].kind, "text");
        assert_eq!(snap.messages_inserted[0].content, "check approvals");
        assert_eq!(snap.messages_inserted[0].sender_actor_id, "human-admin");
        assert_eq!(snap.messages_inserted[0].session_id, "session-1");
    }

    /// The prompt must land as an @mention of this daemon's agent, otherwise
    /// the chat UI shows an un-addressed message and catchup treats it as
    /// drive-by chatter rather than an answered turn.
    #[tokio::test]
    async fn persist_cron_user_prompt_mentions_the_daemon_agent() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut st = mock.state();
            st.admin_member_actor_ids
                .insert("agent-actor".to_string(), vec!["human-admin".to_string()]);
        }
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);

        test_server
            .server
            .persist_cron_user_prompt("team-test", "session-1", "check approvals", "")
            .await;

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let snap = mock.state();
        assert_eq!(
            crate::daemon::session_events::parse_mention_actor_ids(
                &snap.messages_inserted[0].metadata_json
            ),
            vec!["agent-actor".to_string()],
        );
    }

    /// "Run Now" navigates into the session while it holds nothing but this
    /// prompt. If the prompt carries no model, the desktop cannot tell what the
    /// job is running on and spawns its own runtime on the device MRU — the
    /// composer pill then names a model the job never asked for.
    #[tokio::test]
    async fn persist_cron_user_prompt_carries_the_run_model() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);

        test_server
            .server
            .persist_cron_user_prompt(
                "team-test",
                "session-1",
                "check approvals",
                "anthropic/claude-haiku-4-5-20251001",
            )
            .await;

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        assert_eq!(
            mock.state().messages_inserted[0].model,
            "anthropic/claude-haiku-4-5-20251001",
        );
    }

    /// Cron drives its own turn, so the prompt id must already be spent in the
    /// ingestion dedup gate — a catchup replay racing the in-flight turn would
    /// otherwise see the fresh mention and fire a duplicate prompt.
    #[tokio::test]
    async fn persist_cron_user_prompt_claims_the_message_id_for_dedup() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);

        test_server
            .server
            .persist_cron_user_prompt("team-test", "session-1", "check approvals", "")
            .await;

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let message_id = mock.state().messages_inserted[0].id.clone();
        let already_seen = !test_server
            .server
            .teamclu
            .as_mut()
            .expect("test server has a SessionManager")
            .should_process_message("session-1", &message_id);
        assert!(
            already_seen,
            "cron prompt id should be spent so re-ingestion is a no-op"
        );
    }

    #[tokio::test]
    async fn prepare_session_refuses_when_no_local_runtime() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);
        test_server.server.agents.lock().await.clear_test_runtimes();

        let err = test_server
            .server
            .handle_cron_prepare_session(&serde_json::json!({
                "session_key": "cron/job-1/run-1",
                "job_name": "daily",
            }))
            .await
            .unwrap_err();

        assert!(err.to_string().contains("no local agent runtime"), "{err}");
        assert!(
            mock.state().cron_sessions.is_empty(),
            "an offline agent must not leave an empty cloud session"
        );
    }

    #[tokio::test]
    async fn prepare_session_creates_when_a_local_runtime_exists() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);

        let created = test_server
            .server
            .handle_cron_prepare_session(&serde_json::json!({
                "session_key": "cron/job-1/run-1",
                "job_name": "daily",
            }))
            .await
            .unwrap();

        assert_eq!(created["session_id"], "mock-cron-sess-1");
        assert_eq!(mock.state().cron_sessions.len(), 1);
    }

    #[tokio::test]
    async fn finalize_failed_turn_persists_the_failed_notice() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let test_server = test_server_with_cloud_api(backend);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();

        test_server
            .server
            .finalize_cron_turn(super::CronTurnDone {
                turn_result: Err(anyhow::anyhow!("agent turn failed: Connection error.")),
                acp_sid: String::new(),
                remote_session_id: "session-1".to_string(),
                reply_tx,
            })
            .await;

        let body = reply_rx.await.unwrap();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(
            v["result"]["agent_error"],
            "agent turn failed: Connection error."
        );
        assert!(v["result"].get("text").is_none());

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let snap = mock.state();
        assert_eq!(snap.messages_inserted.len(), 1);
        assert_eq!(snap.messages_inserted[0].kind, "agent_reply");
        assert_eq!(snap.messages_inserted[0].session_id, "session-1");
        assert_eq!(
            snap.messages_inserted[0].content,
            crate::runtime::turn_aggregator::FAILED_AGENT_REPLY_CONTENT
        );
        assert!(snap.messages_inserted[0]
            .metadata_json
            .contains("\"turn_status\":\"failed\""));
    }

    #[tokio::test]
    async fn finalize_successful_turn_persists_prose() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use crate::proto::teamclu::MessageKind;
        use crate::runtime::turn_aggregator::EmittedMessage;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let test_server = test_server_with_cloud_api(backend);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();

        test_server
            .server
            .finalize_cron_turn(super::CronTurnDone {
                turn_result: Ok(super::CronTurnOutcome {
                    reply: EmittedMessage {
                        kind: MessageKind::AgentReply,
                        content: "Done.".to_string(),
                        metadata_json: String::new(),
                        turn_id: "turn-1".to_string(),
                        cloud_persist: true,
                        attachments: Vec::new(),
                        attachment_urls: Vec::new(),
                    },
                    timed_out: false,
                    trace: None,
                }),
                acp_sid: String::new(),
                remote_session_id: "session-1".to_string(),
                reply_tx,
            })
            .await;

        let body = reply_rx.await.unwrap();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["text"], "Done.");
        assert!(v["result"].get("agent_error").is_none());

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let snap = mock.state();
        assert_eq!(snap.messages_inserted.len(), 1);
        assert_eq!(snap.messages_inserted[0].content, "Done.");
        assert!(!snap.messages_inserted[0]
            .metadata_json
            .contains("turn_status"));
    }

    #[tokio::test]
    async fn finalize_successful_turn_stamps_and_clears_session_credits() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use crate::proto::teamclu::MessageKind;
        use crate::runtime::turn_aggregator::EmittedMessage;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let test_server = test_server_with_cloud_api(backend);
        test_server
            .server
            .runtime_context
            .turn_credits()
            .add("session-1", 42);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();

        test_server
            .server
            .finalize_cron_turn(super::CronTurnDone {
                turn_result: Ok(super::CronTurnOutcome {
                    reply: EmittedMessage {
                        kind: MessageKind::AgentReply,
                        content: "Done.".to_string(),
                        metadata_json: String::new(),
                        turn_id: "turn-1".to_string(),
                        cloud_persist: true,
                        attachments: Vec::new(),
                        attachment_urls: Vec::new(),
                    },
                    timed_out: false,
                    trace: None,
                }),
                acp_sid: String::new(),
                remote_session_id: "session-1".to_string(),
                reply_tx,
            })
            .await;

        let _ = reply_rx.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let snap = mock.state();
        assert_eq!(snap.messages_inserted.len(), 1);
        assert!(snap.messages_inserted[0]
            .metadata_json
            .contains("\"credits\":42"));
        assert_eq!(
            test_server
                .server
                .runtime_context
                .turn_credits()
                .take("session-1"),
            None
        );
    }

    #[tokio::test]
    async fn finalize_failed_turn_stamps_and_clears_session_credits() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let test_server = test_server_with_cloud_api(backend);
        test_server
            .server
            .runtime_context
            .turn_credits()
            .add("session-1", 18);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();

        test_server
            .server
            .finalize_cron_turn(super::CronTurnDone {
                turn_result: Err(anyhow::anyhow!("agent turn failed")),
                acp_sid: String::new(),
                remote_session_id: "session-1".to_string(),
                reply_tx,
            })
            .await;

        let _ = reply_rx.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let snap = mock.state();
        assert_eq!(snap.messages_inserted.len(), 1);
        assert!(snap.messages_inserted[0]
            .metadata_json
            .contains("\"turn_status\":\"failed\""));
        assert!(snap.messages_inserted[0]
            .metadata_json
            .contains("\"credits\":18"));
        assert_eq!(
            test_server
                .server
                .runtime_context
                .turn_credits()
                .take("session-1"),
            None
        );
    }

    #[tokio::test]
    async fn prompt_await_failure_writes_into_an_existing_session() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);
        let created = test_server
            .server
            .handle_cron_prepare_session(&serde_json::json!({
                "session_key": "cron/job-1/run-1",
                "job_name": "daily",
            }))
            .await
            .unwrap();
        test_server.server.agents.lock().await.clear_test_runtimes();

        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        test_server
            .server
            .handle_prompt_await(
                &serde_json::json!({
                    "session_key": "cron/job-1/run-1",
                    "message": "check approvals",
                }),
                reply_tx,
            )
            .await;

        let body = reply_rx.await.unwrap();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        // This test server has no default workspace, so setup fails after the
        // cloud row exists and before the prompt is written.
        assert_eq!(v["ok"], false, "{v}");
        assert!(v["error"].as_str().is_some_and(|e| !e.is_empty()), "{v}");

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let snap = mock.state();
        assert_eq!(
            snap.cron_sessions.len(),
            1,
            "must not create a second session"
        );
        assert_eq!(snap.messages_inserted.len(), 1);
        assert_eq!(
            snap.messages_inserted[0].session_id,
            created["session_id"].as_str().unwrap()
        );
        assert!(snap.messages_inserted[0]
            .metadata_json
            .contains("\"turn_status\":\"failed\""));
    }

    #[tokio::test]
    async fn prompt_await_without_a_session_does_not_create_one() {
        use crate::backend::mock::MockBackend;
        use crate::backend::Backend;
        use std::sync::Arc;

        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut test_server = test_server_with_cloud_api(backend);
        test_server.server.agents.lock().await.clear_test_runtimes();

        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        test_server
            .server
            .handle_prompt_await(
                &serde_json::json!({
                    "session_key": "cron/job-1/run-1",
                    "message": "check approvals",
                }),
                reply_tx,
            )
            .await;

        let body = reply_rx.await.unwrap();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], false);
        assert!(mock.state().cron_sessions.is_empty());
        assert!(mock.state().messages_inserted.is_empty());
    }

    /// A cron run, then someone writes in its session after the idle sweep
    /// stopped the runtime. Whoever brings the session back — the
    /// `session/live` resume or a desktop RuntimeStart — must land on the pi
    /// session the job ran in, not a blank one that never saw the job.
    ///
    /// The agent's default workspace (`ws-default`, where cloud seats the
    /// agent when it creates a cron session) is not where this job runs
    /// (`ws-cron`), so the session's seat has to follow the job.
    async fn cron_session_after_idle_eviction() -> (
        crate::daemon::server::tests::TestServer,
        MockBackend,
        Arc<std::sync::Mutex<Vec<crate::runtime::test_support::CapturedAttach>>>,
        (tempfile::TempDir, tempfile::TempDir),
        String,
    ) {
        let default_ws = tempfile::tempdir().unwrap();
        let cron_ws = tempfile::tempdir().unwrap();
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        {
            let mut state = mock.state();
            state.agent_defaults.insert(
                "agent-actor".to_string(),
                AgentDefaults {
                    default_agent_type: None,
                    default_workspace_id: Some("ws-default".to_string()),
                },
            );
            for (id, dir) in [("ws-default", &default_ws), ("ws-cron", &cron_ws)] {
                state.workspaces_by_id.insert(
                    id.into(),
                    WorkspaceRow {
                        id: id.into(),
                        team_id: "team-test".into(),
                        path: Some(dir.path().to_string_lossy().into_owned()),
                        archived: false,
                        agent_id: None,
                    },
                );
            }
            state.sessions.insert(
                "cron-session".into(),
                crate::backend::BackendSessionAndParticipants {
                    session: crate::backend::BackendSessionRow {
                        id: "cron-session".into(),
                        team_id: "team-test".into(),
                        created_by_actor_id: Some("agent-actor".into()),
                        primary_agent_id: Some("agent-actor".into()),
                        mode: "collab".into(),
                        title: "Cron: PPS alert detail dispatch daily".into(),
                        summary: String::new(),
                        idea_id: None,
                        parent_session_id: None,
                        thread_root_message_id: None,
                        created_at: chrono::Utc::now(),
                    },
                    participants: Vec::new(),
                },
            );
            state.session_workspaces.insert(
                ("cron-session".into(), "agent-actor".into()),
                "ws-default".into(),
            );
        }
        let backend: Arc<dyn Backend> = Arc::new(mock.clone());
        let mut fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };

        let context = fixture
            .server
            .assemble_execution_context(
                cron_ws.path().to_string_lossy().as_ref(),
                Some(cron_ws.path().to_string_lossy().as_ref()),
                None,
                true,
                Some(PermissionPolicy::Full),
            )
            .await
            .unwrap();
        let cron_acp = fixture
            .server
            .create_cron_gateway_session(
                "team-test",
                "cron/job-pps/run-1",
                "cron-session",
                None,
                context,
                None,
            )
            .await
            .unwrap();

        // The idle sweep detaches the runtime once the job has been quiet.
        fixture
            .server
            .agents
            .lock()
            .await
            .stop_runtime("cron-session")
            .await;

        (fixture, mock, captures, (cron_ws, default_ws), cron_acp)
    }

    #[tokio::test]
    async fn a_cron_run_seats_the_agent_on_the_jobs_workspace() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (_fixture, mock, _captures, _workspaces, _cron_acp) =
            cron_session_after_idle_eviction().await;

        assert_eq!(
            mock.fetch_session_workspace("cron-session", "agent-actor")
                .await
                .unwrap()
                .as_deref(),
            Some("ws-cron"),
            "the files pane and the next runtime start read the seat"
        );
    }

    #[tokio::test]
    async fn a_message_after_idle_eviction_resumes_the_cron_runs_pi_session() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, _mock, captures, (cron_ws, _default_ws), cron_acp) =
            cron_session_after_idle_eviction().await;

        let resumed = fixture
            .server
            .resume_historical_runtimes_for_session("cron-session")
            .await;

        assert!(
            resumed,
            "session/live found nothing to resume for the cron session; the message is dropped"
        );
        let captures = captures.lock().unwrap();
        let resume = captures.last().unwrap();
        assert_eq!(
            resume.resume_acp_session_id.as_deref(),
            Some(cron_acp.as_str()),
            "the follow-up must reattach the pi session the cron job ran in"
        );
        assert_eq!(resume.working_directory, cron_ws.path());
    }

    #[tokio::test]
    async fn a_desktop_start_after_idle_eviction_resumes_the_cron_runs_pi_session() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, mock, captures, _workspaces, cron_acp) =
            cron_session_after_idle_eviction().await;
        let agent_type = fixture.server.agents.lock().await.default_agent_type();

        // The desktop starts the runtime in the workspace the seat names.
        let seat = mock
            .fetch_session_workspace("cron-session", "agent-actor")
            .await
            .unwrap()
            .expect("cron session has a seat workspace");
        let seat_path = mock.state().workspaces_by_id[&seat].path.clone().unwrap();
        fixture
            .server
            .apply_start_runtime(
                agent_type,
                &seat,
                &seat_path,
                "cron-session",
                "",
                None,
                false,
                None,
                "",
                false,
                "",
            )
            .await
            .unwrap_or_else(|e| panic!("start failed: {}", e.error_message));

        let captures = captures.lock().unwrap();
        assert_eq!(
            captures.len(),
            2,
            "one attach for the cron run, one for the follow-up"
        );
        assert_eq!(
            captures[1].resume_acp_session_id.as_deref(),
            Some(cron_acp.as_str()),
            "the desktop start opened a blank pi session instead of the cron job's"
        );
    }
}
