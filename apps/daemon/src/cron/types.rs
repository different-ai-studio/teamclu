use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Schedule kind for a cron job
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleKind {
    /// One-time execution at a specific timestamp
    At,
    /// Recurring execution at a fixed interval
    Every,
    /// Recurring execution using a cron expression
    Cron,
}

/// Schedule configuration for a cron job
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronSchedule {
    /// Schedule type
    pub kind: ScheduleKind,
    /// ISO 8601 timestamp for one-time execution
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// Interval in milliseconds for recurring execution
    #[serde(skip_serializing_if = "Option::is_none")]
    pub every_ms: Option<u64>,
    /// 5-field cron expression (e.g., "*/30 * * * *")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expr: Option<String>,
    /// Optional IANA timezone for cron expression (e.g. `Asia/Shanghai`). When omitted, the
    /// expression uses the **system local** wall clock (Unix crontab semantics), not UTC.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tz: Option<String>,
}

/// Legacy marker written by older cron timeout handling when it aborted an AI response.
pub const LEGACY_TIMEOUT_CUT_SHORT_MARKER: &str = "AI response was cut short after";

/// Payload configuration - what to send to the agent
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronPayload {
    /// Prompt text to send to the agent
    pub message: String,
    /// Optional model override ("provider/model")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Backend the job runs on: "opencode" | "claude" | "codex". `None`/empty
    /// means "auto" — the daemon picks its `default_agent_type`. Pairs with
    /// `model`: the model ref is selected from this backend's catalog group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    /// Wall-clock cap for one agent turn, in seconds. When absent the scheduler
    /// uses [`DEFAULT_CRON_WALL_TIMEOUT_SECS`] (60 minutes).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    /// Permission mode for the run: `"full_access"` (default) or `"default"`.
    /// Cron runs unattended, so an approval prompt has nobody to answer it and
    /// the turn just burns its timeout — hence full access unless the job
    /// explicitly opts out. `None` (old job JSON) means full access too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
}

/// Wire value for [`CronPayload::permission_mode`] when the job does not pin
/// one. Kept as the single definition so the scheduler and the default-job
/// constructors cannot drift apart.
pub const DEFAULT_CRON_PERMISSION_MODE: &str = "full_access";

/// Default hard wall-clock budget for one unattended cron turn (60 minutes).
pub const DEFAULT_CRON_WALL_TIMEOUT_SECS: u64 = 3600;

/// Maximum wall-clock budget a job may request (also 60 minutes today).
pub const MAX_CRON_WALL_TIMEOUT_SECS: u64 = 3600;

/// Minimum wall-clock budget the scheduler will honor.
pub const MIN_CRON_WALL_TIMEOUT_SECS: u64 = 60;

/// How long a cron turn may go without ACP progress before timing out. The
/// daemon resets this on every event (tool start/end, streaming delta, etc.).
/// Thirty minutes sits above the 25-minute default shell timeout so a silent
/// bash can still return a tool result before the idle budget fires.
pub const DEFAULT_CRON_IDLE_TIMEOUT_SECS: u64 = 1800;

/// Extra seconds the scheduler waits beyond the job wall clock for the turn to
/// come back, so a slow persist/finalize does not look like a hang.
pub const CRON_CLIENT_TIMEOUT_SLACK_SECS: u64 = 60;

/// Resolve the wall-clock timeout for a cron job payload.
pub fn resolve_cron_wall_timeout_seconds(raw: Option<u64>) -> u64 {
    raw.unwrap_or(DEFAULT_CRON_WALL_TIMEOUT_SECS)
        .clamp(MIN_CRON_WALL_TIMEOUT_SECS, MAX_CRON_WALL_TIMEOUT_SECS)
}

/// Delivery mode for cron job results
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DeliveryMode {
    /// Deliver a summary to the specified channel
    Announce,
    /// Run silently without delivering results
    None,
}

/// Delivery channel type
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DeliveryChannel {
    Discord,
    Feishu,
    Email,
    Kook,
    Wechat,
    Wecom,
    Seatalk,
}

impl DeliveryChannel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Discord => "discord",
            Self::Feishu => "feishu",
            Self::Email => "email",
            Self::Kook => "kook",
            Self::Wechat => "wechat",
            Self::Wecom => "wecom",
            Self::Seatalk => "seatalk",
        }
    }
}

/// MCP used to accept `delivery.to: ""` as "this conversation". Cron announce
/// delivery has no such default — empty falls through to a missing ownerId and
/// the run's result never leaves the desktop.
pub const ANNOUNCE_DELIVERY_TO_REQUIRED: &str = "delivery.to is required for announce. \
An empty value is not this chat. For the current conversation, set delivery.to to this \
run's reply_token (from the prompt); it is stored as a stable chat id. \
WeCom also accepts single:<userid> or group:<chatid>, with bot:<bot_id>/ in front \
when several bots are running.";

