//! Generic Agent Client Protocol (ACP v1 over stdio JSON-RPC) backend.
//!
//! Speaks standard ACP v1 (`initialize`, `session/new`, `session/load`,
//! `session/resume`, `session/prompt`, `session/cancel`, `session/set_model`,
//! `session/set_config_option`, `session/close`, `session/update`,
//! `session/request_permission`) so any ACP-compliant CLI — Antigravity (`agy`),
//! Claude Code (`claude-agent-acp`), Codex (`codex-acp`), Cursor, or custom —
//! works behind a single `AgentBackend` implementation.

pub mod client;
pub mod presets;
pub mod process;
pub mod translate;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

pub use presets::{pi_status_json, ResolvedAcpLaunch, ACP_PRESETS};

use self::client::AcpRpcClient;
use self::presets::resolve_executable;
use self::process::{AcpInitializeInfo, AcpProcess, AcpProcessPool, PoolKey, SpawnEnv};
use self::translate::{
    build_acp_mcp_servers, format_acp_session_id, parse_acp_session_id,
    parse_models_from_session_response, permission_reply_result, strip_provider_prefix,
    translate_prompt_outcome, turn_close_event, turn_open_event, AcpPermissionOptionSpec,
    AcpTranslateState,
};
use crate::config::AcpAgentConfig;
use crate::proto::amux;
use crate::runtime::acp_event_frame::AcpEventFrame;
use crate::runtime::backend::{AcpCommand, AcpStartupMetadata, AgentBackend};
use crate::runtime::execution_context::{IsolationDomainKey, ProcessEnvRevision};
use crate::runtime::manager::AgentLaunchConfig;
use crate::runtime::permission_policy::PermissionPolicy;
use crate::runtime::pi_rpc::event_sink::EventSink;
use crate::runtime::prompt_attachments::{self, ResolvedAttachment};

const UNATTACHED_HOST_TTL: Duration = Duration::from_secs(10 * 60);
const HOST_REAP_INTERVAL: Duration = Duration::from_secs(60);

pub(crate) struct Route {
    pub(crate) event_tx: EventSink,
    pub(crate) permission: PermissionPolicy,
    pub(crate) pool_key: PoolKey,
    pub(crate) raw_session_id: String,
    pub(crate) current_model: Option<String>,
    pub(crate) turn_active: bool,
    pub(crate) user_cancel_requested: bool,
    pub(crate) turn_reply_to: Option<String>,
    pub(crate) turn_requester: Option<String>,
    pub(crate) translate: AcpTranslateState,
}

pub(crate) struct PendingAcpPermission {
    pub(crate) rpc_id: serde_json::Value,
    pub(crate) session_id: String,
    pub(crate) options: Vec<AcpPermissionOptionSpec>,
    pub(crate) client: Arc<AcpRpcClient>,
}

pub(crate) struct Shared {
    pub(crate) launch: ResolvedAcpLaunch,
    pub(crate) pool: AcpProcessPool,
    pub(crate) routes: parking_lot::Mutex<HashMap<String, Route>>,
    pub(crate) permissions: parking_lot::Mutex<HashMap<String, PendingAcpPermission>>,
    pub(crate) early_commands: parking_lot::Mutex<HashMap<String, Vec<amux::AcpAvailableCommand>>>,
    pub(crate) cached_models: parking_lot::Mutex<Vec<amux::ModelInfo>>,
    pub(crate) cached_tier: parking_lot::Mutex<Option<serde_json::Value>>,
    pub(crate) last_init_info: parking_lot::Mutex<Option<AcpInitializeInfo>>,
}

impl Shared {
    fn new(launch: ResolvedAcpLaunch) -> Arc<Self> {
        Arc::new(Self {
            launch,
            pool: AcpProcessPool::new(),
            routes: parking_lot::Mutex::new(HashMap::new()),
            permissions: parking_lot::Mutex::new(HashMap::new()),
            early_commands: parking_lot::Mutex::new(HashMap::new()),
            cached_models: parking_lot::Mutex::new(Vec::new()),
            cached_tier: parking_lot::Mutex::new(None),
            last_init_info: parking_lot::Mutex::new(None),
        })
    }
}

pub struct AcpStdioBackend {
    shared: Arc<Shared>,
    cmd_tx: mpsc::Sender<AcpCommand>,
}

