//! ACP v1 stdio child process pool, handshake, and stdout event loop.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tracing::{debug, info, warn};

use super::client::AcpRpcClient;
use super::presets::{resolve_executable, ResolvedAcpLaunch};
use super::translate::{
    format_acp_session_id, parse_available_commands, permission_reply_result,
    translate_permission_request, translate_session_update, turn_close_event,
};
use super::{PendingAcpPermission, Shared};
use crate::process_util::CommandNoWindow;
use crate::proto::amux;
use crate::runtime::acp_event_frame::AcpEventFrame;
use crate::runtime::execution_context::{IsolationDomainKey, ProcessEnvRevision};
use crate::runtime::permission_policy::PermissionPolicy;
use crate::runtime::pi_rpc::translate::PROVIDER_ERROR_MESSAGE;

const STDERR_RING_CAP: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PoolKey {
    pub domain: IsolationDomainKey,
    pub env_revision: ProcessEnvRevision,
    pub worktree: String,
}

#[derive(Debug, Clone, Default)]
pub struct SpawnEnv {
    pub extra_env: HashMap<String, String>,
    pub force_env_override: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCapabilitiesSummary {
    pub load_session: bool,
    pub resume_session: bool,
    pub close_session: bool,
    pub fork_session: bool,
    pub mcp_http: bool,
    pub prompt_image: bool,
    pub system_prompt_append: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthMethodInfo {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpInitializeInfo {
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub capabilities: AcpCapabilitiesSummary,
    pub auth_methods: Vec<AcpAuthMethodInfo>,
}

pub struct AcpProcess {
    pub generation_id: String,
    pub pool_key: PoolKey,
    pub client: Arc<AcpRpcClient>,
    pub init_info: AcpInitializeInfo,
    pub spawn_env: SpawnEnv,
    stderr_tail: Arc<parking_lot::Mutex<VecDeque<String>>>,
    child: parking_lot::Mutex<Option<Child>>,
    last_active: parking_lot::Mutex<Instant>,
}

impl AcpProcess {
    pub fn touch(&self) {
        *self.last_active.lock() = Instant::now();
    }

    pub fn last_active(&self) -> Instant {
        *self.last_active.lock()
    }

    pub fn stderr_tail(&self) -> String {
        let guard = self.stderr_tail.lock();
        guard.iter().cloned().collect::<Vec<_>>().join("\n")
    }

    pub fn kill(&self) {
        if let Some(mut child) = self.child.lock().take() {
            let _ = child.start_kill();
        }
    }
}

impl Drop for AcpProcess {
    fn drop(&mut self) {
        self.kill();
    }
}

pub struct AcpProcessPool {
    children: parking_lot::Mutex<HashMap<PoolKey, Arc<AcpProcess>>>,
}

impl AcpProcessPool {
    pub fn new() -> Self {
        Self {
            children: parking_lot::Mutex::new(HashMap::new()),
        }
    }

    pub fn get(&self, key: &PoolKey) -> Option<Arc<AcpProcess>> {
        self.children.lock().get(key).cloned()
    }

    pub fn any_live(&self) -> Option<Arc<AcpProcess>> {
        self.children.lock().values().next().cloned()
    }

    pub fn live_count(&self) -> usize {
        self.children.lock().len()
    }

    pub fn remove_if_same(&self, key: &PoolKey, proc: &Arc<AcpProcess>) {
        let mut guard = self.children.lock();
        if guard
            .get(key)
            .is_some_and(|existing| Arc::ptr_eq(existing, proc))
        {
            guard.remove(key);
        }
    }

    pub fn invalidate_domain(&self, domain: &IsolationDomainKey) -> bool {
        let mut guard = self.children.lock();
        let before = guard.len();
        guard.retain(|k, p| {
            if &k.domain == domain {
                p.kill();
                false
            } else {
                true
            }
        });
        guard.len() != before
    }

    pub fn invalidate_all(&self) -> usize {
        let mut guard = self.children.lock();
        let count = guard.len();
        for (_, proc) in guard.drain() {
            proc.kill();
        }
        count
    }

    pub fn invalidate_unattached(&self, attached: &HashSet<PoolKey>) -> usize {
        let mut guard = self.children.lock();
        let mut removed = 0;
        guard.retain(|k, p| {
            if attached.contains(k) {
                true
            } else {
                p.kill();
                removed += 1;
                false
            }
        });
        removed
    }

    pub fn reap_idle(
        &self,
        attached: &HashSet<PoolKey>,
        now: Instant,
        ttl: Duration,
    ) -> usize {
        let mut guard = self.children.lock();
        let mut killed = 0;
        guard.retain(|k, p| {
            if attached.contains(k) {
                return true;
            }
            if now.saturating_duration_since(p.last_active()) >= ttl {
                p.kill();
                killed += 1;
                false
            } else {
                true
            }
        });
        killed
    }

    pub async fn ensure_with_env(
        &self,
        shared: &Arc<Shared>,
        key: &PoolKey,
        env: SpawnEnv,
    ) -> Result<Arc<AcpProcess>, String> {
        if let Some(existing) = self.get(key) {
            existing.touch();
            return Ok(existing);
        }

        let spawned = spawn_and_initialize(shared, key.clone(), env).await?;
        let mut guard = self.children.lock();
        if let Some(raced) = guard.get(key).cloned() {
            spawned.kill();
            raced.touch();
            return Ok(raced);
        }
        guard.insert(key.clone(), Arc::clone(&spawned));
        Ok(spawned)
    }
}

fn build_command(launch: &ResolvedAcpLaunch, worktree: &str, env: &SpawnEnv) -> Result<Command, String> {
    let raw_cmd = launch.command.trim();
    if raw_cmd.is_empty() {
        return Err(format!(
            "ACP provider '{}' has no command configured; set [agents.acp] command in daemon.toml",
            launch.provider_id
        ));
    }
    let resolved = resolve_executable(raw_cmd).ok_or_else(|| {
        format!(
            "ACP executable '{}' not found on PATH (provider '{}')",
            raw_cmd, launch.provider_id
        )
    })?;

    #[cfg(windows)]
    let mut cmd = {
        let ext = resolved
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        if matches!(ext.as_deref(), Some("cmd") | Some("bat")) {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(&resolved).args(&launch.args);
            c
        } else {
            let mut c = Command::new(&resolved);
            c.args(&launch.args);
            c
        }
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new(&resolved);
        c.args(&launch.args);
        c
    };

    cmd.no_window();
    if Path::new(worktree).is_dir() {
        cmd.current_dir(worktree);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // Apply preset-level extra env first, then session env.
    for (k, v) in &launch.extra_env {
        cmd.env(k, v);
    }
    for (k, v) in &env.extra_env {
        if env.force_env_override || std::env::var_os(k).is_none() {
            cmd.env(k, v);
        }
    }

    Ok(cmd)
}

async fn spawn_and_initialize(
    shared: &Arc<Shared>,
    pool_key: PoolKey,
    env: SpawnEnv,
) -> Result<Arc<AcpProcess>, String> {
    let mut cmd = build_command(&shared.launch, &pool_key.worktree, &env)?;
    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "failed to spawn ACP process '{}' ({}): {e}",
            shared.launch.command, shared.launch.provider_id
        )
    })?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "ACP child missing stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "ACP child missing stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "ACP child missing stderr".to_string())?;

