//! Collab session cold attach: resume backend sessions from `runtimes.toml` bindings.

use tracing::{info, warn};

use crate::channels::ColdAttach;
use crate::config::SessionBinding;
use crate::daemon::session_resume::{resolve_backend_session_id, BACKEND_SESSION_NOT_RESUMABLE};
use crate::proto::amux;

use super::{DaemonServer, StartRuntimeError, StartRuntimeOutcome};

impl DaemonServer {
    /// Resolve workspace for MQTT / cold paths: participant row, then default.
    pub(super) async fn resolve_collab_workspace_id(
        &self,
        cloud_session_id: &str,
    ) -> Option<String> {
        if let Ok(Some(ws)) = self
            .backend
            .fetch_session_workspace(cloud_session_id, self.backend.actor_id())
            .await
        {
            if !ws.trim().is_empty() {
                return Some(ws);
            }
        }
        let default = self.resolve_default_workspace_for_publish().await.0;
        if default.trim().is_empty() {
            None
        } else {
            Some(default)
        }
    }

    /// Pick a unique binding when workspace is unknown. Returns None if ambiguous.
    pub(super) fn resolve_binding_workspace_for_cold_attach(
        &self,
        cloud_session_id: &str,
        agent_type: amux::AgentType,
        workspace_hint: Option<&str>,
    ) -> Option<String> {
        if let Some(ws) = workspace_hint.filter(|s| !s.is_empty()) {
            return Some(ws.to_string());
        }
        let matches: Vec<_> = self
            .sessions
            .all_for_session(cloud_session_id)
            .into_iter()
            .filter(|b| b.agent_type == agent_type as i32)
            .collect();
        match matches.len() {
            0 => None,
            1 => Some(matches[0].workspace_id.clone()),
            _ => {
                warn!(
                    session_id = %cloud_session_id,
                    count = matches.len(),
                    "cold attach: ambiguous bindings for session; skipping auto-resume"
                );
                None
            }
        }
    }

    /// Attach a live runtime for `(session, workspace, agent_type)` using stored binding.
    ///
    /// `client_permission_mode` is the caller's wire mode (`""` when the
    /// caller has none); it is resolved exactly as a fresh spawn resolves it.
    pub(super) async fn attach_collab_from_binding(
        &mut self,
        cloud_session_id: &str,
        agent_type: amux::AgentType,
        workspace_id: &str,
        initial_prompt: &str,
        initial_model_override: Option<&str>,
        forbid_new_session_fallback: bool,
        client_permission_mode: &str,
        remember_permission: bool,
        log_label: &'static str,
    ) -> Result<Option<String>, StartRuntimeError> {
        if cloud_session_id.is_empty() || workspace_id.is_empty() {
            return Ok(None);
        }

        if self
            .agents
            .lock()
            .await
            .get_handle(cloud_session_id)
            .is_some()
        {
            return Ok(Some(cloud_session_id.to_string()));
        }

        let Some(acp_resume) =
            resolve_backend_session_id(&self.sessions, cloud_session_id, agent_type, workspace_id)
        else {
            return Ok(None);
        };

        let worktree = match self.workspace_resolver.resolve(workspace_id).await {
            Ok(ws) if !ws.path.trim().is_empty() => ws.path,
            _ => {
                warn!(
                    session_id = %cloud_session_id,
                    workspace_id = %workspace_id,
                    log_label,
                    "attach_collab_from_binding: workspace resolve failed"
                );
                return Ok(None);
            }
        };

        let mut context = match self
            .assemble_stored_execution_context(&worktree, workspace_id)
            .await
        {
            Ok(context) => context,
            Err(e) => {
                warn!(
                    session_id = %cloud_session_id,
                    workspace_id = %workspace_id,
                    error = %e,
                    log_label,
                    "attach_collab_from_binding: assemble execution context failed"
                );
                return Ok(None);
            }
        };

        // The stored env only knows the `gateway:` workspace prefix. A binding
        // a desktop RuntimeStart wrote carries the real workspace id, so a
        // chat-bound session that had been idle-evicted used to resume as Ask
        // — whatever the client asked for — and the next chat turn, which
        // reuses the live attachment, waited on an approval nobody in the chat
        // could give. An empty client mode keeps the last mode this session
        // ran with, which is what a daemon-only restart has.
        // An app's main session runs unattended too (spec 2026-11-29 §9 Q7).
        let is_gateway = context.spawn_env.is_gateway
            || crate::http::app_ops::is_main_session_worktree(&worktree)
            || self.session_has_gateway_binding(cloud_session_id).await;
        let permission =
            self.permission_for_session_start(cloud_session_id, is_gateway, client_permission_mode);
        context.spawn_env.permission = Some(permission);

        info!(
            session_id = %cloud_session_id,
            workspace_id = %workspace_id,
            backend_session_id = %acp_resume,
            permission = %permission,
            log_label,
            "attach_collab_from_binding: resuming stored backend session"
        );

        let resume_res = {
            let mut agents = self.agents.lock().await;
            // Asked again under the lock the resume holds, because the check
            // at the top was not: resolving the workspace and env in between
            // is long enough for a chat turn to attach this session itself,
            // and `resume_agent` would replace that runtime under the turn
            // using it (`no agent for acp_session_id`). A chat's own inbound
            // write echoing back over `session/live` is exactly that race.
            if agents.get_handle(cloud_session_id).is_some() {
                return Ok(Some(cloud_session_id.to_string()));
            }
            agents
                .resume_agent(
                    cloud_session_id,
                    &acp_resume,
                    agent_type,
                    workspace_id,
                    Some(workspace_id),
                    initial_prompt,
                    forbid_new_session_fallback,
                    context,
                )
                .await
        };

        let new_acp_sid = match resume_res {
            Ok(sid) => sid,
            Err(e) if forbid_new_session_fallback => {
                return Err(StartRuntimeError {
                    error_code: BACKEND_SESSION_NOT_RESUMABLE.to_string(),
                    error_message: format!("backend session {acp_resume} not resumable: {e}"),
                    failed_stage: "binding_resume".to_string(),
                });
            }
            Err(e) => {
                warn!(
                    session_id = %cloud_session_id,
                    log_label,
                    "attach_collab_from_binding: resume failed: {e}"
                );
                return Ok(None);
            }
        };

        self.remember_client_permission(
            cloud_session_id,
            client_permission_mode,
            permission,
            remember_permission,
        );
        self.finalize_binding_resume(
            cloud_session_id,
            workspace_id,
            agent_type,
            &new_acp_sid,
            initial_model_override,
        )
        .await;

        Ok(Some(cloud_session_id.to_string()))
    }