impl AcpStdioBackend {
    pub fn new(cfg: AcpAgentConfig) -> Self {
        let launch = ResolvedAcpLaunch::from_config(&cfg);
        let shared = Shared::new(launch);
        let (cmd_tx, cmd_rx) = mpsc::channel(256);

        let worker_shared = Arc::clone(&shared);
        tokio::spawn(async move {
            command_loop(worker_shared, cmd_rx).await;
        });

        let reaper_shared = Arc::downgrade(&shared);
        tokio::spawn(async move {
            reap_idle_hosts_loop(reaper_shared).await;
        });

        Self { shared, cmd_tx }
    }
}

fn canonical_dir(worktree: &str) -> String {
    let path = Path::new(worktree);
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    teamclu_runtime_env::path_for_node(&resolved)
        .to_string_lossy()
        .into_owned()
}

fn attached_pool_keys(shared: &Shared) -> HashSet<PoolKey> {
    shared
        .routes
        .lock()
        .values()
        .map(|r| r.pool_key.clone())
        .collect()
}

async fn reap_idle_hosts_loop(shared: std::sync::Weak<Shared>) {
    let mut tick = tokio::time::interval(HOST_REAP_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let Some(shared) = shared.upgrade() else {
            return;
        };
        let attached = attached_pool_keys(&shared);
        let killed = shared
            .pool
            .reap_idle(&attached, Instant::now(), UNATTACHED_HOST_TTL);
        if killed > 0 {
            info!(
                killed,
                live = shared.pool.live_count(),
                provider = %shared.launch.provider_id,
                "reaped idle ACP child processes"
            );
        }
    }
}

fn with_stderr_tail(proc: &Arc<AcpProcess>, error: String) -> String {
    let tail = proc.stderr_tail();
    if tail.trim().is_empty() {
        return error;
    }
    format!("{error}\n--- acp stderr (last lines) ---\n{tail}")
}

fn cache_session_metadata(
    shared: &Shared,
    models: &[amux::ModelInfo],
    resp: &serde_json::Value,
) {
    if !models.is_empty() {
        *shared.cached_models.lock() = models.to_vec();
    }
    if let Some(tier) = resp.pointer("/_meta/antigravity/tier") {
        if !tier.is_null() {
            *shared.cached_tier.lock() = Some(tier.clone());
        }
    }
}

async fn open_or_create_session(
    shared: &Arc<Shared>,
    proc: &Arc<AcpProcess>,
    worktree: &str,
    resume_raw_sid: Option<String>,
    forbid_new_session_fallback: bool,
) -> Result<(String, serde_json::Value), String> {
    let mcp_servers = build_acp_mcp_servers(
        Path::new(worktree),
        proc.init_info.capabilities.mcp_http,
        &proc.spawn_env.extra_env,
    );

    if let Some(raw_sid) = resume_raw_sid {
        let resume_method = if proc.init_info.capabilities.resume_session {
            Some("session/resume")
        } else if proc.init_info.capabilities.load_session {
            Some("session/load")
        } else {
            None
        };

        if let Some(method) = resume_method {
            let params = serde_json::json!({
                "sessionId": raw_sid,
                "cwd": worktree,
                "mcpServers": mcp_servers,
            });
            match proc.client.request(method, params).await {
                Ok(resp) => {
                    let sid = resp
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&raw_sid)
                        .to_string();
                    return Ok((sid, resp));
                }
                Err(e) => {
                    if forbid_new_session_fallback {
                        return Err(format!(
                            "ACP {method} failed for {raw_sid} (fallback forbidden): {e}"
                        ));
                    }
                    warn!(
                        provider = %shared.launch.provider_id,
                        method,
                        session_id = %raw_sid,
                        error = %e,
                        "ACP session resume failed; creating a new session"
                    );
                }
            }
        } else if forbid_new_session_fallback {
            return Err("ACP server does not advertise load/resume capability".into());
        }
    }

    let resp = proc
        .client
        .request(
            "session/new",
            serde_json::json!({
                "cwd": worktree,
                "mcpServers": mcp_servers,
            }),
        )
        .await
        .map_err(|e| format!("ACP session/new failed: {e}"))?;

    let raw_sid = resp
        .get("sessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "ACP session/new response missing sessionId".to_string())?;
    Ok((raw_sid, resp))
}

