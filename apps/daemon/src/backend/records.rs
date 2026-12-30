#[derive(Debug, serde::Serialize)]
pub struct WorkspaceUpsert<'a> {
    pub team_id: &'a str,
    pub agent_id: &'a str,
    pub name: &'a str,
    pub path: Option<&'a str>,
    pub archived: bool,
    /// Existing cloud workspace UUID — when set, FC upserts in place instead of
    /// inserting a duplicate orphan row on every daemon sync.
    pub cloud_id: Option<&'a str>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct WorkspaceRow {
    pub id: String,
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub path: Option<String>,
    /// `GET /v1/workspaces` returns archived rows too — the desktop hides them
    /// client-side, so anything else enumerating workspaces has to as well or
    /// it shows every workspace the team ever retired.
    #[serde(default)]
    pub archived: bool,
    /// Which agent (device daemon) registered this row. The same path is
    /// registered once per agent, so this is what distinguishes "my
    /// workspaces" from every other device's copy of the same directory.
    #[serde(default)]
    pub agent_id: Option<String>,
}

/// A single `messages` table row returned from the backend.
#[derive(Debug, Clone)]
pub struct StoredMessage {
    pub id: String,
    pub session_id: String,
    pub sender_actor_id: String,
    #[allow(dead_code)]
    pub kind: String,
    pub content: String,
    /// Raw JSON string of the `metadata` column.
    pub metadata_json: String,
    /// Unix epoch seconds derived from the `created_at` timestamp.
    pub created_at: i64,
    /// Model the sender stamped on this message. Empty when the row has none.
    pub model: String,
}

/// One row of `GET /v1/sessions/gateway` — a session belonging to a single
/// gateway chat. `is_current` marks the one the chat is bound to right now;
/// the rest are earlier generations of the same conversation, kept listable so
/// `/sessions <n>` can switch back into them.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct GatewaySessionRow {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "acpSessionId", default)]
    pub acp_session_id: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(rename = "isCurrent", default)]
    pub is_current: bool,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct BackendSessionRow {
    pub id: String,
    pub team_id: String,
    #[serde(default)]
    pub created_by_actor_id: Option<String>,
    #[serde(default)]
    pub primary_agent_id: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub mode: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub idea_id: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub thread_root_message_id: Option<String>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

impl BackendSessionRow {
    /// Lazy thread fork anchor when both parent and root message ids are set.
    pub fn thread_fork_from(&self) -> Option<(String, String)> {
        let parent = self
            .parent_session_id
            .as_deref()
            .filter(|s| !s.is_empty())?;
        let root = self
            .thread_root_message_id
            .as_deref()
            .filter(|s| !s.is_empty())?;
        Some((parent.to_string(), root.to_string()))
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct BackendParticipantRow {
    #[allow(dead_code)]
    pub session_id: String,
    pub actor_id: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub role: Option<String>,
    pub joined_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone)]
pub struct BackendSessionAndParticipants {
    pub session: BackendSessionRow,
    pub participants: Vec<BackendParticipantRow>,
}

/// One seated actor returned by `GET /v1/sessions/{sessionId}/roster`.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRosterEntry {
    pub actor_id: String,
    pub display_name: Option<String>,
    pub kind: Option<String>,
    pub is_self: bool,
}

/// Caller agent identity metadata from `GET /v1/sessions/{sessionId}/roster`.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRosterSelfAgent {
    pub visibility: Option<String>,
    pub owner_member_id: Option<String>,
    pub owner_display_name: Option<String>,
}