    /// `runtimeStart` cold path after warm dedup miss.
    pub(super) async fn try_resume_runtime_for_start(
        &mut self,
        cloud_session_id: &str,
        agent_type: amux::AgentType,
        workspace_id: &str,
        initial_prompt: &str,
        initial_model_override: Option<&str>,
        client_permission_mode: &str,
        remember_permission: bool,
    ) -> Result<Option<StartRuntimeOutcome>, StartRuntimeError> {
        if cloud_session_id.is_empty() || workspace_id.is_empty() {
            return Ok(None);
        }

        let runtime_id = self
            .attach_collab_from_binding(
                cloud_session_id,
                agent_type,
                workspace_id,
                initial_prompt,
                initial_model_override,
                true,
                client_permission_mode,
                remember_permission,
                "runtime_start",
            )
            .await?;

        Ok(runtime_id.map(|id| StartRuntimeOutcome {
            runtime_id: id,
            session_id: cloud_session_id.to_string(),
        }))
    }

    /// MQTT `session/live`: no in-memory runtime — resume from binding if possible.
    pub(super) async fn resume_historical_runtimes_for_session(
        &mut self,
        session_id: &str,
    ) -> bool {
        let bindings: Vec<SessionBinding> = self
            .sessions
            .all_for_session(session_id)
            .into_iter()
            .cloned()
            .collect();
        if bindings.is_empty() {
            return false;
        }

        let workspace_hint = self.resolve_collab_workspace_id(session_id).await;
        let binding_count = bindings.len();

        for binding in bindings {
            let agent_type = match amux::AgentType::try_from(binding.agent_type) {
                Ok(at) => at,
                Err(_) => {
                    let agents = self.agents.lock().await;
                    agents.default_agent_type()
                }
            };

            let workspace_id = if let Some(hint) = workspace_hint.clone().filter(|w| !w.is_empty())
            {
                if hint != binding.workspace_id && binding_count > 1 {
                    continue;
                }
                hint
            } else {
                binding.workspace_id.clone()
            };

            match self
                .attach_collab_from_binding(
                    session_id,
                    agent_type,
                    &workspace_id,
                    "",
                    None,
                    false,
                    "",
                    false,
                    "session_live",
                )
                .await
            {
                Ok(Some(_)) => return true,
                Ok(None) => continue,
                Err(e) => {
                    warn!(
                        session_id = %session_id,
                        workspace_id = %workspace_id,
                        agent_type = ?agent_type,
                        error = %e.error_message,
                        "resume_historical_runtimes_for_session: binding resume failed"
                    );
                }
            }
        }
        false
    }

    /// A mention in a session this daemon has never run: start a fresh
    /// runtime on the agent's seat in that session — the workspace its
    /// participant row names (#1430) — instead of dropping the message
    /// (docs/specs/2026-11-29-app-agent-session-design.md §4.6, D10). An app's
    /// main session, a channel session and a cron session all arrive here.
    ///
    /// Only the seat: the default workspace would put the turn wherever this
    /// daemon happens to default to, which for an app's main session is the
    /// wrong checkout and the wrong deploy rules. No seat, or a seat whose
    /// path is not on this machine, returns false and the caller drops.
    ///
    /// The permission mode is the session's own (remembered, or the default):
    /// a visitor's action must not widen what the agent may do.
    pub(super) async fn cold_start_runtime_on_seat(&mut self, session_id: &str) -> SeatStart {
        let seat = match self
            .backend
            .fetch_session_workspace(session_id, self.backend.actor_id())
            .await
        {
            Ok(Some(ws)) if !ws.trim().is_empty() => ws,
            Ok(_) => return SeatStart::NoSeat,
            Err(e) => {
                warn!(session_id = %session_id, error = %e, "cold start on seat: seat lookup failed");
                return SeatStart::Failed(e.to_string());
            }
        };
        let worktree = match self.workspace_resolver.resolve(&seat).await {
            Ok(ws)
                if !ws.path.trim().is_empty() && std::path::Path::new(ws.path.trim()).is_dir() =>
            {
                ws.path
            }
            _ => {
                warn!(
                    session_id = %session_id,
                    workspace_id = %seat,
                    "cold start on seat: the seat's path is not on this machine"
                );
                return SeatStart::NotOnThisMachine;
            }
        };
        let agent_type = self.agents.lock().await.default_agent_type();
        info!(
            session_id = %session_id,
            workspace_id = %seat,
            worktree = %worktree,
            "cold start on seat: starting a runtime for a mention"
        );
        match self
            .apply_start_runtime(
                agent_type, &seat, &worktree, session_id, "", None, false, None, "", false, "",
            )
            .await
        {
            Ok(_) => SeatStart::Started,
            Err(e) => {
                warn!(
                    session_id = %session_id,
                    workspace_id = %seat,
                    error = %e.error_message,
                    "cold start on seat: start failed"
                );
                SeatStart::Failed(e.error_message)
            }
        }
    }