async fn apply_model_on_session(
    shared: &Shared,
    proc: &Arc<AcpProcess>,
    raw_session_id: &str,
    qualified_model_id: &str,
) -> Result<(), String> {
    let raw_model = strip_provider_prefix(&shared.launch.provider_id, qualified_model_id);
    if raw_model.is_empty() {
        return Ok(());
    }
    let set_res = proc
        .client
        .request(
            "session/set_model",
            serde_json::json!({
                "sessionId": raw_session_id,
                "modelId": raw_model,
            }),
        )
        .await;
    if set_res.is_ok() {
        return Ok(());
    }
    // Fallback to ACP v1 config option mutation when `session/set_model` is unsupported.
    let cfg_res = proc
        .client
        .request(
            "session/set_config_option",
            serde_json::json!({
                "sessionId": raw_session_id,
                "configId": "model",
                "value": raw_model,
            }),
        )
        .await;
    if cfg_res.is_ok() {
        return Ok(());
    }
    set_res.map(|_| ())
}

async fn close_turn(
    shared: &Arc<Shared>,
    acp_session_id: &str,
    outcome: Option<Result<serde_json::Value, String>>,
) {
    let closing = {
        let mut routes = shared.routes.lock();
        let Some(route) = routes.get_mut(acp_session_id) else {
            return;
        };
        if !route.turn_active {
            return;
        }
        route.turn_active = false;
        let user_cancel = route.user_cancel_requested;
        route.user_cancel_requested = false;
        let reply_to = route.turn_reply_to.take();
        route.turn_requester = None;
        route.translate.reset_turn();
        (route.event_tx.clone(), user_cancel, reply_to)
    };

    let (sink, user_cancel, reply_to) = closing;
    let err_event = match &outcome {
        Some(Ok(val)) => translate_prompt_outcome(Ok(val), user_cancel),
        Some(Err(e)) => translate_prompt_outcome(Err(e.as_str()), user_cancel),
        None => translate_prompt_outcome(Ok(&serde_json::json!({})), user_cancel),
    };
    if let Some(ev) = err_event {
        let _ = sink
            .send(AcpEventFrame::new(acp_session_id, ev).with_reply_to(reply_to.clone()))
            .await;
    }
    let _ = sink
        .send(AcpEventFrame::new(acp_session_id, turn_close_event()).with_reply_to(reply_to))
        .await;
}

async fn build_prompt_blocks(
    text: &str,
    attachment_urls: &[String],
    session_id: &str,
    supports_image: bool,
) -> Vec<serde_json::Value> {
    let mut blocks = Vec::new();
    let mut text_parts = Vec::new();
    if !text.is_empty() {
        text_parts.push(text.to_string());
    }

    if !attachment_urls.is_empty() {
        let resolved = prompt_attachments::resolve_all(attachment_urls, session_id).await;
        for entry in resolved {
            match entry.attachment {
                ResolvedAttachment::Image {
                    data_url,
                    mime,
                    filename,
                    ..
                } => {
                    if supports_image {
                        if let Some(base64_data) = data_url
                            .split_once(";base64,")
                            .map(|(_, data)| data)
                            .filter(|d| !d.is_empty())
                        {
                            blocks.push(serde_json::json!({
                                "type": "image",
                                "mimeType": mime,
                                "data": base64_data,
                            }));
                            continue;
                        }
                    }
                    let label = filename.unwrap_or_else(|| "image".to_string());
                    text_parts.push(format!("[Attached image: {label}]"));
                }
                ResolvedAttachment::LocalFile {
                    path,
                    filename,
                    mime,
                    ..
                } => {
                    text_parts.push(format!("[Attached file: {filename} ({mime}) at {path}]"));
                }
                ResolvedAttachment::Link { url, filename, .. } => {
                    text_parts.push(format!("[Attached link: {filename}: {url}]"));
                }
            }
        }
    }

    let combined_text = text_parts.join("\n\n");
    if !combined_text.is_empty() || blocks.is_empty() {
        blocks.insert(
            0,
            serde_json::json!({
                "type": "text",
                "text": combined_text,
            }),
        );
    }
    blocks
}