    let client = AcpRpcClient::new(stdin);
    let stderr_tail = Arc::new(parking_lot::Mutex::new(VecDeque::with_capacity(
        STDERR_RING_CAP,
    )));
    let generation_id = uuid::Uuid::new_v4().to_string();

    // Drain stderr into ring buffer + tracing logs.
    let stderr_ring = Arc::clone(&stderr_tail);
    let provider_for_err = shared.launch.provider_id.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() {
                debug!(provider = %provider_for_err, stderr = %line, "acp child stderr");
                let mut ring = stderr_ring.lock();
                if ring.len() >= STDERR_RING_CAP {
                    ring.pop_front();
                }
                ring.push_back(line);
            }
        }
    });

    // Spawn stdout reader before sending `initialize` so responses resolve.
    let reader_shared = Arc::clone(shared);
    let reader_client = Arc::clone(&client);
    let reader_key = pool_key.clone();
    let reader_gen = generation_id.clone();
    tokio::spawn(async move {
        stdout_reader_loop(reader_shared, reader_client, reader_key, reader_gen, stdout).await;
    });

    // Perform standard ACP v1 `initialize` handshake.
    let init_resp = client
        .request(
            "initialize",
            serde_json::json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {
                    "name": "teamclu-amuxd",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }),
        )
        .await
        .map_err(|e| {
            let tail = stderr_tail
                .lock()
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join("\n");
            let _ = child.start_kill();
            if tail.trim().is_empty() {
                format!("ACP initialize failed: {e}")
            } else {
                format!("ACP initialize failed: {e}\n--- acp stderr ---\n{tail}")
            }
        })?;

    let init_info = parse_initialize_info(&init_resp);
    info!(
        provider = %shared.launch.provider_id,
        agent = init_info.agent_name.as_deref().unwrap_or("unknown"),
        version = init_info.agent_version.as_deref().unwrap_or(""),
        worktree = %pool_key.worktree,
        "ACP stdio child initialized"
    );

    *shared.last_init_info.lock() = Some(init_info.clone());

    Ok(Arc::new(AcpProcess {
        generation_id,
        pool_key,
        client,
        init_info,
        spawn_env: env,
        stderr_tail,
        child: parking_lot::Mutex::new(Some(child)),
        last_active: parking_lot::Mutex::new(Instant::now()),
    }))
}