    pub(super) async fn finalize_binding_resume(
        &mut self,
        cloud_session_id: &str,
        workspace_id: &str,
        agent_type: amux::AgentType,
        acp_session_id: &str,
        initial_model_override: Option<&str>,
    ) {
        match self
            .backend
            .fetch_session_cursor(cloud_session_id, self.backend.actor_id())
            .await
        {
            Ok(cursor) => {
                self.agents
                    .lock()
                    .await
                    .set_session_cursor(cloud_session_id, cursor);
            }
            Err(e) => {
                warn!(
                    session_id = %cloud_session_id,
                    "fetch_session_cursor failed after resume: {e}"
                );
            }
        }

        self.sessions.upsert(SessionBinding::new(
            cloud_session_id,
            workspace_id,
            agent_type as i32,
            acp_session_id,
        ));
        let _ = self.sessions.save(&self.sessions_path);

        if let Some(model_id) = initial_model_override.filter(|m| !m.is_empty()) {
            let mut agents = self.agents.lock().await;
            if let Err(e) = agents.send_set_model(cloud_session_id, model_id).await {
                warn!(
                    session_id = %cloud_session_id,
                    model_id,
                    "set_model after binding resume failed: {e}"
                );
            } else {
                agents.set_current_model(cloud_session_id, model_id);
            }
        }

        self.publish_runtime_state_by_id(cloud_session_id).await;
        self.catchup_runtime(cloud_session_id).await;
    }

    /// A chat turn found no live runtime for its session.
    ///
    /// `Resume` is the resume a desktop message gets, keyed by the workspace
    /// the chat runs in, so an idle-evicted chat picks its conversation back up
    /// instead of starting over. `Record` stores what a chat spawned when there
    /// was nothing to resume, which is what makes the next cold start resumable.
    pub(crate) async fn serve_cold_attach(&mut self, request: ColdAttach) {
        let agent_type = self.agents.lock().await.default_agent_type();
        match request {
            ColdAttach::Resume {
                cloud_session_id,
                workspace_id,
                reply,
            } => {
                let attached = self
                    .attach_collab_from_binding(
                        &cloud_session_id,
                        agent_type,
                        &workspace_id,
                        "",
                        None,
                        false,
                        "",
                        false,
                        "gateway_cold_attach",
                    )
                    .await;
                let acp = match attached {
                    Ok(Some(_)) => self
                        .agents
                        .lock()
                        .await
                        .get_handle(&cloud_session_id)
                        .map(|h| h.acp_session_id.clone())
                        .filter(|sid| !sid.is_empty()),
                    Ok(None) => None,
                    Err(e) => {
                        warn!(
                            session_id = %cloud_session_id,
                            workspace_id = %workspace_id,
                            error = %e.error_message,
                            "gateway cold attach: resume failed; the chat starts a fresh session"
                        );
                        None
                    }
                };
                let _ = reply.send(acp);
            }
            ColdAttach::Record {
                cloud_session_id,
                workspace_id,
                acp_session_id,
            } => {
                self.upsert_session_binding(
                    &cloud_session_id,
                    &workspace_id,
                    agent_type,
                    &acp_session_id,
                );
            }
        }
    }

    pub(super) fn upsert_session_binding(
        &mut self,
        cloud_session_id: &str,
        workspace_id: &str,
        agent_type: amux::AgentType,
        acp_session_id: &str,
    ) {
        self.sessions.upsert(SessionBinding::new(
            cloud_session_id,
            workspace_id,
            agent_type as i32,
            acp_session_id,
        ));
        let _ = self.sessions.save(&self.sessions_path);
    }
}

/// What [`DaemonServer::cold_start_runtime_on_seat`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum SeatStart {
    Started,
    /// The agent's participant row names no workspace.
    NoSeat,
    /// It names one whose path is not on this machine.
    NotOnThisMachine,
    /// The seat lookup or the start itself failed.
    Failed(String),
}

impl SeatStart {
    pub(super) fn is_started(&self) -> bool {
        matches!(self, SeatStart::Started)
    }

    /// The line posted in the session when a mention could not be delivered
    /// (spec 2026-11-29 §10): without it the sender only sees no reply.
    pub(super) fn undelivered_notice(&self) -> Option<String> {
        let why = match self {
            SeatStart::Started => return None,
            SeatStart::NoSeat => {
                "它在这个会话里没有绑定工作区。请先为它选好工作区，再重新发送。".to_string()
            }
            SeatStart::NotOnThisMachine => {
                "它在这个会话里绑定的工作区不在运行它的这台设备上。".to_string()
            }
            SeatStart::Failed(e) => format!("启动失败：{e}"),
        };
        Some(format!("agent 收到了提及，但没能处理这条消息：{why}"))
    }