async fn command_loop(shared: Arc<Shared>, mut rx: mpsc::Receiver<AcpCommand>) {
    while let Some(cmd) = rx.recv().await {
        match cmd {
            AcpCommand::AttachSession { startup_tx, .. } => {
                // `AcpStdioBackend::attach_session` attaches directly rather
                // than going through the command channel.
                let _ = startup_tx.send(Err("unexpected AttachSession on ACP command loop".into()));
            }
            AcpCommand::DetachSession { acp_session_id, ack } => {
                let removed = shared.routes.lock().remove(&acp_session_id);
                shared
                    .permissions
                    .lock()
                    .retain(|_, p| p.session_id != acp_session_id);
                if let Some(route) = removed {
                    if let Some(proc) = shared.pool.get(&route.pool_key) {
                        if proc.init_info.capabilities.close_session {
                            let client = Arc::clone(&proc.client);
                            let raw_sid = route.raw_session_id;
                            tokio::spawn(async move {
                                let _ = client
                                    .request(
                                        "session/close",
                                        serde_json::json!({ "sessionId": raw_sid }),
                                    )
                                    .await;
                            });
                        }
                    }
                }
                if let Some(ack) = ack {
                    let _ = ack.send(());
                }
            }
            AcpCommand::Prompt {
                acp_session_id,
                text,
                attachment_urls,
                requester_actor_id,
                reply_to_message_id,
            } => {
                let snapshot = {
                    let mut routes = shared.routes.lock();
                    routes.get_mut(&acp_session_id).map(|r| {
                        r.turn_active = true;
                        r.user_cancel_requested = false;
                        r.turn_reply_to = reply_to_message_id.clone();
                        r.turn_requester = requester_actor_id.clone();
                        r.translate.reset_turn();
                        (
                            r.pool_key.clone(),
                            r.raw_session_id.clone(),
                            r.event_tx.clone(),
                        )
                    })
                };
                let Some((pool_key, raw_sid, sink)) = snapshot else {
                    warn!(session_id = %acp_session_id, "ACP prompt for unknown session");
                    continue;
                };

                let Some(proc) = shared.pool.get(&pool_key) else {
                    let _ = sink
                        .send(
                            AcpEventFrame::new(acp_session_id.clone(), turn_open_event())
                                .with_reply_to(reply_to_message_id.clone()),
                        )
                        .await;
                    close_turn(
                        &shared,
                        &acp_session_id,
                        Some(Err("ACP process is not running; reattach session".into())),
                    )
                    .await;
                    continue;
                };
                proc.touch();

                // Open the turn immediately before spawning the prompt task so
                // streaming notifications land inside Idle→Active→Idle.
                let _ = sink
                    .send(
                        AcpEventFrame::new(acp_session_id.clone(), turn_open_event())
                            .with_reply_to(reply_to_message_id),
                    )
                    .await;

                let shared_bg = Arc::clone(&shared);
                let sid_bg = acp_session_id.clone();
                let supports_image = proc.init_info.capabilities.prompt_image;
                tokio::spawn(async move {
                    let blocks =
                        build_prompt_blocks(&text, &attachment_urls, &sid_bg, supports_image).await;
                    let result = proc
                        .client
                        .request_unbounded(
                            "session/prompt",
                            serde_json::json!({
                                "sessionId": raw_sid,
                                "prompt": blocks,
                            }),
                        )
                        .await;
                    proc.touch();
                    close_turn(&shared_bg, &sid_bg, Some(result)).await;
                });
            }
            AcpCommand::Cancel { acp_session_id } => {
                let target = {
                    let mut routes = shared.routes.lock();
                    routes.get_mut(&acp_session_id).map(|r| {
                        r.user_cancel_requested = true;
                        (r.pool_key.clone(), r.raw_session_id.clone())
                    })
                };
                if let Some((pool_key, raw_sid)) = target {
                    if let Some(proc) = shared.pool.get(&pool_key) {
                        let _ = proc
                            .client
                            .notify(
                                "session/cancel",
                                serde_json::json!({ "sessionId": raw_sid }),
                            )
                            .await;
                    }
                    // Dismiss any pending permission requests for this session
                    // so the child can unwind cleanly.
                    let pending_for_session: Vec<PendingAcpPermission> = {
                        let mut perms = shared.permissions.lock();
                        let keys: Vec<String> = perms
                            .iter()
                            .filter(|(_, p)| p.session_id == acp_session_id)
                            .map(|(k, _)| k.clone())
                            .collect();
                        keys.into_iter().filter_map(|k| perms.remove(&k)).collect()
                    };
                    for p in pending_for_session {
                        let reply = permission_reply_result(&p.options, false, None);
                        let _ = p.client.respond_result(p.rpc_id, reply).await;
                    }
                    close_turn(&shared, &acp_session_id, None).await;
                }
            }
            AcpCommand::ResolvePermission {
                request_id,
                granted,
                option_id,
            } => {
                let pending = shared.permissions.lock().remove(&request_id);
                if let Some(p) = pending {
                    let reply = permission_reply_result(&p.options, granted, option_id.as_deref());
                    if let Err(e) = p.client.respond_result(p.rpc_id, reply).await {
                        warn!(request_id, error = %e, "failed to send ACP permission reply");
                    }
                } else {
                    debug!(request_id, "ResolvePermission for unknown/settled ACP id");
                }
            }
            AcpCommand::AnswerQuestion { request_id, .. } => {
                debug!(
                    request_id,
                    "AnswerQuestion is not used by standard ACP stdio backend"
                );
            }
            AcpCommand::SetModel {
                acp_session_id,
                model_id,
            } => {
                let target = {
                    let mut routes = shared.routes.lock();
                    routes.get_mut(&acp_session_id).map(|r| {
                        r.current_model = Some(model_id.clone());
                        (r.pool_key.clone(), r.raw_session_id.clone())
                    })
                };
                if let Some((pool_key, raw_sid)) = target {
                    if let Some(proc) = shared.pool.get(&pool_key) {
                        if let Err(e) =
                            apply_model_on_session(&shared, &proc, &raw_sid, &model_id).await
                        {
                            warn!(
                                session_id = %acp_session_id,
                                model_id = %model_id,
                                error = %e,
                                "ACP set_model failed"
                            );
                        }
                    }
                }
            }
            AcpCommand::SetSessionPermission {
                acp_session_id,
                permission,
                cleared_tx,
            } => {
                {
                    let mut routes = shared.routes.lock();
                    if let Some(route) = routes.get_mut(&acp_session_id) {
                        route.permission = permission;
                    }
                }
                let mut cleared = Vec::new();
                if matches!(permission, PermissionPolicy::Full) {
                    let pending_for_session: Vec<(String, PendingAcpPermission)> = {
                        let mut perms = shared.permissions.lock();
                        let keys: Vec<String> = perms
                            .iter()
                            .filter(|(_, p)| p.session_id == acp_session_id)
                            .map(|(k, _)| k.clone())
                            .collect();
                        keys.into_iter()
                            .filter_map(|k| perms.remove(&k).map(|v| (k, v)))
                            .collect()
                    };
                    for (req_id, p) in pending_for_session {
                        let reply = permission_reply_result(&p.options, true, None);
                        let _ = p.client.respond_result(p.rpc_id, reply).await;
                        cleared.push(req_id);
                    }
                }
                if let Some(tx) = cleared_tx {
                    let _ = tx.send(cleared);
                }
            }
        }
    }
}

