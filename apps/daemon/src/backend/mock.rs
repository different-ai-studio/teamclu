//! In-memory `Backend` implementation for tests.
//!
//! Callers wired through `Arc<dyn Backend>` can be exercised against
//! `MockBackend` without going through HTTP. The backend's writes
//! accumulate on a shared `MockState`; queries return seeded responses
//! you stage on that same state before exercising the caller.
//!
//! Typical usage:
//!
//! ```ignore
//! let mock = MockBackend::with_identity("team-x", "actor-x");
//! let state = mock.state.clone();
//! let backend: Arc<dyn Backend> = Arc::new(mock);
//! // hand `backend` to the system under test
//! caller.do_work(backend).await?;
//! // inspect what the caller did
//! assert_eq!(state.lock().unwrap().heartbeats, 1);
//! ```

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;

use crate::backend::{
    ActorDirectoryRow, AgentDefaults, AppGitCredential, Backend, BackendError, BackendResult,
    BackendSessionAndParticipants, BootstrapMqttOverride, GatewaySessionRow, ManagedLlmConfig,
    StoredMessage, WorkspaceRow, WorkspaceUpsert,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedMessageInsert {
    pub id: String,
    pub team_id: String,
    pub session_id: String,
    pub sender_actor_id: String,
    pub kind: String,
    pub content: String,
    pub metadata_json: String,
    pub model: String,
    pub turn_id: String,
    pub reply_to_message_id: String,
    pub sequence: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedGatewayMessage {
    pub session_id: String,
    pub sender_actor_id: String,
    pub content: String,
    pub external_id: Option<String>,
    pub attachments: serde_json::Value,
    /// `text` or `agent_reply` — which side of the conversation this row is.
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedExternalActor {
    pub team_id: String,
    pub source: String,
    pub source_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedGatewayEnsure {
    pub team_id: String,
    pub binding: String,
    pub title: String,
    pub primary_agent_actor_id: String,
    pub owner_member_actor_ids: Vec<String>,
    pub participant_actor_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedAttachment {
    pub path: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedCronSession {
    pub team_id: String,
    pub primary_agent_actor_id: String,
    pub title: String,
    pub cron_job_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedWorkspaceUpsert {
    pub team_id: String,
    pub agent_id: String,
    pub name: String,
    pub path: Option<String>,
    pub archived: bool,
}

/// Shared, mutable state observed by `MockBackend` impls. Tests stage
/// responses on the read-side fields before calling, and inspect the
/// write-side fields after.
#[derive(Default, Debug)]
pub struct MockState {
    // ── Recorded writes ────────────────────────────────────────────────
    /// `(method, path, body)` per `cloud_request`.
    pub cloud_requests: Vec<(String, String, Option<serde_json::Value>)>,
    /// Scripted `cloud_request` answers, keyed by `"METHOD /path?query"`.
    /// Anything not scripted answers 200 `{}`.
    pub cloud_replies: HashMap<String, super::CloudReply>,
    pub heartbeats: usize,
    pub upserted_workspaces: Vec<RecordedWorkspaceUpsert>,
    pub session_participants_upserted: Vec<(String, String)>,
    pub messages_inserted: Vec<RecordedMessageInsert>,
    /// `(message_id, size, sha256, status)` per `complete_turn_trace_upload`.
    pub turn_trace_completions: Vec<(String, u64, String, super::TurnTraceStatus)>,
    /// `(session_id, agent_actor_id)` per `end_live_activities`.
    pub live_activity_ends: Vec<(String, String)>,
    /// Make `end_live_activities` answer 404 (an FC without the endpoint).
    pub live_activity_end_not_found: bool,
    pub gateway_messages_inserted: Vec<RecordedGatewayMessage>,
    pub external_actors_upserted: Vec<RecordedExternalActor>,
    pub runtime_cursors_updated: Vec<(String, String)>,
    /// `("{session}:{actor}", model)` pairs passed to `update_participant_model`.
    pub participant_models_updated: Vec<(String, String)>,
    pub attachments_uploaded: Vec<RecordedAttachment>,
    pub gateway_sessions_ensured: Vec<RecordedGatewayEnsure>,
    /// `(binding, session_id)` pairs passed to `rpc_attach_gateway_session`.
    pub gateway_sessions_attached: Vec<(String, String)>,
    pub cron_sessions: Vec<RecordedCronSession>,

    // ── Pre-seeded responses for reads ─────────────────────────────────
    pub sessions: HashMap<String, BackendSessionAndParticipants>,
    /// Sessions that should fail `cron_reuse_session_eligible` as archived.
    pub cron_reuse_archived_session_ids: std::collections::HashSet<String>,
    /// Optional `cron_job_id` stamp per session for reuse eligibility checks.
    pub cron_reuse_job_id_by_session: HashMap<String, String>,
    pub messages_by_session: HashMap<String, Vec<StoredMessage>>,
    pub gateway_session_index: HashMap<String, (String, Option<String>)>,
    /// cloud session_id → chat binding, as `get_session_binding` reads it.
    pub session_bindings: HashMap<String, String>,
    pub admin_member_actor_ids: HashMap<String, Vec<String>>,
    pub agent_permissions: HashMap<(String, String), Option<String>>,
    /// `(agent, sender)` → what `agent_use` answers; missing pairs are
    /// `NotGoverned`, so tests that never set it see no gate.
    pub agent_uses: HashMap<(String, String), super::AgentUse>,
    /// When set, `agent_use` fails with this message (a Cloud API blip).
    pub agent_use_error: Option<String>,
    /// Every `(agent, sender)` pair `agent_use` was asked about, in order.
    pub agent_use_lookups: Vec<(String, String)>,
    pub external_actor_results: HashMap<(String, String, String), String>,
    pub ensure_gateway_session_result: Option<(String, String, bool)>,
    /// One chat's session lineage, keyed by gateway_key (the chat's binding).
    /// `rpc_attach_gateway_session` accepts only ids present in the list for
    /// that key, mirroring the SQL function's `gateway_key` guard.
    pub gateway_sessions_by_key: HashMap<String, Vec<GatewaySessionRow>>,
    pub workspace_results: HashMap<(String, String, String), WorkspaceRow>,
    /// Rows recorded by `upsert_workspace`, keyed by the returned canonical id
    /// — lets `get_workspaces_by_ids` resolve ids seeded via `upsert_workspace`
    /// without a separate seeding step.
    pub workspaces_by_id: HashMap<String, WorkspaceRow>,
    /// actor_id → directory entry, as `get_actors_by_ids` resolves them.
    pub actors_by_id: HashMap<String, ActorDirectoryRow>,
    /// (session_id, actor_id) → catch-up cursor, as the participant row holds it.
    pub session_cursors: HashMap<(String, String), String>,
    /// (session_id, actor_id) → workspace, same source.
    pub session_workspaces: HashMap<(String, String), String>,
    /// (session_id, actor_id) → model, same source.
    pub session_models: HashMap<(String, String), String>,
    pub ensured_agent_types: Vec<(Vec<String>, String)>,
    pub default_workspace_ids: Vec<String>,
    pub set_default_workspace_error: Option<String>,
    /// When set, `get_agent_defaults` fails with this message (a Cloud API blip).
    pub agent_defaults_error: Option<String>,
    /// Per-team registry rows returned by `team_skills`.
    pub team_skills: HashMap<String, Vec<super::TeamSkillRow>>,
    /// `(team_id, slug, version)` writes made by `record_team_skill_install`.
    pub team_skill_installs: Vec<(String, String, i64)>,
    /// `(team_id, content_hash, size)` blobs reserved by `prepare_team_skill_blob`.
    pub skill_blob_prepares: Vec<(String, String, u64)>,
    /// `(team_id, content_hash, size)` blobs completed by `complete_team_skill_blob`.
    pub skill_blob_completes: Vec<(String, String, u64)>,
    /// Bodies sent to `create_team_skill`, in order.
    pub created_team_skills: Vec<(String, serde_json::Value)>,
    /// Ordered publish steps: `prepare`, `complete`, `create`, `install`.
    pub skill_publish_events: Vec<String>,
    /// When set, prepare returns 403 with this message and records nothing.
    pub skill_publish_forbidden: Option<String>,
    /// When true, prepare tells the caller to PUT the zip.
    pub skill_blob_requires_upload: bool,
    /// Presigned PUT url returned by prepare. Empty means no URL.
    pub skill_blob_put_url: Option<String>,
    /// When set, `create_team_skill` fails with this `(code, message)`.
    pub team_skill_create_error: Option<(String, String)>,
    /// Request bodies sent to `adopt_marketplace_skill`.
    pub marketplace_adopts: Vec<serde_json::Value>,
    /// `(team_id, slug)` removals made by `remove_team_skill_install`.
    pub team_skill_uninstalls: Vec<(String, String)>,
    /// `(grant, scope, requester_actor_id, request_id)` tuples that reached
    /// `verify_agent_management_grant`, so a test can assert the daemon
    /// authorized before it mutated anything.
    pub agent_management_verifications: Vec<(String, String, String, String)>,
    /// When set, `verify_agent_management_grant` rejects with this message.
    pub agent_management_grant_error: Option<String>,
    /// Per-agent `get_agent_defaults` overrides. Missing entries fall back to
    /// `AgentDefaults::default()` (all `None`).
    pub agent_defaults: HashMap<String, AgentDefaults>,
    pub get_workspaces_by_team_error: Option<String>,
    /// Per-team `managed_llm_config` overrides. Missing entries fall back to
    /// `ManagedLlmConfig::default()` (i.e. managed LLM disabled).
    pub managed_llm_configs: HashMap<String, ManagedLlmConfig>,
    /// Response for `fetch_bootstrap_mqtt`. `None` models the real failure mode
    /// behind issue #634: a cloud API that answers 200 with no `mqtt` block.
    pub bootstrap_mqtt: Option<BootstrapMqttOverride>,
    /// What `cloud_base_url` answers. `None` (the default) is the mock's
    /// "no HTTP surface"; a test standing up a fake Cloud API sets its address.
    pub cloud_base_url: Option<String>,
    /// When true, `update_session_title` reports the cloud row as title-locked
    /// (`Ok(false)`) instead of applying the generated title.
    pub refuse_generated_title: bool,
    /// `(session_id, title)` pairs passed to `update_session_title`.
    pub generated_title_writes: Vec<(String, String)>,
}

#[derive(Clone, Debug)]
pub struct MockBackend {
    team_id: String,
    actor_id: String,
    auth_token: String,
    pub state: Arc<Mutex<MockState>>,
}

impl Default for MockBackend {
    fn default() -> Self {
        Self::with_identity("team-mock", "actor-mock")
    }
}

impl MockBackend {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_identity(team_id: impl Into<String>, actor_id: impl Into<String>) -> Self {
        Self {
            team_id: team_id.into(),
            actor_id: actor_id.into(),
            auth_token: "mock-token".into(),
            state: Arc::new(Mutex::new(MockState::default())),
        }
    }

    pub fn state(&self) -> MutexGuard<'_, MockState> {
        self.state.lock().unwrap()
    }
}

#[async_trait]
impl Backend for MockBackend {
    fn team_id(&self) -> &str {
        &self.team_id
    }

    fn actor_id(&self) -> &str {
        &self.actor_id
    }

    async fn fetch_bootstrap_mqtt(&self) -> BackendResult<Option<BootstrapMqttOverride>> {
        Ok(self.state().bootstrap_mqtt.clone())
    }

    async fn cloud_request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> BackendResult<super::CloudReply> {
        let mut state = self.state.lock().unwrap();
        state
            .cloud_requests
            .push((method.to_string(), path.to_string(), body));
        Ok(state
            .cloud_replies
            .get(&format!("{method} {path}"))
            .cloned()
            .unwrap_or(super::CloudReply {
                status: 200,
                body: serde_json::json!({}),
            }))
    }

    async fn auth_token(&self) -> BackendResult<String> {
        Ok(self.auth_token.clone())
    }

    fn cloud_base_url(&self) -> Option<String> {
        self.state().cloud_base_url.clone()
    }

    /// Enough for `DeferredBackend` to prove it forwards rather than falling
    /// through to the trait default — which is how the agent's `git push` broke
    /// on a fully onboarded daemon.
    async fn app_git_credential(&self, app_id: &str) -> BackendResult<AppGitCredential> {
        Ok(AppGitCredential {
            git_http_url: None,
            remote_url: format!("ssh://git@gitea.test/apps/{app_id}.git"),
            auth_kind: Some("deploy_key".to_string()),
            private_key_pem: "mock-key".to_string(),
            deploy_key_id: Some(1),
            username: None,
            token: None,
        })
    }

    async fn revoke_app_git_credential(
        &self,
        _app_id: &str,
        _deploy_key_id: i64,
    ) -> BackendResult<()> {
        Ok(())
    }

    async fn managed_llm_config(&self, team_id: &str) -> BackendResult<ManagedLlmConfig> {
        // Managed LLM disabled by default; tests that need a populated config
        // can seed `state().managed_llm_configs`.
        Ok(self
            .state
            .lock()
            .unwrap()
            .managed_llm_configs
            .get(team_id)
            .cloned()
            .unwrap_or_default())
    }

    async fn team_skills(&self, team_id: &str) -> BackendResult<Vec<super::TeamSkillRow>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .team_skills
            .get(team_id)
            .cloned()
            .unwrap_or_default())
    }

    async fn adopt_marketplace_skill(
        &self,
        _team_id: &str,
        body: &serde_json::Value,
    ) -> BackendResult<serde_json::Value> {
        self.state
            .lock()
            .unwrap()
            .marketplace_adopts
            .push(body.clone());
        let slug = body["slug"]
            .as_str()
            .or_else(|| body["marketplaceSlug"].as_str())
            .unwrap_or_default();
        Ok(serde_json::json!({ "slug": slug, "latestVersion": 4 }))
    }

    async fn record_team_skill_install(
        &self,
        team_id: &str,
        slug: &str,
        version: i64,
    ) -> BackendResult<()> {
        let mut state = self.state.lock().unwrap();
        state.skill_publish_events.push("install".to_string());
        state
            .team_skill_installs
            .push((team_id.to_string(), slug.to_string(), version));
        if let Some(row) = state
            .team_skills
            .get_mut(team_id)
            .and_then(|rows| rows.iter_mut().find(|row| row.slug == slug))
        {
            row.installed = true;
            row.installed_version = Some(version);
        }
        Ok(())
    }

    async fn prepare_team_skill_blob(
        &self,
        team_id: &str,
        content_hash: &str,
        size: u64,
    ) -> BackendResult<super::TeamSkillBlobPrepare> {
        let mut state = self.state.lock().unwrap();
        if let Some(message) = state.skill_publish_forbidden.clone() {
            return Err(BackendError::Provider {
                provider: "cloud_api",
                code: Some("forbidden".into()),
                message,
            });
        }
        state.skill_publish_events.push("prepare".to_string());
        state
            .skill_blob_prepares
            .push((team_id.to_string(), content_hash.to_string(), size));
        Ok(super::TeamSkillBlobPrepare {
            content_hash: content_hash.to_string(),
            size,
            requires_upload: state.skill_blob_requires_upload,
            presigned_put: state.skill_blob_put_url.clone(),
        })
    }

    async fn complete_team_skill_blob(
        &self,
        team_id: &str,
        content_hash: &str,
        size: u64,
    ) -> BackendResult<()> {
        let mut state = self.state.lock().unwrap();
        state.skill_publish_events.push("complete".to_string());
        state
            .skill_blob_completes
            .push((team_id.to_string(), content_hash.to_string(), size));
        Ok(())
    }

    async fn create_team_skill(
        &self,
        team_id: &str,
        body: &serde_json::Value,
    ) -> BackendResult<super::TeamSkillRow> {
        let mut state = self.state.lock().unwrap();
        state.skill_publish_events.push("create".to_string());
        if let Some((code, message)) = state.team_skill_create_error.clone() {
            return Err(BackendError::Provider {
                provider: "cloud_api",
                code: Some(code),
                message,
            });
        }
        state
            .created_team_skills
            .push((team_id.to_string(), body.clone()));
        let slug = body["slug"].as_str().unwrap_or_default().to_string();
        let row = super::TeamSkillRow {
            slug: slug.clone(),
            summary: body["summary"].as_str().unwrap_or_default().to_string(),
            category: body["category"].as_str().unwrap_or_default().to_string(),
            when_to_use: body["whenToUse"].as_str().unwrap_or_default().to_string(),
            when_not_to_use: body["whenNotToUse"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            requires: body.get("requires").cloned(),
            owner_actor_id: Some(self.actor_id.clone()),
            latest_version: 1,
            installed: false,
            installed_version: None,
            created_by: Some(self.actor_id.clone()),
        };
        state
            .team_skills
            .entry(team_id.to_string())
            .or_default()
            .push(row.clone());
        Ok(row)
    }

    async fn remove_team_skill_install(&self, team_id: &str, slug: &str) -> BackendResult<()> {
        let mut state = self.state.lock().unwrap();
        state
            .team_skill_uninstalls
            .push((team_id.to_string(), slug.to_string()));
        if let Some(row) = state
            .team_skills
            .get_mut(team_id)
            .and_then(|rows| rows.iter_mut().find(|row| row.slug == slug))
        {
            row.installed = false;
            row.installed_version = None;
        }
        Ok(())
    }

    async fn verify_agent_management_grant(
        &self,
        grant: &str,
        scope: &str,
        requester_actor_id: &str,
        request_id: &str,
    ) -> BackendResult<()> {
        let mut state = self.state.lock().unwrap();
        state.agent_management_verifications.push((
            grant.to_string(),
            scope.to_string(),
            requester_actor_id.to_string(),
            request_id.to_string(),
        ));
        match state.agent_management_grant_error.clone() {
            Some(message) => Err(BackendError::Provider {
                provider: "mock",
                code: Some("invalid_agent_management_grant".into()),
                message,
            }),
            None => Ok(()),
        }
    }

    async fn get_effective_default_agent(&self, _team_id: &str) -> BackendResult<Option<String>> {
        Ok(None)
    }

    async fn fetch_session_cursor(
        &self,
        session_id: &str,
        actor_id: &str,
    ) -> BackendResult<Option<String>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .session_cursors
            .get(&(session_id.to_string(), actor_id.to_string()))
            .cloned())
    }

    async fn fetch_session_workspace(
        &self,
        session_id: &str,
        actor_id: &str,
    ) -> BackendResult<Option<String>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .session_workspaces
            .get(&(session_id.to_string(), actor_id.to_string()))
            .cloned())
    }

    async fn fetch_session_model(
        &self,
        session_id: &str,
        actor_id: &str,
    ) -> BackendResult<Option<String>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .session_models
            .get(&(session_id.to_string(), actor_id.to_string()))
            .cloned())
    }

    async fn set_session_participant_workspace(
        &self,
        session_id: &str,
        actor_id: &str,
        workspace_id: &str,
    ) -> BackendResult<()> {
        self.state.lock().unwrap().session_workspaces.insert(
            (session_id.to_string(), actor_id.to_string()),
            workspace_id.to_string(),
        );
        Ok(())
    }

    async fn ensure_agent_types(
        &self,
        supported_types: &[String],
        default_agent_type: Option<&str>,
    ) -> BackendResult<()> {
        self.state.lock().unwrap().ensured_agent_types.push((
            supported_types.to_vec(),
            default_agent_type.unwrap_or_default().to_string(),
        ));
        Ok(())
    }

    async fn check_agent_permission(
        &self,
        agent_id: &str,
        actor_id: &str,
    ) -> BackendResult<Option<String>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .agent_permissions
            .get(&(agent_id.to_string(), actor_id.to_string()))
            .cloned()
            .unwrap_or(None))
    }

    async fn agent_use(&self, agent_id: &str, actor_id: &str) -> BackendResult<super::AgentUse> {
        let mut st = self.state.lock().unwrap();
        st.agent_use_lookups
            .push((agent_id.to_string(), actor_id.to_string()));
        if let Some(message) = &st.agent_use_error {
            return Err(BackendError::Provider {
                provider: "mock",
                code: None,
                message: message.clone(),
            });
        }
        Ok(st
            .agent_uses
            .get(&(agent_id.to_string(), actor_id.to_string()))
            .copied()
            .unwrap_or(super::AgentUse::NotGoverned))
    }

    async fn heartbeat(&self) -> BackendResult<()> {
        self.state.lock().unwrap().heartbeats += 1;
        Ok(())
    }

    async fn report_client_version(&self, _device_id: &str) -> BackendResult<()> {
        Ok(())
    }

    async fn set_agent_default_workspace(&self, workspace_id: &str) -> BackendResult<()> {
        let mut st = self.state.lock().unwrap();
        if let Some(message) = &st.set_default_workspace_error {
            return Err(BackendError::Provider {
                provider: "mock",
                code: None,
                message: message.clone(),
            });
        }
        st.default_workspace_ids.push(workspace_id.to_string());
        Ok(())
    }

    async fn upsert_workspace(&self, row: &WorkspaceUpsert<'_>) -> BackendResult<WorkspaceRow> {
        let mut st = self.state.lock().unwrap();
        st.upserted_workspaces.push(RecordedWorkspaceUpsert {
            team_id: row.team_id.to_string(),
            agent_id: row.agent_id.to_string(),
            name: row.name.to_string(),
            path: row.path.map(str::to_string),
            archived: row.archived,
        });
        let key = (
            row.team_id.to_string(),
            row.agent_id.to_string(),
            row.name.to_string(),
        );
        let result =
            st.workspace_results
                .get(&key)
                .cloned()
                .ok_or_else(|| BackendError::Provider {
                    provider: "mock",
                    code: None,
                    message: format!("MockBackend: no workspace_result seeded for {key:?}"),
                })?;
        st.workspaces_by_id
            .insert(result.id.clone(), result.clone());
        Ok(result)
    }

    async fn get_workspaces_by_ids(&self, ids: &[String]) -> BackendResult<Vec<WorkspaceRow>> {
        let st = self.state.lock().unwrap();
        Ok(ids
            .iter()
            .filter_map(|id| st.workspaces_by_id.get(id).cloned())
            .collect())
    }

    async fn get_workspaces_by_team(&self, team_id: &str) -> BackendResult<Vec<WorkspaceRow>> {
        let st = self.state.lock().unwrap();
        if let Some(message) = &st.get_workspaces_by_team_error {
            return Err(BackendError::Provider {
                provider: "mock",
                code: None,
                message: message.clone(),
            });
        }
        Ok(st
            .workspaces_by_id
            .values()
            .filter(|row| row.team_id == team_id)
            .cloned()
            .collect())
    }

    async fn get_agent_defaults(&self, agent_id: &str) -> BackendResult<AgentDefaults> {
        let st = self.state.lock().unwrap();
        if let Some(message) = &st.agent_defaults_error {
            return Err(BackendError::Provider {
                provider: "mock",
                code: None,
                message: message.clone(),
            });
        }
        Ok(st.agent_defaults.get(agent_id).cloned().unwrap_or_default())
    }

    async fn fetch_session_with_participants(
        &self,
        session_id: &str,
    ) -> BackendResult<BackendSessionAndParticipants> {
        self.state
            .lock()
            .unwrap()
            .sessions
            .get(session_id)
            .cloned()
            .ok_or_else(|| BackendError::Provider {
                provider: "mock",
                code: Some("404".into()),
                message: format!("MockBackend: session {session_id} not seeded"),
            })
    }

    async fn cron_reuse_session_eligible(
        &self,
        session_id: &str,
        team_id: &str,
        cron_job_id: &str,
    ) -> BackendResult<bool> {
        let st = self.state.lock().unwrap();
        let Some(row) = st.sessions.get(session_id) else {
            return Ok(false);
        };
        if row.session.team_id != team_id {
            return Ok(false);
        }
        if st.cron_reuse_archived_session_ids.contains(session_id) {
            return Ok(false);
        }
        match st.cron_reuse_job_id_by_session.get(session_id) {
            Some(expected) if expected == cron_job_id => Ok(true),
            _ => Ok(false),
        }
    }

    async fn list_actor_session_ids(
        &self,
        _team_id: &str,
        _cursor: Option<&str>,
        _limit: u32,
    ) -> BackendResult<(Vec<super::ActorSessionRef>, Option<String>)> {
        let ids = self
            .state
            .lock()
            .unwrap()
            .sessions
            .keys()
            .cloned()
            .map(|session_id| super::ActorSessionRef {
                session_id,
                last_message_at: None,
            })
            .collect();
        Ok((ids, None))
    }

    async fn get_actors_by_ids(&self, ids: &[String]) -> BackendResult<Vec<ActorDirectoryRow>> {
        let st = self.state.lock().unwrap();
        // Unseeded ids are simply absent, matching the real directory: it
        // returns the rows it knows and says nothing about the rest.
        Ok(ids
            .iter()
            .filter_map(|id| st.actors_by_id.get(id).cloned())
            .collect())
    }

    async fn get_session_roster(&self, session_id: &str) -> BackendResult<super::SessionRoster> {
        let st = self.state.lock().unwrap();
        let snap = st
            .sessions
            .get(session_id)
            .cloned()
            .ok_or_else(|| BackendError::Provider {
                provider: "mock",
                code: Some("404".into()),
                message: format!("MockBackend: session {session_id} not seeded"),
            })?;
        let caller_actor_id = self.actor_id.clone();
        let items = snap
            .participants
            .iter()
            .map(|seat| {
                let dir = st.actors_by_id.get(&seat.actor_id);
                super::SessionRosterEntry {
                    actor_id: seat.actor_id.clone(),
                    display_name: dir.and_then(|row| row.display_name.clone()),
                    kind: dir.and_then(|row| row.kind.clone()),
                    is_self: seat.actor_id == caller_actor_id,
                }
            })
            .collect();
        Ok(super::SessionRoster {
            session_id: session_id.to_string(),
            caller_actor_id,
            title: Some(snap.session.title.clone()).filter(|t| !t.trim().is_empty()),
            self_agent: None,
            app_context: None,
            knowledge_mode: None,
            items,
        })
    }

    async fn messages_after_cursor(
        &self,
        session_id: &str,
        after_id: Option<&str>,
    ) -> BackendResult<Vec<StoredMessage>> {
        let st = self.state.lock().unwrap();
        let mut msgs = st
            .messages_by_session
            .get(session_id)
            .cloned()
            .unwrap_or_default();
        msgs.sort_by_key(|m| m.created_at);
        if let Some(after) = after_id {
            if let Some(pos) = msgs.iter().position(|m| m.id == after) {
                msgs.drain(0..=pos);
            }
        }
        Ok(msgs)
    }

    async fn update_session_cursor(
        &self,
        session_id: &str,
        actor_id: &str,
        last_processed_message_id: &str,
    ) -> BackendResult<()> {
        self.state.lock().unwrap().runtime_cursors_updated.push((
            format!("{session_id}:{actor_id}"),
            last_processed_message_id.to_string(),
        ));
        Ok(())
    }

    async fn update_participant_model(
        &self,
        session_id: &str,
        actor_id: &str,
        model: &str,
    ) -> BackendResult<()> {
        self.state
            .lock()
            .unwrap()
            .participant_models_updated
            .push((format!("{session_id}:{actor_id}"), model.to_string()));
        Ok(())
    }

    async fn rpc_upsert_external_actor(
        &self,
        team_id: &str,
        source: &str,
        source_id: &str,
        display_name: &str,
    ) -> BackendResult<String> {
        let mut st = self.state.lock().unwrap();
        st.external_actors_upserted.push(RecordedExternalActor {
            team_id: team_id.to_string(),
            source: source.to_string(),
            source_id: source_id.to_string(),
            display_name: display_name.to_string(),
        });
        let key = (
            team_id.to_string(),
            source.to_string(),
            source_id.to_string(),
        );
        Ok(st
            .external_actor_results
            .get(&key)
            .cloned()
            .unwrap_or_else(|| format!("external-{source}-{source_id}")))
    }

    async fn get_gateway_session_by_acp_id(
        &self,
        acp_session_id: &str,
    ) -> BackendResult<Option<(String, Option<String>)>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .gateway_session_index
            .get(acp_session_id)
            .cloned())
    }

    async fn get_session_binding(&self, session_id: &str) -> BackendResult<Option<String>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .session_bindings
            .get(session_id)
            .cloned())
    }

    async fn rpc_list_gateway_sessions(
        &self,
        _team_id: &str,
        gateway_key: &str,
        limit: u32,
    ) -> BackendResult<Vec<GatewaySessionRow>> {
        let st = self.state.lock().unwrap();
        Ok(st
            .gateway_sessions_by_key
            .get(gateway_key)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .take(limit as usize)
            .collect())
    }

    async fn rpc_attach_gateway_session(
        &self,
        binding: &str,
        session_id: &str,
    ) -> BackendResult<Option<String>> {
        let mut st = self.state.lock().unwrap();
        st.gateway_sessions_attached
            .push((binding.to_string(), session_id.to_string()));
        let rows = st.gateway_sessions_by_key.get(binding);
        Ok(rows.and_then(|rows| {
            rows.iter()
                .find(|r| r.session_id == session_id)
                .map(|r| r.acp_session_id.clone().unwrap_or_default())
        }))
    }

    async fn rpc_ensure_gateway_session(
        &self,
        team_id: &str,
        binding: &str,
        title: &str,
        primary_agent_actor_id: &str,
        owner_member_actor_ids: &[String],
        participant_actor_ids: &[String],
    ) -> BackendResult<(String, String, bool)> {
        let mut st = self.state.lock().unwrap();
        st.gateway_sessions_ensured.push(RecordedGatewayEnsure {
            team_id: team_id.to_string(),
            binding: binding.to_string(),
            title: title.to_string(),
            primary_agent_actor_id: primary_agent_actor_id.to_string(),
            owner_member_actor_ids: owner_member_actor_ids.to_vec(),
            participant_actor_ids: participant_actor_ids.to_vec(),
        });
        st.ensure_gateway_session_result
            .clone()
            .ok_or_else(|| BackendError::Provider {
                provider: "mock",
                code: None,
                message: "MockBackend: ensure_gateway_session_result not seeded".into(),
            })
    }

    async fn insert_gateway_message(
        &self,
        session_id: &str,
        sender_actor_id: &str,
        content: &str,
        external_message_id: Option<&str>,
    ) -> BackendResult<String> {
        self.insert_gateway_message_with_attachments(
            session_id,
            sender_actor_id,
            content,
            external_message_id,
            serde_json::Value::Array(vec![]),
        )
        .await
    }

    async fn insert_gateway_message_with_attachments(
        &self,
        session_id: &str,
        sender_actor_id: &str,
        content: &str,
        external_message_id: Option<&str>,
        attachments: serde_json::Value,
    ) -> BackendResult<String> {
        let mut st = self.state.lock().unwrap();
        let id = format!("mock-msg-{}", st.gateway_messages_inserted.len() + 1);
        st.gateway_messages_inserted.push(RecordedGatewayMessage {
            session_id: session_id.to_string(),
            sender_actor_id: sender_actor_id.to_string(),
            content: content.to_string(),
            external_id: external_message_id.map(str::to_string),
            attachments,
            kind: "text".to_string(),
        });
        Ok(id)
    }

    async fn insert_gateway_agent_reply_with_attachments(
        &self,
        session_id: &str,
        sender_actor_id: &str,
        content: &str,
        external_message_id: Option<&str>,
        attachments: serde_json::Value,
    ) -> BackendResult<String> {
        let mut st = self.state.lock().unwrap();
        let id = format!("mock-msg-{}", st.gateway_messages_inserted.len() + 1);
        st.gateway_messages_inserted.push(RecordedGatewayMessage {
            session_id: session_id.to_string(),
            sender_actor_id: sender_actor_id.to_string(),
            content: content.to_string(),
            external_id: external_message_id.map(str::to_string),
            attachments,
            kind: "agent_reply".to_string(),
        });
        Ok(id)
    }

    async fn upload_attachment_bytes(
        &self,
        path: &str,
        bytes: Vec<u8>,
        mime: &str,
    ) -> BackendResult<String> {
        self.state
            .lock()
            .unwrap()
            .attachments_uploaded
            .push(RecordedAttachment {
                path: path.to_string(),
                mime: mime.to_string(),
                bytes,
            });
        Ok(path.to_string())
    }

    async fn list_agent_admin_member_actor_ids(
        &self,
        agent_actor_id: &str,
    ) -> BackendResult<Vec<String>> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .admin_member_actor_ids
            .get(agent_actor_id)
            .cloned()
            .unwrap_or_default())
    }

    async fn update_session_title(&self, session_id: &str, title: &str) -> BackendResult<bool> {
        let mut state = self.state.lock().unwrap();
        state
            .generated_title_writes
            .push((session_id.to_string(), title.to_string()));
        Ok(!state.refuse_generated_title)
    }

    async fn upsert_session_participant(
        &self,
        session_id: &str,
        actor_id: &str,
    ) -> BackendResult<()> {
        self.state
            .lock()
            .unwrap()
            .session_participants_upserted
            .push((session_id.to_string(), actor_id.to_string()));
        Ok(())
    }

    async fn create_cron_session(
        &self,
        team_id: &str,
        primary_agent_actor_id: &str,
        title: &str,
        cron_job_id: Option<&str>,
    ) -> BackendResult<String> {
        let mut st = self.state.lock().unwrap();
        let sid = format!("mock-cron-sess-{}", st.cron_sessions.len() + 1);
        st.cron_sessions.push(RecordedCronSession {
            team_id: team_id.to_string(),
            primary_agent_actor_id: primary_agent_actor_id.to_string(),
            title: title.to_string(),
            cron_job_id: cron_job_id.map(|s| s.to_string()),
        });
        st.session_participants_upserted
            .push((sid.clone(), primary_agent_actor_id.to_string()));
        let admins = st
            .admin_member_actor_ids
            .get(primary_agent_actor_id)
            .cloned()
            .unwrap_or_default();
        for actor in admins {
            st.session_participants_upserted.push((sid.clone(), actor));
        }
        let now = chrono::Utc::now();
        st.sessions.insert(
            sid.clone(),
            super::BackendSessionAndParticipants {
                session: super::records::BackendSessionRow {
                    id: sid.clone(),
                    team_id: team_id.to_string(),
                    created_by_actor_id: None,
                    primary_agent_id: Some(primary_agent_actor_id.to_string()),
                    mode: "solo".into(),
                    title: title.to_string(),
                    summary: String::new(),
                    idea_id: None,
                    parent_session_id: None,
                    thread_root_message_id: None,
                    created_at: now,
                },
                participants: vec![],
            },
        );
        if let Some(job_id) = cron_job_id {
            st.cron_reuse_job_id_by_session
                .insert(sid.clone(), job_id.to_string());
        }
        Ok(sid)
    }

    async fn prepare_turn_trace_upload(
        &self,
        upload: &super::TurnTraceUpload<'_>,
    ) -> BackendResult<String> {
        Ok(format!(
            "https://example.test/put/{}/{}",
            upload.session_id, upload.turn_id
        ))
    }

    async fn put_turn_trace_blob(
        &self,
        _presigned_put: &str,
        _blob: bytes::Bytes,
    ) -> BackendResult<()> {
        Ok(())
    }

    async fn complete_turn_trace_upload(
        &self,
        upload: &super::TurnTraceUpload<'_>,
        status: super::TurnTraceStatus,
    ) -> BackendResult<()> {
        self.state.lock().unwrap().turn_trace_completions.push((
            upload.message_id.to_string(),
            upload.size,
            upload.sha256.to_string(),
            status,
        ));
        Ok(())
    }

    async fn end_live_activities(
        &self,
        session_id: &str,
        agent_actor_id: &str,
    ) -> BackendResult<()> {
        let mut st = self.state.lock().unwrap();
        st.live_activity_ends
            .push((session_id.to_string(), agent_actor_id.to_string()));
        if st.live_activity_end_not_found {
            return Err(BackendError::NotFound("route not found".into()));
        }
        Ok(())
    }

    async fn insert_message(
        &self,
        id: &str,
        team_id: &str,
        session_id: &str,
        sender_actor_id: &str,
        kind: &str,
        content: &str,
        metadata_json: &str,
        model: &str,
        turn_id: &str,
        reply_to_message_id: &str,
        sequence: u64,
    ) -> BackendResult<()> {
        self.state
            .lock()
            .unwrap()
            .messages_inserted
            .push(RecordedMessageInsert {
                id: id.to_string(),
                team_id: team_id.to_string(),
                session_id: session_id.to_string(),
                sender_actor_id: sender_actor_id.to_string(),
                kind: kind.to_string(),
                content: content.to_string(),
                metadata_json: metadata_json.to_string(),
                model: model.to_string(),
                turn_id: turn_id.to_string(),
                reply_to_message_id: reply_to_message_id.to_string(),
                sequence,
            });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backend_session_records_are_provider_neutral() {
        use crate::backend::{BackendParticipantRow, BackendSessionRow};

        let session = BackendSessionRow {
            id: "session-1".into(),
            team_id: "team-1".into(),
            created_by_actor_id: Some("member-1".into()),
            primary_agent_id: None,
            mode: "collab".into(),
            title: "Title".into(),
            summary: String::new(),
            idea_id: None,
            parent_session_id: None,
            thread_root_message_id: None,
            created_at: chrono::Utc::now(),
        };
        let participant = BackendParticipantRow {
            session_id: "session-1".into(),
            actor_id: "member-1".into(),
            role: Some("owner".into()),
            joined_at: chrono::Utc::now(),
        };

        assert_eq!(session.id, participant.session_id);
    }

    fn dyn_backend() -> (Arc<dyn Backend>, Arc<Mutex<MockState>>) {
        let mock = MockBackend::with_identity("team-x", "actor-x");
        let state = mock.state.clone();
        (Arc::new(mock) as Arc<dyn Backend>, state)
    }

    #[tokio::test]
    async fn identity_and_auth_token_exposed_through_dyn() {
        let (be, _) = dyn_backend();
        assert_eq!(be.team_id(), "team-x");
        assert_eq!(be.actor_id(), "actor-x");
        assert_eq!(be.auth_token().await.unwrap(), "mock-token");
        assert_eq!(be.cached_credential_expiry_epoch(), None);
    }

    #[tokio::test]
    async fn set_agent_default_workspace_records_workspace_id() {
        let (be, state) = dyn_backend();
        be.set_agent_default_workspace("ws-remote-42")
            .await
            .unwrap();
        assert_eq!(
            state.lock().unwrap().default_workspace_ids,
            vec!["ws-remote-42".to_string()]
        );
    }

    #[tokio::test]
    async fn set_agent_default_workspace_returns_configured_error() {
        let mock = MockBackend::with_identity("team-x", "actor-x");
        mock.state.lock().unwrap().set_default_workspace_error =
            Some("permission denied".to_string());
        let be: Arc<dyn Backend> = Arc::new(mock);
        let err = be
            .set_agent_default_workspace("ws-remote-42")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("permission denied"));
    }

    #[tokio::test]
    async fn get_workspaces_by_ids_returns_seeded_rows() {
        let (be, state) = dyn_backend();
        state.lock().unwrap().workspace_results.insert(
            (
                "team-x".to_string(),
                "actor-x".to_string(),
                "ws-a".to_string(),
            ),
            WorkspaceRow {
                id: "ws-remote-1".to_string(),
                team_id: "team-x".to_string(),
                path: Some("/tmp/ws-a".to_string()),
                archived: false,
                agent_id: None,
            },
        );
        be.upsert_workspace(&WorkspaceUpsert {
            team_id: "team-x",
            agent_id: "actor-x",
            name: "ws-a",
            path: Some("/tmp/ws-a"),
            archived: false,
            cloud_id: None,
        })
        .await
        .unwrap();

        let rows = be
            .get_workspaces_by_ids(&["ws-remote-1".to_string()])
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path.as_deref(), Some("/tmp/ws-a"));
        assert_eq!(rows[0].team_id, "team-x");
    }

    #[tokio::test]
    async fn get_workspaces_by_team_filters_to_the_requested_team() {
        let (be, state) = dyn_backend();
        {
            let mut st = state.lock().unwrap();
            st.workspaces_by_id.insert(
                "ws-1".to_string(),
                WorkspaceRow {
                    id: "ws-1".to_string(),
                    team_id: "team-a".to_string(),
                    path: Some("/tmp/a1".to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
            st.workspaces_by_id.insert(
                "ws-2".to_string(),
                WorkspaceRow {
                    id: "ws-2".to_string(),
                    team_id: "team-a".to_string(),
                    path: Some("/tmp/a2".to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
            st.workspaces_by_id.insert(
                "ws-3".to_string(),
                WorkspaceRow {
                    id: "ws-3".to_string(),
                    team_id: "team-b".to_string(),
                    path: Some("/tmp/b1".to_string()),
                    archived: false,
                    agent_id: None,
                },
            );
        }

        let mut rows = be.get_workspaces_by_team("team-a").await.unwrap();
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "ws-1");
        assert_eq!(rows[1].id, "ws-2");
        assert!(rows.iter().all(|r| r.team_id == "team-a"));

        let rows_b = be.get_workspaces_by_team("team-b").await.unwrap();
        assert_eq!(rows_b.len(), 1);
        assert_eq!(rows_b[0].id, "ws-3");

        let rows_none = be.get_workspaces_by_team("team-c").await.unwrap();
        assert!(rows_none.is_empty());
    }

    #[tokio::test]
    async fn heartbeat_increments_shared_state() {
        let (be, state) = dyn_backend();
        be.heartbeat().await.unwrap();
        be.heartbeat().await.unwrap();
        be.heartbeat().await.unwrap();
        assert_eq!(state.lock().unwrap().heartbeats, 3);
    }

    #[tokio::test]
    async fn insert_message_records_each_call_with_metadata() {
        let (be, state) = dyn_backend();
        be.insert_message(
            "msg-1", "team-x", "sess-1", "actor-y", "text", "hi", "{}", "model-z", "turn-1",
            "user-1", 42,
        )
        .await
        .unwrap();
        be.insert_message(
            "msg-2", "team-x", "sess-1", "actor-y", "text", "again", "{}", "", "", "", 43,
        )
        .await
        .unwrap();
        let snap = state.lock().unwrap();
        assert_eq!(snap.messages_inserted.len(), 2);
        assert_eq!(snap.messages_inserted[0].id, "msg-1");
        assert_eq!(snap.messages_inserted[0].content, "hi");
        assert_eq!(snap.messages_inserted[0].model, "model-z");
        assert_eq!(snap.messages_inserted[0].reply_to_message_id, "user-1");
        assert_eq!(snap.messages_inserted[0].sequence, 42);
        assert_eq!(snap.messages_inserted[1].id, "msg-2");
        assert_eq!(snap.messages_inserted[1].content, "again");
        assert!(snap.messages_inserted[1].model.is_empty());
        assert!(snap.messages_inserted[1].reply_to_message_id.is_empty());
    }

    #[tokio::test]
    async fn session_cursor_round_trips_through_the_participant_row() {
        let be = MockBackend::new();
        be.state()
            .session_cursors
            .insert(("session-1".into(), "actor-1".into()), "msg-7".into());

        assert_eq!(
            be.fetch_session_cursor("session-1", "actor-1")
                .await
                .unwrap(),
            Some("msg-7".to_string())
        );
        assert_eq!(
            be.fetch_session_cursor("session-1", "other").await.unwrap(),
            None
        );

        be.update_session_cursor("session-1", "actor-1", "msg-9")
            .await
            .unwrap();
        assert_eq!(
            be.state().runtime_cursors_updated.last().unwrap(),
            &("session-1:actor-1".to_string(), "msg-9".to_string())
        );
    }

    #[tokio::test]
    async fn create_cron_session_seeds_primary_agent_and_admin_participants() {
        let (be, state) = dyn_backend();
        state
            .lock()
            .unwrap()
            .admin_member_actor_ids
            .insert("agent-1".into(), vec!["admin-1".into(), "admin-2".into()]);

        let sid = be
            .create_cron_session("team-x", "agent-1", "Cron job", Some("job-x"))
            .await
            .unwrap();
        assert!(sid.starts_with("mock-cron-sess-"));

        let snap = state.lock().unwrap();
        assert_eq!(snap.cron_sessions.len(), 1);
        // Primary agent + 2 admins → 3 participant upserts.
        assert_eq!(snap.session_participants_upserted.len(), 3);
        assert_eq!(snap.session_participants_upserted[0].1, "agent-1");
        assert_eq!(snap.session_participants_upserted[1].1, "admin-1");
        assert_eq!(snap.session_participants_upserted[2].1, "admin-2");
    }

    #[tokio::test]
    async fn messages_after_cursor_drains_seed_and_earlier_from_seeded_state() {
        let (be, state) = dyn_backend();
        state.lock().unwrap().messages_by_session.insert(
            "sess-1".into(),
            vec![
                StoredMessage {
                    id: "m-1".into(),
                    session_id: "sess-1".into(),
                    sender_actor_id: "a-1".into(),
                    kind: "text".into(),
                    content: "first".into(),
                    metadata_json: "{}".into(),
                    created_at: 100,
                    model: String::new(),
                },
                StoredMessage {
                    id: "m-2".into(),
                    session_id: "sess-1".into(),
                    sender_actor_id: "a-1".into(),
                    kind: "text".into(),
                    content: "second".into(),
                    metadata_json: "{}".into(),
                    created_at: 200,
                    model: String::new(),
                },
            ],
        );

        let after = be
            .messages_after_cursor("sess-1", Some("m-1"))
            .await
            .unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, "m-2");
    }

    #[tokio::test]
    async fn upsert_session_participant_appends_recorded_pair() {
        let (be, state) = dyn_backend();
        be.upsert_session_participant("sess-1", "actor-1")
            .await
            .unwrap();
        be.upsert_session_participant("sess-1", "actor-2")
            .await
            .unwrap();
        let snap = state.lock().unwrap();
        assert_eq!(
            snap.session_participants_upserted,
            vec![
                ("sess-1".to_string(), "actor-1".to_string()),
                ("sess-1".to_string(), "actor-2".to_string()),
            ]
        );
    }
}