pub fn parse_initialize_info(resp: &serde_json::Value) -> AcpInitializeInfo {
    let agent_name = resp
        .pointer("/agentInfo/name")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let agent_version = resp
        .pointer("/agentInfo/version")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let caps = resp.get("agentCapabilities");
    let load_session = caps
        .and_then(|c| c.get("loadSession").or_else(|| c.get("load_session")))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || caps
            .and_then(|c| {
                c.pointer("/sessionCapabilities/load")
                    .or_else(|| c.pointer("/session_capabilities/load"))
            })
            .is_some();
    let resume_session = caps
        .and_then(|c| {
            c.pointer("/sessionCapabilities/resume")
                .or_else(|| c.pointer("/session_capabilities/resume"))
        })
        .is_some();
    let close_session = caps
        .and_then(|c| {
            c.pointer("/sessionCapabilities/close")
                .or_else(|| c.pointer("/session_capabilities/close"))
        })
        .is_some();
    let fork_session = caps
        .and_then(|c| {
            c.pointer("/sessionCapabilities/fork")
                .or_else(|| c.pointer("/session_capabilities/fork"))
        })
        .is_some();
    let mcp_http = caps
        .and_then(|c| {
            c.pointer("/mcpCapabilities/http")
                .or_else(|| c.pointer("/mcp_capabilities/http"))
        })
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let prompt_image = caps
        .and_then(|c| c.pointer("/promptCapabilities/image"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let system_prompt_append = caps
        .and_then(|c| c.pointer("/_meta/antigravity/systemPrompt/append"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let auth_methods = resp
        .get("authMethods")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = m.get("id")?.as_str()?.to_string();
                    let name = m
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&id)
                        .to_string();
                    let description = m
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    Some(AcpAuthMethodInfo {
                        id,
                        name,
                        description,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    AcpInitializeInfo {
        agent_name,
        agent_version,
        capabilities: AcpCapabilitiesSummary {
            load_session,
            resume_session,
            close_session,
            fork_session,
            mcp_http,
            prompt_image,
            system_prompt_append,
        },
        auth_methods,
    }
}

async fn stdout_reader_loop(
    shared: Arc<Shared>,
    client: Arc<AcpRpcClient>,
    pool_key: PoolKey,
    generation_id: String,
    stdout: tokio::process::ChildStdout,
) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => {
                warn!(error = %e, "ACP stdout read error");
                break;
            }
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            debug!(line = %trimmed, "ignoring non-JSON line from ACP child");
            continue;
        };

        let has_method = msg.get("method").and_then(|v| v.as_str()).is_some();
        let has_id = msg.get("id").is_some();

        if !has_method && has_id {
            client.resolve_response(&msg);
            continue;
        }

        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = msg
            .get("params")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));

        if has_id {
            let rpc_id = msg.get("id").cloned().unwrap_or(serde_json::Value::Null);
            handle_server_request(&shared, &client, rpc_id, method, params).await;
        } else {
            handle_notification(&shared, method, params).await;
        }
    }

    // Child exited: fail pending RPCs, evict from pool, settle active turns.
    client.fail_all("ACP process exited unexpectedly");
    if let Some(live) = shared.pool.get(&pool_key) {
        if live.generation_id == generation_id {
            shared.pool.remove_if_same(&pool_key, &live);
        }
    }
    settle_turns_on_eof(&shared, &pool_key).await;
}