#[async_trait]
impl AgentBackend for AcpStdioBackend {
    async fn attach_session(
        &mut self,
        _agent_type: amux::AgentType,
        _launch: &AgentLaunchConfig,
        isolation_domain: IsolationDomainKey,
        process_env_revision: ProcessEnvRevision,
        extra_env: HashMap<String, String>,
        force_env_override: bool,
        worktree: String,
        resume_acp_session_id: Option<String>,
        initial_model_override: Option<String>,
        model_mru: Vec<String>,
        _initial_prompt: String,
        event_tx: mpsc::Sender<AcpEventFrame>,
        permission: PermissionPolicy,
        forbid_new_session_fallback: bool,
        _teamclu_session_id: String,
    ) -> crate::error::Result<(mpsc::Sender<AcpCommand>, AcpStartupMetadata)> {
        let canonical = canonical_dir(&worktree);
        let key = PoolKey {
            domain: isolation_domain,
            env_revision: process_env_revision,
            worktree: canonical.clone(),
        };
        let env = SpawnEnv {
            extra_env,
            force_env_override,
        };
        let proc = self
            .shared
            .pool
            .ensure_with_env(&self.shared, &key, env)
            .await
            .map_err(crate::error::AmuxError::Agent)?;

        let resume_raw = resume_acp_session_id
            .as_deref()
            .and_then(|id| parse_acp_session_id(&self.shared.launch.provider_id, id))
            .map(str::to_string);

        let (raw_sid, resp) = open_or_create_session(
            &self.shared,
            &proc,
            &canonical,
            resume_raw,
            forbid_new_session_fallback,
        )
        .await
        .map_err(|e| crate::error::AmuxError::Agent(with_stderr_tail(&proc, e)))?;

        let acp_session_id = format_acp_session_id(&self.shared.launch.provider_id, &raw_sid);

        let (available_models, session_current_model) = parse_models_from_session_response(
            &self.shared.launch.provider_id,
            &self.shared.launch.provider_name,
            &resp,
        );
        cache_session_metadata(&self.shared, &available_models, &resp);

        let catalog_ids: Vec<String> = available_models.iter().map(|m| m.id.clone()).collect();
        let mut initial_model = initial_model_override
            .filter(|m| !m.trim().is_empty())
            .filter(|m| catalog_ids.is_empty() || catalog_ids.iter().any(|c| c == m));

        if let Some(ref target_model) = initial_model {
            if session_current_model.as_deref() != Some(target_model.as_str()) {
                if let Err(e) =
                    apply_model_on_session(&self.shared, &proc, &raw_sid, target_model).await
                {
                    warn!(
                        provider = %self.shared.launch.provider_id,
                        model = %target_model,
                        error = %e,
                        "ACP initial set_model failed; keeping server default"
                    );
                    initial_model = None;
                }
            }
        }
        if initial_model.is_none() {
            initial_model = crate::config::first_available(
                session_current_model.into_iter().chain(model_mru),
                &catalog_ids,
            );
        }

        let sink = EventSink::forward_to(event_tx);
        self.shared.routes.lock().insert(
            acp_session_id.clone(),
            Route {
                event_tx: sink.clone(),
                permission,
                pool_key: key,
                raw_session_id: raw_sid,
                current_model: initial_model.clone(),
                turn_active: false,
                user_cancel_requested: false,
                turn_reply_to: None,
                turn_requester: None,
                translate: AcpTranslateState::default(),
            },
        );

        // Flush any `available_commands_update` buffered during `session/new`.
        let early_cmds = self.shared.early_commands.lock().remove(&acp_session_id);
        if let Some(cmds) = early_cmds {
            let _ = sink
                .send(AcpEventFrame::new(
                    acp_session_id.clone(),
                    amux::AcpEvent {
                        event: Some(amux::acp_event::Event::AvailableCommands(
                            amux::AcpAvailableCommands { commands: cmds },
                        )),
                        model: String::new(),
                    },
                ))
                .await;
        }

        info!(
            provider = %self.shared.launch.provider_id,
            session_id = %acp_session_id,
            worktree = %canonical,
            models = available_models.len(),
            initial_model = initial_model.as_deref().unwrap_or(""),
            "ACP stdio session attached"
        );

        Ok((
            self.cmd_tx.clone(),
            AcpStartupMetadata {
                available_models,
                initial_model,
                acp_session_id,
                host_generation_id: proc.generation_id.clone(),
            },
        ))
    }