    pub(super) fn reason_code(&self) -> &'static str {
        match self {
            SeatStart::Started => "started",
            SeatStart::NoSeat => "no_seat",
            SeatStart::NotOnThisMachine => "seat_not_on_this_machine",
            SeatStart::Failed(_) => "start_failed",
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::backend::mock::MockBackend;
    use crate::backend::{Backend, WorkspaceRow};
    use crate::channels::ColdAttach;
    use crate::config::SessionBinding;
    use crate::daemon::server::tests::test_server_with_cloud_api;
    use crate::proto::amux;
    use crate::runtime::execution_context::{IsolationDomainKey, ProcessEnvRevision};
    use crate::runtime::PermissionPolicy;

    #[tokio::test]
    async fn collab_runtime_ensure_resume_propagates_workspace_attach_context() {
        let workspace = tempfile::tempdir().unwrap();
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        mock.state().workspaces_by_id.insert(
            "ws-a".into(),
            WorkspaceRow {
                id: "ws-a".into(),
                team_id: "team-test".into(),
                path: Some(workspace.path().to_string_lossy().into_owned()),
                archived: false,
                agent_id: None,
            },
        );
        let backend: Arc<dyn Backend> = Arc::new(mock);
        let mut fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };
        fixture.server.sessions.upsert(SessionBinding::new(
            "session-a",
            "ws-a",
            amux::AgentType::Opencode as i32,
            "acp-a",
        ));

        assert!(
            fixture
                .server
                .resume_historical_runtimes_for_session("session-a")
                .await
        );

        let captures = captures.lock().unwrap();
        assert_eq!(captures.len(), 1);
        assert_eq!(
            captures[0].domain,
            IsolationDomainKey::Workspace("ws-a".into())
        );
        assert_eq!(captures[0].working_directory, workspace.path());
        assert_eq!(
            captures[0].process_env_revision,
            ProcessEnvRevision::from_bindings(&captures[0].extra_env)
        );
    }

    #[tokio::test]
    async fn stored_workspace_scoped_gateway_resume_lookup_failure_does_not_attach_bare_env() {
        let workspace = tempfile::tempdir().unwrap();
        let backend: Arc<dyn Backend> =
            Arc::new(MockBackend::with_identity("team-test", "agent-actor"));
        let mut fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };
        fixture.server.sessions.upsert(SessionBinding::new(
            "session-gateway",
            "gateway:wecom://bot/chat",
            amux::AgentType::Opencode as i32,
            "acp-gw",
        ));