/// Secret-free control-plane snapshot for the app linked to a session.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppContext {
    pub snapshot_at: String,
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub app_type: String,
    pub visibility: String,
    #[serde(default)]
    pub canonical_url: Option<String>,
    #[serde(default)]
    pub provision_status: Option<String>,
    #[serde(default)]
    pub fc_status: Option<String>,
    pub deployment: SessionAppDeploymentContext,
    /// Runtime facts published by the control plane: deploy region, target
    /// platform, what each image ships and where its layers mount.
    ///
    /// Host facts are deliberately NOT here. They belong to whichever machine
    /// runs the build, which may not be this one — the same app is checked out
    /// on two macOS machines and a Windows machine in this deployment.
    #[serde(default)]
    pub runtime: Option<serde_json::Value>,
    pub auth: SessionAppAuthContext,
    pub database: SessionAppDatabaseContext,
    pub storage: SessionAppStorageContext,
    pub environment: SessionAppEnvironmentContext,
    #[serde(default)]
    pub cron_jobs: Vec<SessionAppCronContext>,
    pub custom_domain: SessionAppDomainContext,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppDeploymentContext {
    #[serde(default)]
    pub git_commit_sha: Option<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub start_spec: Option<serde_json::Value>,
    #[serde(default)]
    pub type_pending_redeploy: bool,
    #[serde(default)]
    pub env_pending_redeploy: bool,
    #[serde(default)]
    pub auth_mode_pending_redeploy: bool,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppAuthContext {
    pub mode: String,
    pub audience: String,
    pub scope: String,
    #[serde(default)]
    pub rules: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppDatabaseContext {
    pub configured: bool,
    pub live: bool,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppStorageContext {
    pub control_plane_available: bool,
    pub over_quota: bool,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppEnvironmentContext {
    #[serde(default)]
    pub keys: Vec<SessionAppEnvironmentKey>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppEnvironmentKey {
    pub key: String,
    pub is_secret: bool,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppCronContext {
    pub name: String,
    pub enabled: bool,
    pub schedule: String,
    pub timezone: String,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub header_names: Vec<String>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAppDomainContext {
    #[serde(default)]
    pub domain: Option<String>,
    pub verified: bool,
}

/// Session-scoped participant labels from `GET /v1/sessions/{sessionId}/roster`.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRoster {
    pub session_id: String,
    pub caller_actor_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub self_agent: Option<SessionRosterSelfAgent>,
    #[serde(default)]
    pub app_context: Option<SessionAppContext>,
    /// `auto` / `off`. Absent from a Cloud API older than the setting.
    #[serde(default)]
    pub knowledge_mode: Option<String>,
    pub items: Vec<SessionRosterEntry>,
}

/// A directory entry for one actor, as `POST /v1/actors/by-ids` returns it.
///
/// A roster needs the name and kind: `session_participants` stores actor ids
/// and nothing else, so naming a participant means asking the directory who
/// that id is. `visibility` is the agent's `personal` / `team` scope, and is
/// null for members and external actors.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct ActorDirectoryRow {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    /// `actors.actor_type`: `member`, `agent`, `external`.
    #[serde(default)]
    pub kind: Option<String>,
    /// `agents.visibility` for an agent actor: `personal` or `team`.
    #[serde(default)]
    pub visibility: Option<String>,
}

/// Token-bounded core team memory digest from `GET /v1/teams/{teamId}/memories/core`.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamCoreMemorySnapshot {
    pub team_id: String,
    pub etag: String,
    pub text: String,
    pub token_count: u32,
    pub pinned_token_usage: u32,
    pub token_budget: u32,
    pub total_active_count: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backend_session_row_defaults_for_optional_fields() {
        let json = r#"{
            "id": "sess-1",
            "team_id": "team-1",
            "created_at": "2024-01-01T00:00:00Z"
        }"#;
        let row: BackendSessionRow = serde_json::from_str(json).unwrap();
        assert_eq!(row.id, "sess-1");
        assert!(row.created_by_actor_id.is_none());
        assert!(row.primary_agent_id.is_none());
        assert_eq!(row.mode, "");
        assert_eq!(row.title, "");
        assert_eq!(row.summary, "");
        assert!(row.idea_id.is_none());
        assert!(row.parent_session_id.is_none());
        assert!(row.thread_root_message_id.is_none());
    }

    #[test]
    fn backend_session_row_thread_fork_from() {
        let row = BackendSessionRow {
            id: "thread-1".into(),
            team_id: "team-1".into(),
            created_by_actor_id: None,
            primary_agent_id: None,
            mode: String::new(),
            title: String::new(),
            summary: String::new(),
            idea_id: None,
            parent_session_id: Some("parent-1".into()),
            thread_root_message_id: Some("msg-anchor".into()),
            created_at: chrono::Utc::now(),
        };
        assert_eq!(
            row.thread_fork_from(),
            Some(("parent-1".into(), "msg-anchor".into()))
        );
        assert!(BackendSessionRow {
            id: "t".into(),
            team_id: "team-1".into(),
            created_by_actor_id: None,
            primary_agent_id: None,
            mode: String::new(),
            title: String::new(),
            summary: String::new(),
            idea_id: None,
            parent_session_id: Some("parent-1".into()),
            thread_root_message_id: None,
            created_at: chrono::Utc::now(),
        }
        .thread_fork_from()
        .is_none());
    }

    #[test]
    fn workspace_row_deserializes() {
        let json = r#"{"id":"ws-abc"}"#;
        let row: WorkspaceRow = serde_json::from_str(json).unwrap();
        assert_eq!(row.id, "ws-abc");
    }

    #[test]
    fn backend_participant_row_default_role() {
        let json = r#"{
            "session_id": "s1",
            "actor_id": "a1",
            "joined_at": "2024-01-01T00:00:00Z"
        }"#;
        let row: BackendParticipantRow = serde_json::from_str(json).unwrap();
        assert!(row.role.is_none());
    }
}