    async fn prewarm(&mut self, _launch_configs: &HashMap<amux::AgentType, AgentLaunchConfig>) {}

    async fn prewarm_with_env(
        &mut self,
        _launch_configs: &HashMap<amux::AgentType, AgentLaunchConfig>,
        extra_env: HashMap<String, String>,
        force_env_override: bool,
        worktree: Option<&str>,
    ) {
        let Some(wt) = worktree.filter(|w| !w.trim().is_empty()) else {
            return;
        };
        let canonical = canonical_dir(wt);
        let key = PoolKey {
            domain: IsolationDomainKey::Workspace(canonical.clone()),
            env_revision: ProcessEnvRevision::from_bindings(&extra_env),
            worktree: canonical,
        };
        let _ = self
            .shared
            .pool
            .ensure_with_env(
                &self.shared,
                &key,
                SpawnEnv {
                    extra_env,
                    force_env_override,
                },
            )
            .await;
    }

    async fn prewarm_workspace(
        &mut self,
        _launch_configs: &HashMap<amux::AgentType, AgentLaunchConfig>,
        isolation_domain: IsolationDomainKey,
        process_env_revision: ProcessEnvRevision,
        extra_env: HashMap<String, String>,
        force_env_override: bool,
        worktree: &str,
    ) {
        let canonical = canonical_dir(worktree);
        let key = PoolKey {
            domain: isolation_domain,
            env_revision: process_env_revision,
            worktree: canonical,
        };
        let _ = self
            .shared
            .pool
            .ensure_with_env(
                &self.shared,
                &key,
                SpawnEnv {
                    extra_env,
                    force_env_override,
                },
            )
            .await;
    }