async fn handle_server_request(
    shared: &Arc<Shared>,
    client: &Arc<AcpRpcClient>,
    rpc_id: serde_json::Value,
    method: &str,
    params: serde_json::Value,
) {
    if method != "session/request_permission" {
        let _ = client
            .respond_error(rpc_id, -32601, &format!("unsupported client method: {method}"))
            .await;
        return;
    }

    let raw_sid = params
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let acp_sid = format_acp_session_id(&shared.launch.provider_id, raw_sid);

    let route_info = {
        let routes = shared.routes.lock();
        routes.get(&acp_sid).map(|r| {
            (
                r.permission,
                r.event_tx.clone(),
                r.turn_reply_to.clone(),
                r.turn_requester.clone(),
            )
        })
    };

    let request_id = uuid::Uuid::new_v4().to_string();
    let (proto_req, specs) = translate_permission_request(
        &request_id,
        &params,
        route_info
            .as_ref()
            .and_then(|(_, _, _, req)| req.as_deref()),
    );

    let Some((policy, event_tx, reply_to, _)) = route_info else {
        // Unknown / detached session: cancel permission so child never hangs.
        let reply = permission_reply_result(&specs, false, None);
        let _ = client.respond_result(rpc_id, reply).await;
        return;
    };

    if matches!(policy, PermissionPolicy::Full) {
        let reply = permission_reply_result(&specs, true, None);
        let _ = client.respond_result(rpc_id, reply).await;
        return;
    }

    shared.permissions.lock().insert(
        request_id.clone(),
        PendingAcpPermission {
            rpc_id,
            session_id: acp_sid.clone(),
            options: specs,
            client: Arc::clone(client),
        },
    );

    let frame = AcpEventFrame::new(
        acp_sid,
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::PermissionRequest(proto_req)),
            model: String::new(),
        },
    )
    .with_reply_to(reply_to);
    let _ = event_tx.send(frame).await;
}

async fn handle_notification(shared: &Arc<Shared>, method: &str, params: serde_json::Value) {
    if method != "session/update" {
        return;
    }
    let raw_sid = params
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if raw_sid.is_empty() {
        return;
    }
    let acp_sid = format_acp_session_id(&shared.launch.provider_id, raw_sid);
    let Some(update) = params.get("update") else {
        return;
    };

    let frames: Option<(crate::runtime::pi_rpc::event_sink::EventSink, Vec<AcpEventFrame>)> = {
        let mut routes = shared.routes.lock();
        if let Some(route) = routes.get_mut(&acp_sid) {
            let events = translate_session_update(update, &mut route.translate);
            let current_model = route.current_model.clone().unwrap_or_default();
            let reply_to = route.turn_reply_to.clone();
            let out = events
                .into_iter()
                .map(|mut ev| {
                    if matches!(
                        ev.event,
                        Some(amux::acp_event::Event::Output(_))
                            | Some(amux::acp_event::Event::Thinking(_))
                    ) {
                        ev.model = current_model.clone();
                    }
                    AcpEventFrame::new(acp_sid.clone(), ev).with_reply_to(reply_to.clone())
                })
                .collect();
            Some((route.event_tx.clone(), out))
        } else {
            // Buffer early `available_commands_update` emitted while `session/new`
            // is still completing so `attach` can flush it once the route lands.
            if update.get("sessionUpdate").and_then(|v| v.as_str())
                == Some("available_commands_update")
            {
                let cmds = parse_available_commands(update.get("availableCommands"));
                if !cmds.is_empty() {
                    shared.early_commands.lock().insert(acp_sid.clone(), cmds);
                }
            }
            None
        }
    };

    if let Some((sink, list)) = frames {
        for frame in list {
            let _ = sink.send(frame).await;
        }
    }
}

async fn settle_turns_on_eof(shared: &Arc<Shared>, pool_key: &PoolKey) {
    let victims: Vec<(
        String,
        crate::runtime::pi_rpc::event_sink::EventSink,
        Option<String>,
    )> = {
        let mut routes = shared.routes.lock();
        routes
            .iter_mut()
            .filter(|(_, r)| &r.pool_key == pool_key && r.turn_active)
            .map(|(sid, r)| {
                r.turn_active = false;
                r.user_cancel_requested = false;
                let reply_to = r.turn_reply_to.take();
                r.turn_requester = None;
                (sid.clone(), r.event_tx.clone(), reply_to)
            })
            .collect()
    };

    // Drop stale permissions belonging to these sessions.
    let victim_ids: HashSet<String> = victims.iter().map(|(id, _, _)| id.clone()).collect();
    if !victim_ids.is_empty() {
        shared
            .permissions
            .lock()
            .retain(|_, p| !victim_ids.contains(&p.session_id));
    }

    for (sid, sink, reply_to) in victims {
        let err_frame = AcpEventFrame::new(
            sid.clone(),
            amux::AcpEvent {
                event: Some(amux::acp_event::Event::Error(amux::AcpError {
                    message: PROVIDER_ERROR_MESSAGE.to_string(),
                    details: "ACP agent process exited unexpectedly".to_string(),
                })),
                model: String::new(),
            },
        )
        .with_reply_to(reply_to.clone());
        let _ = sink.send(err_frame).await;
        let _ = sink
            .send(AcpEventFrame::new(sid, turn_close_event()).with_reply_to(reply_to))
            .await;
    }
}