/// Delivery configuration for cron job results
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronDelivery {
    /// Delivery mode
    pub mode: DeliveryMode,
    /// Channel to deliver through
    pub channel: DeliveryChannel,
    /// Channel-specific target (user ID, chat ID, email address)
    pub to: String,
    /// Whether to continue even if delivery fails
    #[serde(default)]
    pub best_effort: bool,
}

/// Run status for a cron job execution
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Success,
    Failed,
    Timeout,
    Running,
    Stale,
}

/// A cron job definition
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronJob {
    /// Unique job identifier (UUID)
    pub id: String,
    /// Human-readable job name
    pub name: String,
    /// Optional description
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Whether the job is active
    #[serde(default)]
    pub enabled: bool,
    /// Schedule configuration
    pub schedule: CronSchedule,
    /// What to send to the agent
    pub payload: CronPayload,
    /// Optional notification delivery
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<CronDelivery>,
    /// Auto-delete after successful one-time run
    #[serde(default)]
    pub delete_after_run: bool,
    /// Creation timestamp
    pub created_at: DateTime<Utc>,
    /// Last update timestamp
    pub updated_at: DateTime<Utc>,
    /// Last execution time
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<DateTime<Utc>>,
    /// Computed next execution time
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<DateTime<Utc>>,
    /// Workspace the job belongs to and runs in. `None` is a global job: it
    /// runs in the agent's default workspace, which the turn path resolves.
    ///
    /// The desktop used to keep one job file per workspace, so the path was
    /// the storage key and never part of the job. One team-scoped store needs
    /// it on the job itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    /// When true, every run reuses one cloud session and one ACP session for
    /// this job (`session_key = cron/<jobId>`). The id is stored in
    /// [`shared_session_id`].
    #[serde(default)]
    pub reuse_session: bool,
    /// Cloud `sessions.id` reused across runs while [`reuse_session`] is true.
    /// Written by the daemon when it creates or rotates the shared session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_session_id: Option<String>,
}

/// A record of a single cron job execution
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronRunRecord {
    /// Unique run identifier
    pub run_id: String,
    /// Job ID this run belongs to
    pub job_id: String,
    /// When the run started
    pub started_at: DateTime<Utc>,
    /// When the run finished
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
    /// Run status
    pub status: RunStatus,
    /// Last executor heartbeat while the run was active
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_at: Option<DateTime<Utc>>,
    /// Cloud session id used for this run
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Truncated AI response summary
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_summary: Option<String>,
    /// Whether notification was delivered
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_status: Option<String>,
    /// Error message if failed
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl CronRunRecord {
    pub fn has_legacy_timeout_cut_short_text(&self) -> bool {
        self.response_summary
            .as_deref()
            .is_some_and(|text| text.contains(LEGACY_TIMEOUT_CUT_SHORT_MARKER))
            || self
                .error
                .as_deref()
                .is_some_and(|text| text.contains(LEGACY_TIMEOUT_CUT_SHORT_MARKER))
    }
}

pub fn normalize_legacy_timeout_status(record: &mut CronRunRecord) {
    if record.has_legacy_timeout_cut_short_text() && record.status == RunStatus::Success {
        record.status = RunStatus::Timeout;
    }
}

/// Persistent storage structure for all cron jobs
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CronJobsData {
    pub jobs: Vec<CronJob>,
}

/// Request to create a new cron job (from frontend)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCronJobRequest {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub enabled: bool,
    pub schedule: CronSchedule,
    pub payload: CronPayload,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<CronDelivery>,
    #[serde(default)]
    pub delete_after_run: bool,
    #[serde(default)]
    pub reuse_session: bool,
}

/// Request to update an existing cron job (from frontend)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCronJobRequest {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedule: Option<CronSchedule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<CronPayload>,
    /// Absent leaves delivery unchanged, `null` clears it, an object sets it.
    /// The custom deserializer is what tells the first two apart: plain serde
    /// reads `null` as the outer `None`, so turning delivery off in the dialog
    /// (which sends `null`) used to be silently ignored.
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub delivery: Option<Option<CronDelivery>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delete_after_run: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reuse_session: Option<bool>,
}

/// Hints for `cron-prepare-session` / eager prepare before a turn.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronPrepareSessionOpts {
    #[serde(default)]
    pub reuse_session: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron_job_id: Option<String>,
}

/// Deserialize a field that is present, keeping `null` as `Some(None)`.
/// Pair with `#[serde(default)]` so an absent field stays `None`.
fn deserialize_present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod update_request_tests {
    use super::*;

    fn parse(json: &str) -> UpdateCronJobRequest {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn absent_delivery_leaves_it_unchanged() {
        assert!(parse(r#"{"id":"j1"}"#).delivery.is_none());
    }

    #[test]
    fn null_delivery_clears_it() {
        assert!(matches!(
            parse(r#"{"id":"j1","delivery":null}"#).delivery,
            Some(None)
        ));
    }
}