    fn evict_agent_types(&mut self, _agent_types: &[amux::AgentType]) -> usize {
        self.shared.cached_models.lock().clear();
        self.shared.pool.invalidate_all()
    }

    fn invalidate_workspace_host(&mut self, domain: &IsolationDomainKey) -> bool {
        self.shared.pool.invalidate_domain(domain)
    }

    fn invalidate_all_workspace_hosts(&mut self) -> usize {
        self.shared.cached_models.lock().clear();
        self.shared.pool.invalidate_all()
    }

    fn invalidate_unattached_workspace_hosts(&mut self) -> usize {
        let attached = attached_pool_keys(&self.shared);
        self.shared.pool.invalidate_unattached(&attached)
    }

    async fn shutdown_for_exit(&mut self) -> usize {
        self.shared.pool.invalidate_all()
    }

    fn host_count(&self) -> usize {
        self.shared.pool.live_count()
    }

    async fn model_catalog(
        &mut self,
        workspace_path: &Path,
    ) -> crate::error::Result<Vec<amux::ModelInfo>> {
        let canonical = canonical_dir(&workspace_path.to_string_lossy());
        self.model_catalog_for_context(
            workspace_path,
            IsolationDomainKey::Workspace(canonical),
            ProcessEnvRevision::from_bindings(&HashMap::new()),
            HashMap::new(),
        )
        .await
    }

    async fn model_catalog_for_context(
        &mut self,
        workspace_path: &Path,
        isolation_domain: IsolationDomainKey,
        process_env_revision: ProcessEnvRevision,
        extra_env: HashMap<String, String>,
    ) -> crate::error::Result<Vec<amux::ModelInfo>> {
        {
            let cached = self.shared.cached_models.lock();
            if !cached.is_empty() {
                return Ok(cached.clone());
            }
        }

        let canonical = canonical_dir(&workspace_path.to_string_lossy());
        let key = PoolKey {
            domain: isolation_domain,
            env_revision: process_env_revision,
            worktree: canonical.clone(),
        };
        let proc = self
            .shared
            .pool
            .ensure_with_env(
                &self.shared,
                &key,
                SpawnEnv {
                    extra_env,
                    force_env_override: false,
                },
            )
            .await
            .map_err(crate::error::AmuxError::Agent)?;

        let resp = proc
            .client
            .request(
                "session/new",
                serde_json::json!({
                    "cwd": canonical,
                    "mcpServers": [],
                }),
            )
            .await
            .map_err(|e| crate::error::AmuxError::Agent(with_stderr_tail(&proc, e)))?;

        let (models, _) = parse_models_from_session_response(
            &self.shared.launch.provider_id,
            &self.shared.launch.provider_name,
            &resp,
        );
        cache_session_metadata(&self.shared, &models, &resp);

        if let Some(raw_sid) = resp.get("sessionId").and_then(|v| v.as_str()) {
            if proc.init_info.capabilities.close_session {
                let _ = proc
                    .client
                    .request("session/close", serde_json::json!({ "sessionId": raw_sid }))
                    .await;
            }
        }

        Ok(models)
    }

    fn supports_team_gateway(&self) -> bool {
        false
    }

    fn catalog_key(&self) -> String {
        format!("acp:{}", self.shared.launch.provider_id)
    }

    fn is_launchable(&self, _launch: &AgentLaunchConfig) -> bool {
        resolve_executable(&self.shared.launch.command).is_some()
    }