        assert!(
            !fixture
                .server
                .resume_historical_runtimes_for_session("session-gateway")
                .await,
            "workspace-scoped stored gateway must fail closed when identity lookup fails"
        );
        assert!(
            captures.lock().unwrap().is_empty(),
            "failed workspace lookup must not attach with UnscopedAgent and bare env"
        );
    }

    /// A session whose binding a desktop RuntimeStart wrote (real workspace
    /// id, not `gateway:`), optionally bound to a chat. Returns the fixture
    /// with a capturing backend installed plus the workspace dir guard.
    async fn stored_binding_fixture(
        chat_binding: Option<&str>,
    ) -> (
        crate::daemon::server::tests::TestServer,
        Arc<std::sync::Mutex<Vec<crate::runtime::test_support::CapturedAttach>>>,
        tempfile::TempDir,
    ) {
        let workspace = tempfile::tempdir().unwrap();
        let mock = Arc::new(MockBackend::with_identity("team-test", "actor-config-test"));
        mock.state().workspaces_by_id.insert(
            "ws-a".into(),
            WorkspaceRow {
                id: "ws-a".into(),
                team_id: "team-test".into(),
                path: Some(workspace.path().to_string_lossy().into_owned()),
                archived: false,
                agent_id: None,
            },
        );
        mock.state().sessions.insert(
            "chat-session".into(),
            crate::backend::BackendSessionAndParticipants {
                session: crate::backend::BackendSessionRow {
                    id: "chat-session".into(),
                    team_id: "team-test".into(),
                    created_by_actor_id: Some("human-actor".into()),
                    primary_agent_id: Some("actor-config-test".into()),
                    mode: "chat".into(),
                    title: "WeCom DM".into(),
                    summary: String::new(),
                    idea_id: None,
                    parent_session_id: None,
                    thread_root_message_id: None,
                    created_at: chrono::Utc::now(),
                },
                participants: Vec::new(),
            },
        );
        if let Some(binding) = chat_binding {
            mock.state()
                .session_bindings
                .insert("chat-session".into(), binding.into());
        }
        let backend: Arc<dyn Backend> = mock;
        let mut fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };
        fixture.server.sessions.upsert(SessionBinding::new(
            "chat-session",
            "ws-a",
            amux::AgentType::Pi as i32,
            "acp-old",
        ));
        (fixture, captures, workspace)
    }

    async fn cold_runtime_start(
        fixture: &mut crate::daemon::server::tests::TestServer,
        workspace: &tempfile::TempDir,
        permission_mode: &str,
    ) {
        cold_runtime_start_with(fixture, workspace, permission_mode, false, "").await;
    }

    async fn cold_runtime_start_with(
        fixture: &mut crate::daemon::server::tests::TestServer,
        workspace: &tempfile::TempDir,
        permission_mode: &str,
        remember: bool,
        device_default: &str,
    ) {
        fixture
            .server
            .apply_start_runtime(
                amux::AgentType::Pi,
                "ws-a",
                workspace.path().to_string_lossy().as_ref(),
                "chat-session",
                "",
                None,
                false,
                None,
                permission_mode,
                remember,
                device_default,
            )
            .await
            .unwrap_or_else(|e| panic!("start failed: {}", e.error_message));
    }

    fn only_permission(
        captures: &std::sync::Mutex<Vec<crate::runtime::test_support::CapturedAttach>>,
    ) -> PermissionPolicy {
        let captures = captures.lock().unwrap();
        assert_eq!(captures.len(), 1, "expected exactly one attach");
        captures[0].permission
    }

    #[tokio::test]
    async fn cold_resume_honors_client_full_access() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;
        cold_runtime_start(&mut fixture, &workspace, "full_access").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    #[tokio::test]
    async fn cold_resume_of_chat_bound_session_defaults_to_full_access() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;
        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    #[tokio::test]
    async fn session_live_resume_of_chat_bound_session_is_full_access() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;
        assert!(
            fixture
                .server
                .resume_historical_runtimes_for_session("chat-session")
                .await
        );
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    #[tokio::test]
    async fn cold_resume_keeps_an_explicit_ask_on_a_chat_bound_session() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;
        cold_runtime_start(&mut fixture, &workspace, "default").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);
    }

    async fn cold_attach_resume(
        fixture: &mut crate::daemon::server::tests::TestServer,
        workspace_id: &str,
    ) -> Option<String> {
        let (reply, answer) = tokio::sync::oneshot::channel();
        fixture
            .server
            .serve_cold_attach(ColdAttach::Resume {
                cloud_session_id: "chat-session".into(),
                workspace_id: workspace_id.into(),
                reply,
            })
            .await;
        answer.await.unwrap()
    }

    #[tokio::test]
    async fn a_cold_chat_resumes_the_session_it_had() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;

        let acp = cold_attach_resume(&mut fixture, "ws-a").await;

        assert_eq!(acp.as_deref(), Some("captured-1"));
        let captures = captures.lock().unwrap();
        assert_eq!(captures.len(), 1);
        assert_eq!(
            captures[0].resume_acp_session_id.as_deref(),
            Some("acp-old")
        );
        assert_eq!(captures[0].permission, PermissionPolicy::Full);
    }

    #[tokio::test]
    async fn a_live_runtime_answers_a_cold_chat_without_a_second_attach() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;

        let first = cold_attach_resume(&mut fixture, "ws-a").await;
        let second = cold_attach_resume(&mut fixture, "ws-a").await;

        assert_eq!(first, second);
        assert_eq!(captures.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn what_a_chat_spawned_is_what_its_next_cold_start_resumes() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;

        fixture
            .server
            .serve_cold_attach(ColdAttach::Record {
                cloud_session_id: "chat-session".into(),
                workspace_id: "ws-a".into(),
                acp_session_id: "acp-new".into(),
            })
            .await;
        cold_attach_resume(&mut fixture, "ws-a").await;

        let captures = captures.lock().unwrap();
        assert_eq!(
            captures[0].resume_acp_session_id.as_deref(),
            Some("acp-new")
        );
    }

    #[tokio::test]
    async fn a_cold_chat_with_nothing_stored_is_told_to_start_fresh() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;

        // Stored under ws-a; the chat runs somewhere else.
        assert_eq!(cold_attach_resume(&mut fixture, "ws-other").await, None);
        assert!(captures.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn session_live_resume_of_desktop_session_still_asks() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) = stored_binding_fixture(None).await;
        assert!(
            fixture
                .server
                .resume_historical_runtimes_for_session("chat-session")
                .await
        );
        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);
    }

    /// Offline restart and every other daemon-owned resume pass an empty
    /// client mode. The mode the desktop last applied has to survive that.
    #[tokio::test]
    async fn empty_client_mode_keeps_a_persisted_full_access_choice() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;
        fixture
            .server
            .sessions
            .set_permission_mode("chat-session", "full_access");

        cold_runtime_start(&mut fixture, &workspace, "").await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            Some("full_access")
        );
    }

    #[tokio::test]
    async fn session_live_resume_keeps_a_persisted_full_access_choice() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, _workspace) = stored_binding_fixture(None).await;
        fixture
            .server
            .sessions
            .set_permission_mode("chat-session", "full_access");

        assert!(
            fixture
                .server
                .resume_historical_runtimes_for_session("chat-session")
                .await
        );

        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    /// A channel session defaults to Full, but an explicit Ask the user left
    /// behind is the mode the next unattended resume runs with.
    #[tokio::test]
    async fn empty_client_mode_keeps_a_persisted_ask_on_a_chat_bound_session() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;
        fixture
            .server
            .sessions
            .set_permission_mode("chat-session", "default");

        cold_runtime_start(&mut fixture, &workspace, "").await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);
    }

    /// A second desktop opening the session sends its own mode with the start.
    /// Neither a cold start nor a reuse of the live runtime may replace what
    /// the session already has, in either direction.
    #[tokio::test]
    async fn a_start_does_not_replace_a_persisted_choice() {
        for (recorded, sent, expected) in [
            ("full_access", "default", PermissionPolicy::Full),
            ("default", "full_access", PermissionPolicy::Ask),
        ] {
            let home = tempfile::tempdir().unwrap();
            let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
            let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;
            fixture
                .server
                .sessions
                .set_permission_mode("chat-session", recorded);

            cold_runtime_start_with(&mut fixture, &workspace, sent, true, "").await;
            assert_eq!(only_permission(&captures), expected);

            // Same start again: the runtime is live now, so this is the reuse path.
            cold_runtime_start_with(&mut fixture, &workspace, sent, true, "").await;
            assert_eq!(captures.lock().unwrap().len(), 1, "reused, not respawned");
            assert!(fixture.server.agents.lock().await.policy_log().is_empty());
            assert_eq!(
                fixture.server.sessions.permission_mode("chat-session"),
                Some(recorded)
            );
        }
    }

    /// With nothing recorded, a start that reaches a runtime a mention already
    /// brought up still fills the gap.
    #[tokio::test]
    async fn a_start_fills_a_missing_choice_on_a_live_runtime() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;
        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);

        cold_runtime_start_with(&mut fixture, &workspace, "full_access", true, "").await;

        assert_eq!(
            fixture.server.agents.lock().await.policy_log(),
            vec![("chat-session".to_string(), PermissionPolicy::Full, 0)]
        );
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            Some("full_access")
        );
    }

    #[tokio::test]
    async fn a_full_access_start_is_what_the_next_restart_uses() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;

        cold_runtime_start_with(&mut fixture, &workspace, "full_access", true, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            Some("full_access")
        );

        fixture
            .server
            .agents
            .lock()
            .await
            .stop_runtime("chat-session")
            .await;
        captures.lock().unwrap().clear();

        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    fn permission_request(
        mode: &str,
        remember: bool,
    ) -> (
        crate::proto::teamclu::RpcRequest,
        crate::proto::teamclu::SessionPermissionModeRequest,
    ) {
        (
            crate::proto::teamclu::RpcRequest {
                request_id: "perm-cold".into(),
                requester_client_id: String::new(),
                requester_actor_id: "human-actor".into(),
                method: None,
            },
            crate::proto::teamclu::SessionPermissionModeRequest {
                session_id: "chat-session".into(),
                permission_mode: mode.into(),
                remember,
                set_device_default: false,
            },
        )
    }

    /// A phone picks full access while the session is cold, then the daemon
    /// resumes it on its own (no mode on the start). The choice must stick.
    #[tokio::test]
    async fn a_remembered_mode_set_while_cold_is_what_the_next_resume_uses() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;

        let (request, body) = permission_request("full_access", true);
        let response = fixture
            .server
            .handle_session_permission_mode(&request, &body)
            .await;
        assert!(response.success, "{}", response.error);
        match response.result {
            Some(crate::proto::teamclu::rpc_response::Result::SessionPermissionModeResult(r)) => {
                assert!(r.accepted);
                assert_eq!(r.effective_mode, "full_access");
            }
            other => panic!("unexpected result: {other:?}"),
        }
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            Some("full_access")
        );

        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    /// Without `remember` there is nothing to keep and nothing live to change.
    #[tokio::test]
    async fn an_unremembered_mode_on_a_cold_session_is_rejected_and_not_stored() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, _captures, _workspace) = stored_binding_fixture(None).await;

        let (request, body) = permission_request("full_access", false);
        let response = fixture
            .server
            .handle_session_permission_mode(&request, &body)
            .await;
        assert!(!response.success);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            None
        );
    }

    #[tokio::test]
    async fn toggling_full_access_is_kept_across_a_restart() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;
        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            None
        );

        let request = crate::proto::teamclu::RpcRequest {
            request_id: "perm-1".into(),
            requester_client_id: String::new(),
            requester_actor_id: "human-actor".into(),
            method: None,
        };
        let response = fixture
            .server
            .handle_session_permission_mode(
                &request,
                &crate::proto::teamclu::SessionPermissionModeRequest {
                    session_id: "chat-session".into(),
                    permission_mode: "full_access".into(),
                    remember: true,
                    set_device_default: false,
                },
            )
            .await;
        assert!(response.success, "{}", response.error);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            Some("full_access")
        );

        fixture
            .server
            .agents
            .lock()
            .await
            .stop_runtime("chat-session")
            .await;
        captures.lock().unwrap().clear();

        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    #[tokio::test]
    async fn a_device_default_of_full_access_covers_a_session_with_no_record() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;

        cold_runtime_start_with(&mut fixture, &workspace, "", false, "full_access").await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            None
        );
        assert_eq!(
            fixture.server.sessions.default_permission_mode(),
            Some("full_access")
        );
    }

    #[tokio::test]
    async fn a_resolved_full_access_start_does_not_become_a_session_record() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;

        cold_runtime_start_with(
            &mut fixture,
            &workspace,
            "full_access",
            false,
            "full_access",
        )
        .await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            None
        );

        fixture
            .server
            .agents
            .lock()
            .await
            .stop_runtime("chat-session")
            .await;
        captures.lock().unwrap().clear();
        fixture
            .server
            .sessions
            .set_default_permission_mode("default");

        cold_runtime_start(&mut fixture, &workspace, "").await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);
        assert_eq!(
            fixture.server.sessions.default_permission_mode(),
            Some("default")
        );
    }

    #[tokio::test]
    async fn a_session_record_wins_over_the_device_default() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) = stored_binding_fixture(None).await;
        fixture
            .server
            .sessions
            .set_permission_mode("chat-session", "full_access");
        fixture
            .server
            .sessions
            .set_default_permission_mode("default");

        cold_runtime_start(&mut fixture, &workspace, "").await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }

    #[tokio::test]
    async fn a_channel_session_stays_full_access_when_the_device_default_is_ask() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, captures, workspace) =
            stored_binding_fixture(Some("wecom://bot/chat")).await;
        fixture
            .server
            .sessions
            .set_default_permission_mode("default");

        cold_runtime_start(&mut fixture, &workspace, "").await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            None
        );
    }

    #[tokio::test]
    async fn setting_the_device_default_does_not_need_a_live_session() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let (mut fixture, _captures, _workspace) = stored_binding_fixture(None).await;
        let request = crate::proto::teamclu::RpcRequest {
            request_id: "default-1".into(),
            requester_client_id: String::new(),
            requester_actor_id: "human-actor".into(),
            method: None,
        };
        let response = fixture
            .server
            .handle_session_permission_mode(
                &request,
                &crate::proto::teamclu::SessionPermissionModeRequest {
                    session_id: String::new(),
                    permission_mode: "full_access".into(),
                    remember: false,
                    set_device_default: true,
                },
            )
            .await;
        assert!(response.success, "{}", response.error);
        assert_eq!(
            fixture.server.sessions.default_permission_mode(),
            Some("full_access")
        );
        assert_eq!(
            fixture.server.sessions.permission_mode("chat-session"),
            None
        );
    }

    /// Spec 2026-11-29 D10: a mention in a session this daemon never ran
    /// starts a runtime on the agent's seat; with no seat, nothing starts.
    #[tokio::test]
    async fn a_mention_with_no_runtime_starts_one_on_the_seat_only() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let workspace = tempfile::tempdir().unwrap();
        let mock = Arc::new(MockBackend::with_identity("team-test", "agent-actor"));
        mock.state().workspaces_by_id.insert(
            "ws-main".into(),
            WorkspaceRow {
                id: "ws-main".into(),
                team_id: "team-test".into(),
                path: Some(workspace.path().to_string_lossy().into_owned()),
                archived: false,
                agent_id: None,
            },
        );
        mock.state().sessions.insert(
            "app-main".into(),
            crate::backend::BackendSessionAndParticipants {
                session: crate::backend::BackendSessionRow {
                    id: "app-main".into(),
                    team_id: "team-test".into(),
                    created_by_actor_id: Some("owner-actor".into()),
                    primary_agent_id: Some("agent-actor".into()),
                    mode: "collab".into(),
                    title: "账本 · 主会话".into(),
                    summary: String::new(),
                    idea_id: None,
                    parent_session_id: None,
                    thread_root_message_id: None,
                    created_at: chrono::Utc::now(),
                },
                participants: Vec::new(),
            },
        );
        let backend: Arc<dyn Backend> = mock.clone();
        let mut fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };

        assert_eq!(
            fixture.server.cold_start_runtime_on_seat("app-main").await,
            super::SeatStart::NoSeat,
            "no seat, no runtime"
        );
        assert!(captures.lock().unwrap().is_empty());

        mock.state().session_workspaces.insert(
            ("app-main".to_string(), "agent-actor".to_string()),
            "ws-main".to_string(),
        );
        assert!(fixture
            .server
            .cold_start_runtime_on_seat("app-main")
            .await
            .is_started());
        let captures = captures.lock().unwrap();
        assert_eq!(captures.len(), 1, "one runtime started");
        assert_eq!(
            captures[0].permission,
            PermissionPolicy::Ask,
            "an ordinary seat keeps the session's own mode"
        );
    }

    /// A seated session this daemon never ran, plus the people who write in it.
    async fn seated_session_fixture(
        worktree: &std::path::Path,
    ) -> (
        crate::daemon::server::tests::TestServer,
        Arc<MockBackend>,
        Arc<std::sync::Mutex<Vec<crate::runtime::test_support::CapturedAttach>>>,
    ) {
        let mock = Arc::new(MockBackend::with_identity("team-test", "agent-actor"));
        {
            let mut state = mock.state();
            state.workspaces_by_id.insert(
                "ws-seat".into(),
                WorkspaceRow {
                    id: "ws-seat".into(),
                    team_id: "team-test".into(),
                    path: Some(worktree.to_string_lossy().into_owned()),
                    archived: false,
                    agent_id: None,
                },
            );
            state.sessions.insert(
                "seated".into(),
                crate::backend::BackendSessionAndParticipants {
                    session: crate::backend::BackendSessionRow {
                        id: "seated".into(),
                        team_id: "team-test".into(),
                        created_by_actor_id: Some("human-1".into()),
                        primary_agent_id: Some("agent-actor".into()),
                        mode: "collab".into(),
                        title: "remote".into(),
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
                ("seated".to_string(), "agent-actor".to_string()),
                "ws-seat".to_string(),
            );
            for (id, kind) in [
                ("human-1", "member"),
                ("human-2", "member"),
                ("customer-1", "external"),
                ("agent-2", "agent"),
            ] {
                state.actors_by_id.insert(
                    id.into(),
                    crate::backend::records::ActorDirectoryRow {
                        id: id.into(),
                        display_name: Some(id.into()),
                        kind: Some(kind.into()),
                        visibility: None,
                    },
                );
            }
        }
        let backend: Arc<dyn Backend> = mock.clone();
        let fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };
        (fixture, mock, captures)
    }

    fn mention(id: &str, sender: &str, mode: Option<&str>) -> crate::proto::teamclu::Message {
        let mut metadata = serde_json::json!({ "mention_actor_ids": ["agent-actor"] });
        if let Some(mode) = mode {
            metadata["permission_mode"] = mode.into();
        }
        crate::proto::teamclu::Message {
            message_id: id.into(),
            session_id: "seated".into(),
            sender_actor_id: sender.into(),
            content: format!("run {id}"),
            metadata_json: metadata.to_string(),
            created_at: 1,
            ..Default::default()
        }
    }

    async fn deliver(
        fixture: &mut crate::daemon::server::tests::TestServer,
        message: crate::proto::teamclu::Message,
    ) {
        fixture
            .server
            .route_session_message("seated", &message, &["agent-actor".to_string()])
            .await;
    }

    /// The reported bug: the mention starts the runtime here before any
    /// desktop start arrives, on a machine whose own default is Ask. The
    /// sender's full access has to be in force before the first prompt.
    #[tokio::test]
    async fn a_cold_start_mention_runs_its_first_prompt_with_the_senders_mode() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let worktree = tempfile::tempdir().unwrap();
        let (mut fixture, _mock, captures) = seated_session_fixture(worktree.path()).await;
        fixture
            .server
            .sessions
            .set_default_permission_mode("default");

        deliver(&mut fixture, mention("m1", "human-1", Some("full_access"))).await;

        assert_eq!(only_permission(&captures), PermissionPolicy::Ask);
        {
            let agents = fixture.server.agents.lock().await;
            assert_eq!(
                agents.policy_log(),
                vec![("seated".to_string(), PermissionPolicy::Full, 0)],
                "applied before the first prompt"
            );
            assert_eq!(agents.sent_count_to("seated"), 1);
        }
        assert_eq!(
            fixture.server.sessions.permission_mode("seated"),
            Some("full_access")
        );
    }

    /// The message is already stored when the runtime starts, so the start's
    /// own catch-up is usually what delivers it.
    #[tokio::test]
    async fn a_mention_delivered_by_catchup_carries_its_mode_too() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let worktree = tempfile::tempdir().unwrap();
        let (mut fixture, mock, _captures) = seated_session_fixture(worktree.path()).await;
        let message = mention("m1", "human-1", Some("full_access"));
        mock.state().messages_by_session.insert(
            "seated".into(),
            vec![crate::backend::StoredMessage {
                id: "m1".into(),
                session_id: "seated".into(),
                sender_actor_id: "human-1".into(),
                kind: "text".into(),
                content: message.content.clone(),
                metadata_json: message.metadata_json.clone(),
                created_at: 1,
                model: String::new(),
            }],
        );

        assert!(fixture
            .server
            .cold_start_runtime_on_seat("seated")
            .await
            .is_started());

        let agents = fixture.server.agents.lock().await;
        assert_eq!(
            agents.policy_log(),
            vec![("seated".to_string(), PermissionPolicy::Full, 0)]
        );
        assert_eq!(agents.sent_count_to("seated"), 1);
    }

    /// Two people in one session: the first choice stands.
    #[tokio::test]
    async fn a_later_message_does_not_change_a_sessions_mode() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let worktree = tempfile::tempdir().unwrap();
        let (mut fixture, _mock, _captures) = seated_session_fixture(worktree.path()).await;

        deliver(&mut fixture, mention("m1", "human-1", Some("default"))).await;
        deliver(&mut fixture, mention("m2", "human-2", Some("full_access"))).await;

        let agents = fixture.server.agents.lock().await;
        assert_eq!(
            agents.policy_log(),
            vec![("seated".to_string(), PermissionPolicy::Ask, 0)]
        );
        assert_eq!(agents.sent_count_to("seated"), 2);
        drop(agents);
        assert_eq!(
            fixture.server.sessions.permission_mode("seated"),
            Some("default")
        );
    }

    /// Full access is a team member's to give. Everyone else's message is
    /// still delivered; it just does not widen anything.
    #[tokio::test]
    async fn only_a_team_member_can_bring_full_access() {
        for (sender, mode) in [
            ("", Some("full_access")),
            ("customer-1", Some("full_access")),
            ("agent-2", Some("full_access")),
            ("not-in-directory", Some("full_access")),
            ("human-1", Some("root")),
            ("human-1", None),
        ] {
            let home = tempfile::tempdir().unwrap();
            let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
            let worktree = tempfile::tempdir().unwrap();
            let (mut fixture, _mock, _captures) = seated_session_fixture(worktree.path()).await;

            deliver(&mut fixture, mention("m1", sender, mode)).await;

            let agents = fixture.server.agents.lock().await;
            assert!(agents.policy_log().is_empty(), "{sender:?} {mode:?}");
            assert_eq!(agents.sent_count_to("seated"), 1, "{sender:?} {mode:?}");
            drop(agents);
            assert_eq!(fixture.server.sessions.permission_mode("seated"), None);
        }
    }

    /// Nobody is there to approve in a channel or an app's main session, so a
    /// member's Ask on one message must not leave it waiting.
    #[tokio::test]
    async fn unattended_sessions_ignore_a_message_mode() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        let worktree = tempfile::tempdir().unwrap();
        let (mut fixture, mock, captures) = seated_session_fixture(worktree.path()).await;
        mock.state()
            .session_bindings
            .insert("seated".into(), "wecom://bot/chat".into());
        deliver(&mut fixture, mention("m1", "human-1", Some("default"))).await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert!(fixture.server.agents.lock().await.policy_log().is_empty());

        let root = tempfile::tempdir().unwrap();
        let main = root
            .path()
            .join(crate::http::app_ops::main_session_worktree_dir_name())
            .join("ledger");
        std::fs::create_dir_all(&main).unwrap();
        let (mut fixture, _mock, captures) = seated_session_fixture(&main).await;
        deliver(&mut fixture, mention("m1", "human-1", Some("default"))).await;
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
        assert!(fixture.server.agents.lock().await.policy_log().is_empty());
    }

    /// Spec 2026-11-29 §9 Q7: an app's main session (a seat on a
    /// `.teamclu-main/` worktree) starts with full access, like a channel.
    #[tokio::test]
    async fn a_main_session_seat_starts_with_full_access() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let root = tempfile::tempdir().unwrap();
        let worktree = root
            .path()
            .join(crate::http::app_ops::main_session_worktree_dir_name())
            .join("ledger");
        std::fs::create_dir_all(&worktree).unwrap();
        let mock = Arc::new(MockBackend::with_identity("team-test", "agent-actor"));
        mock.state().workspaces_by_id.insert(
            "ws-main".into(),
            WorkspaceRow {
                id: "ws-main".into(),
                team_id: "team-test".into(),
                path: Some(worktree.to_string_lossy().into_owned()),
                archived: false,
                agent_id: None,
            },
        );
        mock.state().sessions.insert(
            "app-main".into(),
            crate::backend::BackendSessionAndParticipants {
                session: crate::backend::BackendSessionRow {
                    id: "app-main".into(),
                    team_id: "team-test".into(),
                    created_by_actor_id: Some("owner-actor".into()),
                    primary_agent_id: Some("agent-actor".into()),
                    mode: "collab".into(),
                    title: "账本 · 主会话".into(),
                    summary: String::new(),
                    idea_id: None,
                    parent_session_id: None,
                    thread_root_message_id: None,
                    created_at: chrono::Utc::now(),
                },
                participants: Vec::new(),
            },
        );
        mock.state().session_workspaces.insert(
            ("app-main".to_string(), "agent-actor".to_string()),
            "ws-main".to_string(),
        );
        let backend: Arc<dyn Backend> = mock.clone();
        let mut fixture = test_server_with_cloud_api(backend);
        let captures = {
            let mut manager = fixture.server.agents.lock().await;
            crate::runtime::test_support::install_capturing_backend(&mut manager)
        };
        assert!(fixture
            .server
            .cold_start_runtime_on_seat("app-main")
            .await
            .is_started());
        assert_eq!(only_permission(&captures), PermissionPolicy::Full);
    }
}