    async fn acp_status(
        &mut self,
        workspace_path: Option<&Path>,
        refresh: bool,
    ) -> crate::error::Result<serde_json::Value> {
        let cfg = crate::config::AgentsConfig::load_default();
        let resolved_path = resolve_executable(&self.shared.launch.command);
        let binary_found = resolved_path.is_some();

        let mut probe_error: Option<String> = None;
        if refresh {
            self.shared.cached_models.lock().clear();
        }

        let need_probe = binary_found
            && (refresh
                || self.shared.last_init_info.lock().is_none()
                || self.shared.cached_models.lock().is_empty());

        if need_probe {
            let cwd = workspace_path
                .filter(|p| p.is_dir())
                .map(Path::to_path_buf)
                .unwrap_or_else(crate::config::layout::root);
            if let Err(e) = self.model_catalog(&cwd).await {
                probe_error = Some(e.to_string());
            }
        }

        let init_info = self
            .shared
            .pool
            .any_live()
            .map(|p| p.init_info.clone())
            .or_else(|| self.shared.last_init_info.lock().clone());
        let models = self.shared.cached_models.lock().clone();
        let tier = self.shared.cached_tier.lock().clone();

        Ok(serde_json::json!({
            "activeRuntime": "acp",
            "configuredRuntime": cfg.runtime.unwrap_or_else(|| "acp".to_string()),
            "acp": {
                "provider": self.shared.launch.provider_id,
                "providerName": self.shared.launch.provider_name,
                "command": self.shared.launch.command,
                "args": self.shared.launch.args,
                "binaryFound": binary_found,
                "resolvedPath": resolved_path.map(|p| p.to_string_lossy().into_owned()),
                "loginHint": self.shared.launch.login_hint,
                "agentName": init_info.as_ref().and_then(|i| i.agent_name.clone()),
                "agentVersion": init_info.as_ref().and_then(|i| i.agent_version.clone()),
                "capabilities": init_info.as_ref().map(|i| &i.capabilities),
                "authMethods": init_info.as_ref().map(|i| &i.auth_methods).unwrap_or(&Vec::new()),
                "tier": tier,
                "modelCount": models.len(),
                "error": probe_error,
            },
            "presets": ACP_PRESETS,
        }))
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    /// Real `agy acp` smoke test. Run manually:
    /// `cargo test --bin amuxd live_agy_acp -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "requires a logged-in `agy` on PATH"]
    async fn live_agy_acp_prompt_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().to_string_lossy().into_owned();
        let mut backend = AcpStdioBackend::new(AcpAgentConfig::default());
        let (event_tx, mut event_rx) = mpsc::channel(256);
        let launch = AgentLaunchConfig::new("agy", Vec::new(), "acp");
        let (cmd_tx, meta) = backend
            .attach_session(
                amux::AgentType::Pi,
                &launch,
                IsolationDomainKey::Workspace(wt.clone()),
                ProcessEnvRevision::from_bindings(&HashMap::new()),
                HashMap::new(),
                false,
                wt,
                None,
                None,
                Vec::new(),
                String::new(),
                event_tx,
                PermissionPolicy::Full,
                false,
                "live-test".into(),
            )
            .await
            .expect("attach");
        println!("session={} models={} initial={:?}", meta.acp_session_id, meta.available_models.len(), meta.initial_model);
        assert!(meta.acp_session_id.starts_with("acp:antigravity:"));
        assert!(!meta.available_models.is_empty());

        cmd_tx
            .send(AcpCommand::Prompt {
                acp_session_id: meta.acp_session_id.clone(),
                text: "Reply with exactly OK and nothing else. Do not call any tools.".into(),
                attachment_urls: Vec::new(),
                requester_actor_id: None,
                reply_to_message_id: None,
            })
            .await
            .unwrap();

        let mut text = String::new();
        let mut opened = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
        loop {
            let frame = tokio::time::timeout_at(deadline, event_rx.recv())
                .await
                .expect("timed out waiting for turn end")
                .expect("channel closed");
            match frame.event.event {
                Some(amux::acp_event::Event::Output(o)) => text.push_str(&o.text),
                Some(amux::acp_event::Event::StatusChange(sc)) => {
                    if sc.new_status == amux::AgentStatus::Active as i32 {
                        opened = true;
                    } else if sc.new_status == amux::AgentStatus::Idle as i32 && opened {
                        break;
                    }
                }
                Some(amux::acp_event::Event::Error(e)) => panic!("agent error: {e:?}"),
                _ => {}
            }
        }
        println!("reply={text:?}");
        assert!(text.contains("OK"));
        backend.shutdown_for_exit().await;
    }
}
