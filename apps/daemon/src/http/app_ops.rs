//! `POST /v1/app-ops` — the app control plane, as `amuxd app …` drives it.
//!
//! The flows themselves are `teamclu-apps`. What this module adds is how
//! amuxd plugs into them:
//!
//! - **Cloud** — the daemon's own agent account ([`DaemonCloud`]). Apps it
//!   creates are created by that agent, which administers them. Anyone
//!   else's app it can at most read: per-app grants name members only, so a
//!   member's personal app stays invisible to it and a team app is read-only.
//! - **Daemon** — this process ([`InProcessDaemon`]): the `/v1/apps/*`
//!   handlers called directly, not over loopback.
//! - **Host** — no window and no approval dialog. Whoever can read the root
//!   token in `amuxd.http.token` can already drive this daemon outright, so a
//!   prompt here would guard nothing; deploy runs without one.
//!
//! The work runs here rather than in the CLI process because only this
//! process may refresh the agent's cloud session: the refresh token rotates on
//! use, and a second process refreshing it would sign the running daemon out.
//!
//! Every outcome a flow reaches — done, refused, failed — answers 200 with the
//! CLI contract's envelope (docs/specs/2026-11-24-amuxd-app-cli-design.md
//! §2.2): `{"v":1,"ok":true,"data":…}` or `{"v":1,"ok":false,"error":{code,
//! message,next,retryable,kind,exit}}`. HTTP errors are left to the layer
//! below the flows: a token without the scope.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::Value;
use teamclu_apps::{
    AppOps, AppSelector, Cloud, CloudError, CreateArgs, CronFields, DaemonError, FilesQuery,
    GateRule, GateSet, Host, LocalDaemon, LogsArgs, Method, Named, OpError, RowRef, RowsQuery,
    UpdateArgs,
};

use super::app_op_jobs::{OpStore, MAX_WAIT};
use super::apps;
use super::auth::{require_scope, Principal};
use super::errors::HttpError;
use super::state::HttpState;
use crate::backend::Backend;

/// Every request carries this bound unless the flow passes its own: the
/// shared client has no overall timeout, because `/v1/ai/*` streams.
const DEFAULT_CLOUD_TIMEOUT: Duration = Duration::from_secs(30);

// ─── Cloud: the daemon's agent account ──────────────────────────────────────

struct DaemonCloud {
    backend: Arc<dyn Backend>,
    base_url: String,
    http: reqwest::Client,
}

fn reqwest_method(method: Method) -> reqwest::Method {
    match method {
        Method::Get => reqwest::Method::GET,
        Method::Post => reqwest::Method::POST,
        Method::Put => reqwest::Method::PUT,
        Method::Patch => reqwest::Method::PATCH,
        Method::Delete => reqwest::Method::DELETE,
    }
}

#[async_trait]
impl Cloud for DaemonCloud {
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Option<Duration>,
    ) -> Result<Value, CloudError> {
        self.request(method, path, body, timeout, None).await
    }

    async fn post_keyed(&self, path: &str, body: &Value, key: &str) -> Result<Value, CloudError> {
        self.request(Method::Post, path, Some(body), None, Some(key))
            .await
    }

    async fn pause(&self, duration: Duration) {
        tokio::time::sleep(duration).await;
    }
}

impl DaemonCloud {
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Option<Duration>,
        key: Option<&str>,
    ) -> Result<Value, CloudError> {
        // One retry after a 401 with a fresh token, as every other daemon
        // cloud call does: the cached token can be revoked before it expires.
        for is_retry in [false, true] {
            let token = self
                .backend
                .auth_token()
                .await
                // Nothing was sent: not "the cloud did not answer" (which a
                // finalize reads as an unknown outcome), but no identity.
                .map_err(|e| CloudError {
                    status: 401,
                    code: "no_cloud_session".to_string(),
                    message: format!("this daemon has no cloud session: {e}"),
                })?;
            let mut request = self
                .http
                .request(reqwest_method(method), format!("{}{path}", self.base_url))
                .bearer_auth(token)
                .header("x-request-id", uuid::Uuid::new_v4().simple().to_string())
                .timeout(timeout.unwrap_or(DEFAULT_CLOUD_TIMEOUT));
            if let Some(key) = key {
                request = request.header("Idempotency-Key", key);
            }
            if let Some(body) = body {
                request = request.json(body);
            }
            let response = request
                .send()
                .await
                .map_err(|e| CloudError::network(e.to_string()))?;
            let status = response.status().as_u16();
            let bytes = response
                .bytes()
                .await
                .map_err(|e| CloudError::network(e.to_string()))?;
            if status == 401 && !is_retry {
                self.backend.invalidate_cached_credential();
                continue;
            }
            if !(200..300).contains(&status) {
                return Err(CloudError::from_response(status, &bytes));
            }
            if bytes.is_empty() {
                return Ok(Value::Null);
            }
            return serde_json::from_slice(&bytes).map_err(|e| CloudError {
                status,
                code: "unreadable_response".to_string(),
                message: e.to_string(),
            });
        }
        unreachable!("app-ops cloud retry loop exhausted")
    }
}

// ─── Daemon: this process ───────────────────────────────────────────────────

/// The `/v1/apps/*` handlers, called in-process with the caller's principal —
/// so each one still checks the scope it always checks.
struct InProcessDaemon {
    state: HttpState,
    principal: Principal,
}

fn daemon_error(e: HttpError) -> DaemonError {
    DaemonError::failed(e.detail)
}

fn to_value<T: serde::Serialize>(Json(out): Json<T>) -> Result<Value, DaemonError> {
    serde_json::to_value(out).map_err(|e| DaemonError::failed(e.to_string()))
}

fn from_value<T: serde::de::DeserializeOwned>(body: &Value) -> Result<T, DaemonError> {
    serde_json::from_value(body.clone())
        .map_err(|e| DaemonError::failed(format!("invalid request: {e}")))
}

/// A handler bounded the way the loopback caller bounds it. Over HTTP the
/// client's timeout is what stops a wedged clone; in-process nothing would.
async fn bounded<T>(
    timeout: Duration,
    work: impl std::future::Future<Output = Result<Json<T>, HttpError>>,
) -> Result<Json<T>, DaemonError> {
    match tokio::time::timeout(timeout, work).await {
        Ok(result) => result.map_err(daemon_error),
        Err(_) => Err(DaemonError::failed(format!(
            "timed out after {} s",
            timeout.as_secs()
        ))),
    }
}

#[async_trait]
impl LocalDaemon for InProcessDaemon {
    async fn local_apps(&self, team_id: &str) -> Result<Vec<(String, String)>, DaemonError> {
        let out = apps::list_local_apps(
            self.principal.clone(),
            State(self.state.clone()),
            axum::extract::Query(apps::LocalAppsQuery {
                team_id: team_id.to_string(),
            }),
        )
        .await
        .map_err(daemon_error)?;
        Ok(out
            .0
            .apps
            .into_iter()
            .map(|entry| (entry.app_id, entry.workdir))
            .collect())
    }

    async fn workdir(&self, app_id: &str, team_id: &str) -> Result<Value, DaemonError> {
        to_value(
            apps::app_workdir(
                self.principal.clone(),
                State(self.state.clone()),
                axum::extract::Path(app_id.to_string()),
                axum::extract::Query(apps::AppWorkdirQuery {
                    team_id: Some(team_id.to_string()),
                }),
            )
            .await
            .map_err(daemon_error)?,
        )
    }

    async fn manifest(&self, app_id: &str, team_id: &str) -> Result<Value, DaemonError> {
        to_value(
            apps::app_manifest(
                self.principal.clone(),
                State(self.state.clone()),
                axum::extract::Path(app_id.to_string()),
                axum::extract::Query(apps::AppWorkdirQuery {
                    team_id: Some(team_id.to_string()),
                }),
            )
            .await
            .map_err(daemon_error)?,
        )
    }

    async fn seed(&self, body: &Value, timeout: Duration) -> Result<Value, DaemonError> {
        let body = from_value(body)?;
        to_value(
            bounded(
                timeout,
                apps::seed_app(
                    self.principal.clone(),
                    State(self.state.clone()),
                    Json(body),
                ),
            )
            .await?,
        )
    }

    async fn build(&self, body: &Value, timeout: Duration) -> Result<Value, DaemonError> {
        let body = from_value(body)?;
        to_value(
            bounded(
                timeout,
                apps::build_app(
                    self.principal.clone(),
                    State(self.state.clone()),
                    Json(body),
                ),
            )
            .await?,
        )
    }

    async fn inspect_dir(&self, path: &str) -> Result<Value, DaemonError> {
        to_value(
            apps::inspect_dir(
                self.principal.clone(),
                State(self.state.clone()),
                Json(apps::InspectDirBody {
                    path: path.to_string(),
                }),
            )
            .await
            .map_err(daemon_error)?,
        )
    }

    async fn bind_workdir(
        &self,
        app_id: &str,
        team_id: &str,
        dir: &str,
    ) -> Result<Value, DaemonError> {
        to_value(
            apps::bind_app_workdir(
                self.principal.clone(),
                State(self.state.clone()),
                axum::extract::Path(app_id.to_string()),
                Json(apps::BindAppWorkdirBody {
                    team_id: team_id.to_string(),
                    workdir: dir.to_string(),
                }),
            )
            .await
            .map_err(daemon_error)?,
        )
    }

    async fn move_workdir(
        &self,
        app_id: &str,
        team_id: &str,
        dest: &str,
    ) -> Result<Value, DaemonError> {
        to_value(
            apps::move_app_workdir(
                self.principal.clone(),
                State(self.state.clone()),
                axum::extract::Path(app_id.to_string()),
                Json(apps::MoveAppWorkdirBody {
                    team_id: team_id.to_string(),
                    dest_path: dest.to_string(),
                }),
            )
            .await
            .map_err(daemon_error)?,
        )
    }

    async fn actor_id(&self) -> Option<String> {
        let id = self.state.backend.as_ref()?.actor_id().to_string();
        (!id.is_empty()).then_some(id)
    }
}

// ─── Host: a command line ───────────────────────────────────────────────────

struct CliHost;

impl Host for CliHost {}

// ─── The route ──────────────────────────────────────────────────────────────

/// One call. `action` picks the flow; the rest are its arguments, all
/// optional at this layer so the flow's own validation is the one answer.
#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppOpsBody {
    #[serde(default)]
    pub app_environment_id: Option<uuid::Uuid>,
    #[serde(skip)]
    host_worktree: Option<String>,
    #[serde(skip)]
    session_id: Option<uuid::Uuid>,
    #[serde(skip)]
    agent_host: bool,
    #[serde(skip)]
    confirmed_target: Option<Value>,
    #[serde(skip)]
    progress: Option<super::app_op_jobs::OpProgress>,
    /// Set by the daemon itself when it runs a long operation in the
    /// background; never read from a request.
    #[serde(skip)]
    pub background: bool,
    pub action: String,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub app_name: Option<String>,
    /// The CLI's current directory: with no id or name, the app is the one
    /// whose checkout this is.
    #[serde(default)]
    pub workspace_path: Option<String>,
    // create, update
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default, rename = "type")]
    pub app_type: Option<String>,
    #[serde(default)]
    pub git_remote_url: Option<String>,
    #[serde(default)]
    pub local_dir: Option<String>,
    /// create: leave the template's code off this machine.
    #[serde(default)]
    pub no_checkout: bool,
    // update
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub auth_audience: Option<String>,
    #[serde(default)]
    pub auth_scope: Option<String>,
    #[serde(default)]
    pub auth_rules: Option<Value>,
    // delete
    /// The caller's explicit go-ahead. Delete has no undo, and this surface
    /// has no dialog to ask in, so the request itself must say yes.
    #[serde(default)]
    pub confirm: bool,
    // deploy
    #[serde(default)]
    pub migration_intent: bool,
    #[serde(default)]
    pub expected_commit_sha: Option<String>,
    #[serde(default)]
    pub expected_binding_revision: Option<String>,
    #[serde(default)]
    pub use_app_code_domain: bool,
    // logs
    #[serde(default)]
    pub since_minutes: Option<u64>,
    #[serde(default)]
    pub limit: Option<u64>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub contains: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    /// The arguments of the resource groups (env, cron, domain, data), as
    /// the CLI parsed them.
    #[serde(default)]
    pub args: Value,
}

const READ_ACTIONS: [&str; 28] = [
    "environments",
    "api_read",
    "whoami",
    "agent_show",
    "action_ls",
    "action_show",
    "runtime",
    "sessions",
    "checkout_where",
    "op_status",
    "op_wait",
    "op_list",
    "files_ls",
    "files_url",
    "files_usage",
    "access_ls",
    "gate_show",
    "list",
    "status",
    "logs",
    "fc",
    "env_list",
    "cron_list",
    "cron_runs",
    "domain_show",
    "data_rds",
    "data_tables",
    "data_rows",
];
const WRITE_ACTIONS: [&str; 39] = [
    "api_write",
    "agent_enable",
    "agent_disable",
    "agent_server_actions",
    "action_ack",
    "checkout_bind",
    "checkout_move",
    "files_sign_upload",
    "files_uploaded",
    "files_rm",
    "files_rm_r",
    "files_purge",
    "files_quota",
    "access_grant",
    "access_revoke",
    "gate_set",
    "gate_rule_add",
    "gate_rule_rm",
    "create",
    "reseed",
    "download",
    "update",
    "deploy",
    "undeploy",
    "delete",
    "env_set",
    "env_delete",
    "cron_create",
    "cron_update",
    "cron_delete",
    "cron_run",
    "cron_enable",
    "cron_disable",
    "domain_set",
    "domain_verify",
    "domain_remove",
    "data_insert",
    "data_update",
    "data_delete",
];

fn is_write(action: &str) -> bool {
    WRITE_ACTIONS.contains(&action)
}

/// A string argument of a resource group, trimmed; `None` when absent or empty.
fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A string argument that must be there.
fn need_str(args: &Value, key: &str, what: &str) -> Result<String, OpError> {
    arg_str(args, key).ok_or_else(|| OpError::invalid("missing_argument", format!("needs {what}")))
}

/// `args[key]`: an id when it looks like one, otherwise a name that must
/// match exactly one.
fn named(args: &Value, key: &str, what: &str) -> Result<Named, OpError> {
    let value = need_str(args, key, what)?;
    let is_uuid = value.len() == 36 && value.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    Ok(if is_uuid {
        Named::Id(value)
    } else {
        Named::Name(value)
    })
}

fn named_job(args: &Value) -> Result<Named, OpError> {
    named(args, "job", "a job id or name")
}

/// `org: true` means the whole org instead of one actor.
fn for_org(args: &Value) -> bool {
    args.get("org").and_then(Value::as_bool).unwrap_or(false)
}

fn cron_fields(args: &Value) -> CronFields {
    CronFields {
        name: arg_str(args, "name"),
        schedule: arg_str(args, "schedule"),
        timezone: arg_str(args, "timezone"),
        method: arg_str(args, "method"),
        path: arg_str(args, "path"),
        headers: args.get("headers").filter(|h| !h.is_null()).cloned(),
        body: match args.get("body") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => Some(Some(s.clone())),
            // An object is what a caller reaches for when it means a JSON body.
            Some(other) => Some(Some(other.to_string())),
        },
        timeout_ms: args.get("timeoutMs").and_then(Value::as_u64),
        enabled: args.get("enabled").and_then(Value::as_bool),
    }
}

fn row_ref(args: &Value) -> Result<RowRef, OpError> {
    if let Some(opaque) = arg_str(args, "rowKey") {
        return Ok(RowRef::Opaque(opaque));
    }
    match args.get("key") {
        Some(key) if key.is_object() || key.is_array() => Ok(RowRef::Key(key.clone())),
        _ => Err(OpError::invalid(
            "missing_argument",
            "needs the row's primary-key columns (--key COL=VAL …)",
        )),
    }
}

/// A non-empty, trimmed string.
fn present(v: &Option<String>) -> Option<String> {
    v.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The contract's envelope (cli-design §2.2).
pub fn envelope(out: Result<Value, OpError>) -> Value {
    match out {
        Ok(data) => serde_json::json!({ "v": 1, "ok": true, "data": data }),
        Err(e) => serde_json::json!({ "v": 1, "ok": false, "error": e.to_json() }),
    }
}

/// What changes the app as visitors see it: deploying, taking it down, its
/// environment (the next deploy reads it), its domain, its wall, who may
/// work on it, deleting it. Refused from an app's main session (spec
/// 2026-11-29 §4.7), and on unix accepted only over the socket, where the
/// kernel says who is calling.
const DEPLOY_CLASS: [&str; 14] = [
    // Opens the app's agent to anyone who can reach the app's backend
    // (spec 2026-11-29 §11.4): the owner's call, never the main session's.
    "agent_server_actions",
    "deploy",
    "undeploy",
    "delete",
    "env_set",
    "env_delete",
    "domain_set",
    "domain_verify",
    "domain_remove",
    "gate_set",
    "gate_rule_add",
    "gate_rule_rm",
    "access_grant",
    "access_revoke",
];

/// The folder a main session's own worktree sits in
/// (`<checkout's parent>/<meta>-main/<app>`, spec §4.1): the brand's
/// workspace meta dir name plus `-main`, so `.teamclu-main` for the official
/// build and `.<brand>-main` for a white-label one. Resolved through
/// `teamclu_runtime_env` rather than spelled, like every brand-owned name
/// (docs/architecture/amuxd-home-layout-v2.md §6).
pub fn main_session_worktree_dir_name() -> String {
    let brand = teamclu_runtime_env::brand_short_name_from_env();
    format!(
        "{}-main",
        teamclu_runtime_env::workspace_meta_dir_name(&brand)
    )
}

/// Whether `worktree` is an app's main-session worktree.
pub fn is_main_session_worktree(worktree: &str) -> bool {
    let dir = main_session_worktree_dir_name();
    std::path::Path::new(worktree)
        .components()
        .any(|c| c.as_os_str() == dir.as_str())
}

fn main_session_refusal(action: &str) -> Json<Value> {
    Json(envelope(Err(OpError::forbidden(
        "main_session_cannot_deploy",
        format!(
            "{action} is not allowed from an app's main session: it can change data and code, but going live is the app owner's call"
        ),
    )
    .with_next("@ the app's owner in this session, with what changed and the command to run"))))
}

/// `POST /v1/app-ops` over loopback TCP, with a bearer.
///
/// On unix, while the socket is live, the deploy class is refused here: TCP
/// cannot say which process is calling, and the root token it trusts is
/// readable by every process of this user, an agent in a main session
/// included. The CLI sends those over the socket ([`app_ops_unix`]). Windows
/// has no peer-pid socket and keeps TCP.
pub async fn app_ops(
    principal: Principal,
    State(state): State<HttpState>,
    Json(mut body): Json<AppOpsBody>,
) -> Result<Json<Value>, HttpError> {
    normalize_action(&mut body);
    // Only while the socket is live: a daemon that could not bind it must
    // still be able to deploy over TCP, as it did before.
    #[cfg(unix)]
    if DEPLOY_CLASS.contains(&body.action.trim())
        && state
            .runtime_context
            .as_ref()
            .is_some_and(|s| s.has_socket())
    {
        return Ok(Json(envelope(Err(OpError::forbidden(
            "use_the_socket",
            "this daemon takes deploy-class app operations only over its socket",
        )
        .with_next("run it with `amuxd app`, which uses the socket")))));
    }
    app_ops_checked(principal, state, body).await
}

/// `POST /v1/app-ops` on the runtime-context socket: the same operations,
/// with the caller known by the kernel. A caller descended from the agent
/// host of an app's main-session worktree may not run the deploy class.
#[cfg(unix)]
pub async fn app_ops_unix(
    State(state): State<HttpState>,
    axum::Extension(peer): axum::Extension<super::runtime_context_unix::UnixPeer>,
    Json(mut body): Json<AppOpsBody>,
) -> Result<Json<Value>, HttpError> {
    normalize_action(&mut body);
    if !peer.is_same_user() {
        return Err(HttpError::forbidden("not this daemon's user"));
    }
    let action = body.action.trim().to_string();
    if let Some((service, caller)) = state
        .runtime_context
        .as_ref()
        .and_then(|service| Some((service, service.host_for_peer_pid(peer.pid?).ok()?)))
    {
        body.agent_host = true;
        body.host_worktree = service.worktree_of_generation(&caller.host_generation_id);
        body.session_id = service
            .unique_host_session(&caller)
            .and_then(|id| id.parse().ok());
    }
    if DEPLOY_CLASS.contains(&action.as_str()) {
        let worktree = &body.host_worktree;
        if worktree.as_deref().is_some_and(is_main_session_worktree) {
            tracing::info!(
                action = %action,
                worktree = ?worktree,
                "app-ops: deploy-class operation refused from a main session"
            );
            return Ok(main_session_refusal(&action));
        }
    }
    let principal = Principal {
        token_id: uuid::Uuid::nil(),
        scopes: vec!["workspace:read".into(), "workspace:write".into()],
    };
    app_ops_checked(principal, state, body).await
}

// Normalize before either transport applies deploy-class restrictions.
fn normalize_action(body: &mut AppOpsBody) {
    let action = body.action.trim();
    if let Some(inner) = action.strip_prefix("b2_") {
        body.action = inner.trim().to_owned();
    }
}

async fn app_ops_checked(
    principal: Principal,
    state: HttpState,
    body: AppOpsBody,
) -> Result<Json<Value>, HttpError> {
    let action = body.action.trim().to_string();
    if (body.app_id.is_some() && body.app_name.is_some())
        || (body.app_environment_id.is_some() && !teamclu_apps::environment_action(&action))
        || ["appEnvironmentId", "environmentId", "gatewayEnvironmentId"]
            .iter()
            .any(|key| body.args.get(key).is_some())
    {
        return Ok(Json(envelope(Err(OpError::invalid(
            "invalid_environment_selector",
            "Pass a single appEnvironmentId on an environment operation",
        )))));
    }
    if is_write(&action) {
        require_scope(&principal, "workspace:write")?;
    } else if READ_ACTIONS.contains(&action.as_str()) {
        require_scope(&principal, "workspace:read")?;
    } else {
        return Ok(Json(envelope(Err(OpError::invalid(
            "unknown_action",
            format!(
                "unknown action {action:?} (expected one of: {}, {})",
                READ_ACTIONS.join(", "),
                WRITE_ACTIONS.join(", ")
            ),
        )
        .with_next("amuxd app --help")))));
    }
    Ok(Json(envelope(run(principal, state, &action, &body).await)))
}

/// [`run`] with owned arguments, for a background operation.
fn run_owned(
    principal: Principal,
    state: HttpState,
    action: String,
    body: AppOpsBody,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, OpError>> + Send>> {
    Box::pin(async move { run(principal, state, &action, &body).await })
}

fn row_id_of(row: &Value) -> Option<String> {
    row.get("id").and_then(Value::as_str).map(str::to_string)
}

fn work_conflict() -> OpError {
    OpError::conflict(
        "app_work_binding_conflict",
        "Confirm the current app, checkout and environment in a new work session",
    )
}

fn check_workspace(root: &std::path::Path, host: &str, cwd: &str) -> Result<(), OpError> {
    if crate::sync::app_workdir::owns_session_paths(root, host, cwd) {
        Ok(())
    } else {
        Err(work_conflict())
    }
}

async fn selected_environment(
    ops: &AppOps<'_>,
    team: &str,
    app: uuid::Uuid,
    body: &AppOpsBody,
) -> Result<
    (
        Option<teamclu_apps::EnvironmentTarget>,
        Option<teamclu_apps::WorkBinding>,
    ),
    OpError,
> {
    let mut binding = None;
    if body.agent_host {
        let host = body.host_worktree.as_deref().ok_or_else(work_conflict)?;
        if is_main_session_worktree(host) {
            // Runtime sessions never acquire a development binding. This
            // host can only address its own app/environment slot.
            let slot = body
                .app_environment_id
                .map_or_else(|| app.to_string(), |id| format!("{app}-{id}"));
            if std::path::Path::new(host).file_name() != Some(std::ffi::OsStr::new(&slot)) {
                return Err(work_conflict());
            }
        } else {
            let dir = ops
                .daemon
                .workdir(&app.to_string(), team)
                .await
                .map_err(|_| work_conflict())?;
            check_workspace(
                std::path::Path::new(dir["workdir"].as_str().ok_or_else(work_conflict)?),
                host,
                body.workspace_path.as_deref().ok_or_else(work_conflict)?,
            )?;
            // Work bindings exist only on pilots. An app list is safe before
            // selection, whereas a multi-environment detail request is not.
            let summary = ops
                .list_team_apps(team)
                .await?
                .into_iter()
                .find(|row| row["id"] == app.to_string())
                .ok_or_else(|| OpError::not_found("not_found", "App unavailable"))?;
            match summary["environmentMode"].as_str() {
                Some("legacy") => {}
                Some("pilot" | "multi") => {
                    let session = body.session_id.ok_or_else(work_conflict)?;
                    binding = ops.work_binding(app, session).await?;
                    if summary["environmentMode"] == "multi"
                        && binding.is_none()
                        && body.app_environment_id.is_none()
                    {
                        return Err(OpError::conflict(
                            "app_environment_required",
                            "Pass --environment-id or use a bound work session",
                        ));
                    }
                }
                _ => {
                    return Err(OpError::upstream(
                        "app_environment_upgrade_required",
                        "Upgrade Cloud API for environment selection",
                    ))
                }
            }
        }
    }
    Ok((
        teamclu_apps::EnvironmentTarget::select(app, body.app_environment_id, binding.as_ref())?,
        binding,
    ))
}

fn check_environment_permission(action: &str, row: &Value) -> Result<(), OpError> {
    let admin = row["canManageDeployment"] == true;
    match action {
        "deploy" => {
            // Only older servers omit canDeploy. Explicit denials and malformed
            // values must not fall back to Admin on a protected environment.
            let allowed = row.get("canDeploy").map_or(admin, |flag| flag == true);
            if !allowed {
                return Err(OpError::forbidden(
                    "forbidden",
                    "Direct deployment is not allowed for this environment",
                ));
            }
        }
        "agent_enable" if !admin => {
            return Err(OpError::forbidden(
                "forbidden",
                "Environment Admin required for this operation",
            ));
        }
        _ => {}
    }
    Ok(())
}

fn check_detail(
    row: &Value,
    team: &str,
    id: uuid::Uuid,
    target: Option<&teamclu_apps::EnvironmentTarget>,
) -> Result<(), OpError> {
    if row["teamId"] != team || row["id"] != id.to_string() {
        return Err(OpError::not_found(
            "not_found",
            "App unavailable in this team",
        ));
    }
    match (row["environmentMode"].as_str(), target) {
        (Some("legacy" | "pilot"), None) if row["appEnvironmentId"].is_null() => Ok(()),
        (Some("multi"), None) => Err(OpError::conflict(
            "app_environment_required",
            "Pass --environment-id or use a bound work session",
        )),
        (Some("multi" | "pilot"), Some(t))
            if row["appEnvironmentId"] == t.app_environment_id.to_string() =>
        {
            Ok(())
        }
        _ => Err(OpError::upstream(
            "app_environment_upgrade_required",
            "Upgrade Cloud API to verify the selected environment",
        )),
    }
}

async fn inspect_checkout(
    ops: &AppOps<'_>,
    row: &Value,
    record: &Value,
    binding: Option<&teamclu_apps::WorkBinding>,
    publish: bool,
) -> Result<Value, OpError> {
    let (path, _) = ops
        .app_workdir_on_this_machine(row)
        .await
        .ok_or_else(work_conflict)?;
    let remotes: Vec<String> = ["gitRemoteUrl", "gitHttpUrl"]
        .iter()
        .filter_map(|k| teamclu_apps::row_str(row, k).map(String::from))
        .collect();
    let branch = teamclu_apps::row_str(record, "branch")
        .ok_or_else(work_conflict)?
        .to_string();
    let mut source = tokio::task::spawn_blocking(move || {
        let urls: Vec<_> = remotes.iter().map(String::as_str).collect();
        crate::sync::app_git::environment_checkout(
            std::path::Path::new(&path),
            &urls,
            &branch,
            publish,
        )
    })
    .await
    .map_err(|_| work_conflict())?
    .map_err(|e| OpError::conflict("checkout_mismatch", e.to_string()))?;
    source["bindingRevision"] = record["bindingRevision"].clone();
    if let Some(pin) = binding {
        source["repositoryId"] = Value::String(pin.repository_id.clone());
    }
    Ok(source)
}

fn check_confirmation(body: &AppOpsBody, pin: &Value) -> Result<(), OpError> {
    match (body.expected_commit_sha.as_deref(),body.expected_binding_revision.as_deref()){
        (Some(sha),Some(revision)) if pin["commitSha"]==sha && pin["bindingRevision"]==revision=>Ok(()),
        _=>Err(OpError::conflict("app_source_confirmation_required","Use show and confirm --expected-commit-sha and --expected-binding-revision for this environment")),
    }
}

fn verify_source(
    row: &Value,
    record: &Value,
    pin: &Value,
    binding: Option<&teamclu_apps::WorkBinding>,
    publish: bool,
) -> Result<(), OpError> {
    let sha = |key: &str| {
        pin[key]
            .as_str()
            .is_some_and(|s| s.len() == 40 && s.bytes().all(|c| c.is_ascii_hexdigit()))
    };
    if pin["appId"] != row["id"]
        || pin["appEnvironmentId"] != record["appEnvironmentId"]
        || pin["branch"] != record["branch"]
        || pin["bindingRevision"] != record["bindingRevision"]
        || teamclu_apps::row_str(pin, "repositoryId").is_none()
        || !sha("treeSha")
        || !sha("commitSha")
        || binding.is_some_and(|b| pin["repositoryId"] != b.repository_id)
    {
        return Err(work_conflict());
    }
    if publish
        && (row["workSource"]["commitSha"] != pin["commitSha"]
            || row["workSource"]["treeSha"] != pin["treeSha"])
    {
        return Err(OpError::conflict(
            "checkout_not_pushed",
            "The local commit and tree must match the bound remote branch",
        ));
    }
    Ok(())
}

async fn run(
    principal: Principal,
    state: HttpState,
    action: &str,
    body: &AppOpsBody,
) -> Result<Value, OpError> {
    let Some(backend) = state.backend.clone() else {
        return Err(
            OpError::upstream("daemon_not_onboarded", "this daemon has no cloud backend")
                .with_next("amuxd init"),
        );
    };
    let team_id = backend.team_id().to_string();
    let base_url = backend.cloud_base_url().unwrap_or_default();
    if team_id.is_empty() || base_url.is_empty() {
        return Err(OpError::upstream(
            "daemon_not_onboarded",
            "this daemon is not onboarded to a team yet — run `amuxd init` first",
        )
        .with_next("amuxd init"));
    }
    // Long operations' records live under the daemon's run directory, next
    // to its token file, one folder per team.
    let store = OpStore::new(
        state
            .config
            .token_file
            .clone()
            .unwrap_or_else(crate::config::DaemonConfig::http_token_path)
            .parent()
            .unwrap_or(std::path::Path::new(".")),
        &team_id,
    );
    match action {
        "op_status" | "op_wait" => {
            let op = need_str(&body.args, "op", "an operation id (op_…)")?;
            let rec = if action == "op_wait" {
                let secs = body.args.get("timeoutS").and_then(Value::as_u64);
                let timeout = secs
                    .map(Duration::from_secs)
                    .unwrap_or(MAX_WAIT)
                    .min(MAX_WAIT);
                store.wait(&op, timeout).await
            } else {
                store.get(&op)
            };
            return rec.map(|r| r.snapshot()).ok_or_else(|| {
                OpError::not_found(
                    "no_such_op",
                    format!(
                        "no operation {op:?} on this daemon in this team (records are kept 7 days)"
                    ),
                )
                .with_next("amuxd app op list")
            });
        }
        "op_list" => {
            let active = body
                .args
                .get("active")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ops: Vec<Value> = store
                .list(active, 20)
                .iter()
                .map(|r| r.snapshot())
                .collect();
            return Ok(serde_json::json!({ "action": "op_list", "ops": ops }));
        }
        _ => {}
    }
    if action == "whoami" {
        // CLI design §2.5, without the agent / person split (P2.5 decision):
        // every command acts as this daemon's agent account, and the platform
        // decides what that account may do.
        return Ok(serde_json::json!({
            "principal": "daemon_agent",
            "actorId": backend.actor_id(),
            "teamId": team_id,
            "cloud": base_url,
            "note": "Every `amuxd app` command acts as this daemon's agent account. What it may do is that account's grants on each app, including what its owner delegates to it (up to deploy; never delete or managing access).",
        }));
    }

    let cloud = DaemonCloud {
        backend,
        base_url,
        http: state.http_client.clone(),
    };
    if matches!(action, "api_read" | "api_write") {
        return teamclu_apps::internal_api(
            &cloud,
            &team_id,
            cloud.backend.actor_id(),
            &body.args,
            action == "api_write",
        )
        .await;
    }
    let background_principal = principal.clone();
    let daemon = InProcessDaemon {
        state: state.clone(),
        principal,
    };
    let ops = AppOps::new(&cloud, &daemon, &CliHost);
    let selector = AppSelector {
        app_id: present(&body.app_id),
        app_name: present(&body.app_name),
        workspace_path: present(&body.workspace_path),
    };
    let update = UpdateArgs {
        name: present(&body.name),
        app_type: present(&body.app_type),
        visibility: present(&body.visibility),
        auth_mode: present(&body.auth_mode),
        auth_audience: present(&body.auth_audience),
        auth_scope: present(&body.auth_scope),
        auth_rules: body.auth_rules.clone(),
    };
    // Argument mistakes are refused before anything is resolved, so they cost
    // no round trip and read as the mistakes they are.
    match action {
        "update" => {
            update.patch()?;
        }
        // The app a directory happens to be is the right default for
        // deploying, and the wrong one for deleting: an agent that lost track
        // of which checkout it is in must not destroy the one it stands in.
        "undeploy" if !selector.is_explicit() => {
            return Err(OpError::invalid(
                "explicit_app_required",
                "undeploy takes the app's site offline, so it needs an explicit --id or --app — it does not act on the app inferred from the current directory",
            ))
        }
        "delete" if !selector.is_explicit() => {
            return Err(OpError::invalid(
                "explicit_app_required",
                "delete cannot be undone, so it needs an explicit --id or --app — it does not act on the app inferred from the current directory",
            ))
        }
        "files_purge" if !selector.is_explicit() => {
            return Err(OpError::invalid(
                "explicit_app_required",
                "files purge deletes every file of the app and cannot be undone, so it needs an explicit --id or --app — it does not act on the app inferred from the current directory",
            ))
        }
        "files_purge" if body.args.get("confirm").and_then(Value::as_bool) != Some(true) => {
            return Err(OpError::invalid(
                "confirmation_required",
                "files purge deletes every file the app stored and cannot be undone. Pass --yes to purge.",
            ))
        }
        "delete" if !body.confirm => {
            return Err(OpError::invalid(
                "confirmation_required",
                "delete cannot be undone: the app's site goes offline and its repository is archived. Pass --yes to delete it.",
            ))
        }
        _ => {}
    }

    match action {
        "list" => ops.list(&team_id).await,
        "create" => {
            let args = CreateArgs {
                name: present(&body.name),
                visibility: present(&body.visibility),
                app_type: present(&body.app_type),
                git_remote_url: present(&body.git_remote_url),
                local_dir: present(&body.local_dir),
                no_checkout: body.no_checkout,
            };
            ops.create(&team_id, &args).await
        }
        _ => {
            let id = ops
                .resolve_app_id(&team_id, &selector)
                .await?
                .parse::<uuid::Uuid>()
                .map_err(|_| OpError::invalid("invalid_app_id", "Expected an app UUID"))?;
            if matches!(
                action,
                "checkout_bind" | "checkout_move" | "download" | "reseed"
            ) {
                let row = ops.shared_checkout(&team_id, &id.to_string()).await?;
                return match action {
                    "checkout_bind" => {
                        ops.checkout_bind(
                            &row,
                            &need_str(&body.args, "dir", "the folder to use (absolute)")?,
                        )
                        .await
                    }
                    "checkout_move" => {
                        ops.checkout_move(
                            &row,
                            &need_str(&body.args, "dir", "where to move the checkout (absolute)")?,
                            present(&body.workspace_path).as_deref(),
                        )
                        .await
                    }
                    "download" => ops.download(&row).await,
                    _ => ops.reseed(&row).await,
                };
            }
            if matches!(action, "environments" | "checkout_where" | "sessions") {
                // App ownership is checked against the daemon's own team.
                if !ops
                    .list_team_apps(&team_id)
                    .await?
                    .iter()
                    .any(|r| r["id"] == id.to_string())
                {
                    return Err(OpError::not_found(
                        "not_found",
                        "App unavailable in this team",
                    ));
                }
                // Multi-app summaries intentionally omit teamId. The listing
                // itself was requested for this specific authenticated team.
                let identity = serde_json::json!({"id":id,"teamId":team_id});
                return match action {
                    "checkout_where" => ops.checkout_where(&identity).await,
                    "sessions" => ops.sessions(&identity).await,
                    _ => ops.environments(id).await,
                };
            }
            let scoped = teamclu_apps::environment_action(action);
            let (target, binding) = if scoped {
                selected_environment(&ops, &team_id, id, body).await?
            } else {
                (None, None)
            };
            let scoped_cloud = teamclu_apps::EnvironmentCloud {
                inner: &cloud,
                target: target.as_ref(),
            };
            let base_ops = ops;
            let host: &dyn Host = match &body.progress {
                Some(progress) => progress,
                None => &CliHost,
            };
            let ops = AppOps::new(&scoped_cloud, &daemon, host);
            let mut row = ops
                .get(
                    &teamclu_apps::app_path(&id.to_string(), ""),
                    "Reading the app",
                )
                .await?;
            check_detail(&row, &team_id, id, target.as_ref())?;
            if (body.expected_commit_sha.is_some() || body.expected_binding_revision.is_some())
                && (target.is_none() || action != "deploy")
            {
                return Err(OpError::invalid(
                    "invalid_environment_selector",
                    "Source confirmation requires a targeted deployment",
                ));
            }
            let mut proof = Value::Null;
            if let Some(t) = &target {
                let record = t.record(&base_ops.environments(id).await?, binding.as_ref())?;
                if record["lifecycle"] != "active" || (record["frozen"] == true && is_write(action))
                {
                    return Err(work_conflict());
                }
                check_environment_permission(action, &row)?;
                if action == "agent_enable" {
                    let session = need_str(&body.args, "session", "the session to enable")?
                        .parse::<uuid::Uuid>()
                        .map_err(|_| work_conflict())?;
                    base_ops.check_runtime_candidate(&ops, id, session).await?;
                }
                if matches!(action, "deploy" | "status") {
                    match inspect_checkout(
                        &ops,
                        &row,
                        &record,
                        binding.as_ref(),
                        action == "deploy",
                    )
                    .await
                    {
                        Ok(source) => row["workSource"] = source,
                        Err(err) if action == "status" && binding.is_none() => {
                            row["checkoutError"] = Value::String(err.message)
                        }
                        Err(err) => return Err(err),
                    }
                    let head = ops
                        .get(
                            &teamclu_apps::app_path(&id.to_string(), "/git-head"),
                            "Checking the bound remote branch",
                        )
                        .await;
                    match head {
                        Ok(head) => {
                            verify_source(
                                &row,
                                &record,
                                &head["sourcePin"],
                                binding.as_ref(),
                                action == "deploy",
                            )?;
                            if action == "deploy" {
                                check_confirmation(body, &head["sourcePin"])?;
                            }
                            row["sourcePin"] = head["sourcePin"].clone();
                        }
                        // A read-only operator may inspect runtime status without Git access.
                        Err(err)
                            if action == "status"
                                && binding.is_none()
                                && matches!(
                                    err.kind,
                                    teamclu_apps::ErrorKind::Forbidden
                                        | teamclu_apps::ErrorKind::NotFound
                                ) => {}
                        Err(err) => return Err(err),
                    }
                }
                row["environment"] = record;
                proof = serde_json::json!({"target":t,"branch":row["environment"]["branch"],"revision":row["environment"]["bindingRevision"],"source":row["workSource"],"pin":row["sourcePin"]});
            }
            if body.background && body.confirmed_target.as_ref() != Some(&proof) {
                return Err(work_conflict());
            }
            match action {
                "status" => {
                    let active = row_id_of(&row)
                        .map(|id| {
                            store.active_on(&id, target.as_ref().map(|t| t.app_environment_id))
                        })
                        .unwrap_or_default();
                    Ok(serde_json::json!({
                        "action": "status",
                        "app": ops.status(&row).await,
                        "active_ops": active,
                        "environment": row["environment"],
                        "workSource":row["workSource"],
                        "sourcePin":row["sourcePin"],
                        "deploymentReceipt": row["deploymentReceipt"],
                        "checkoutError":row["checkoutError"],
                    }))
                }
                // Checked and resolved here, run in the background: the CLI
                // only waits, and dying does not stop the operation.
                "deploy" | "undeploy" if !body.background => {
                    let mut bg = body.clone();
                    bg.background = true;
                    bg.confirmed_target = Some(proof);
                    bg.app_environment_id = target.as_ref().map(|t| t.app_environment_id);
                    bg.app_id = row_id_of(&row);
                    bg.app_name = None;
                    let rec = store.start(
                        action,
                        &team_id,
                        bg.app_id.clone(),
                        row.get("name").and_then(Value::as_str).map(str::to_string),
                        bg.app_environment_id,
                        |progress| {
                            bg.progress = Some(progress);
                            run_owned(background_principal, state.clone(), action.to_string(), bg)
                        },
                    );
                    // A failure that comes at once (a lock held, nothing
                    // committed) is answered at once.
                    let rec = store
                        .wait(&rec.op, Duration::from_secs(1))
                        .await
                        .unwrap_or(rec);
                    Ok(rec.snapshot())
                }
                "runtime" => {
                    ops.runtime_info(&row, arg_str(&body.args, "language").as_deref())
                        .await
                }
                "update" => ops.update(&row, &update).await,
                "undeploy" => ops.undeploy(&row).await,
                "delete" => ops.delete(&row).await,
                "deploy" => {
                    let args = teamclu_apps::DeployArgs {
                        migration_intent: body.migration_intent,
                        use_app_code_domain: body.use_app_code_domain,
                    };
                    ops.deploy(&row, args).await
                }
                "logs" => {
                    let args = LogsArgs {
                        since_minutes: body.since_minutes,
                        limit: body.limit,
                        kind: present(&body.kind),
                        contains: present(&body.contains),
                        request_id: present(&body.request_id),
                    };
                    ops.logs(&row, &args).await
                }
                _ => resource(&ops, &row, action, &body.args).await,
            }
        }
    }
}

/// The resource groups: env, cron, domain, data (P2.5 S2a).
async fn resource(
    ops: &AppOps<'_>,
    row: &Value,
    action: &str,
    args: &Value,
) -> Result<Value, OpError> {
    match action {
        "fc" => ops.fc_observability(row, args).await,
        // An app's main session and its visitor actions (spec 2026-11-29).
        "agent_show" => ops.agent_show(row).await,
        "agent_enable" => {
            let session = need_str(
                args,
                "session",
                "the session to make the app's main session",
            )?;
            // The main session's own worktree: as given, or made beside this
            // machine's checkout of the app (spec 2026-11-29 §4.1).
            let scoped_target = if row["appEnvironmentId"].is_string() {
                let session_id = session.parse::<uuid::Uuid>().map_err(|_| {
                    OpError::invalid("invalid_session_id", "Expected a session UUID")
                })?;
                let team = teamclu_apps::row_str(row, "teamId").ok_or_else(work_conflict)?;
                let detail = ops
                    .get(
                        &format!(
                            "/v1/sessions/{session_id}?teamId={}",
                            urlencoding::encode(team)
                        ),
                        "Verifying the runtime session",
                    )
                    .await?;
                if detail["id"] != session_id.to_string()
                    || detail["appId"] != row["id"]
                    || detail["teamId"] != team
                    || !detail["archivedAt"].is_null()
                {
                    return Err(work_conflict());
                }
                Some(teamclu_apps::EnvironmentTarget {
                    app_id: teamclu_apps::row_id(row)?
                        .parse()
                        .map_err(|_| work_conflict())?,
                    app_environment_id: serde_json::from_value(row["appEnvironmentId"].clone())
                        .map_err(|_| work_conflict())?,
                })
            } else {
                None
            };
            // Serialize preparation and compensation on this daemon so a
            // rejected activation cannot clean up a concurrent activation.
            static ACTIVATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
            let _guard = ACTIVATION.lock().await;
            let mut prepared = None;
            let worktree = match arg_str(args, "worktree") {
                Some(_) if scoped_target.is_some() => return Err(work_conflict()),
                Some(dir) => dir,
                None => {
                    let (checkout, _) = ops.app_workdir_on_this_machine(row).await.ok_or_else(|| {
                        OpError::not_found(
                            "no_checkout",
                            "this machine has no checkout of the app to make the main session's worktree from",
                        )
                        .with_next("amuxd app checkout clone")
                    })?;
                    // By id, never by name: see `main_session_worktree::worktree_path`.
                    let app_id = row
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            OpError::upstream("worktree_failed", "the app row has no id")
                        })?
                        .to_string();
                    let checkout = std::path::PathBuf::from(checkout);
                    let (path, slot) = tokio::task::spawn_blocking(move || {
                        if let Some(t) = scoped_target {
                            crate::sync::main_session_worktree::prepare_environment(&checkout, &t)
                                .map(|p| (p.path.clone(), Some(p)))
                        } else {
                            crate::sync::main_session_worktree::ensure(&checkout, &app_id)
                                .map(|path| (path, None))
                        }
                    })
                    .await
                    .map_err(|_| work_conflict())?
                    .map_err(|e| OpError::conflict("worktree_failed", e))?;
                    prepared = slot;
                    path.to_string_lossy().into_owned()
                }
            };
            let result = ops.agent_enable(row, &session, Some(&worktree)).await;
            if let (Some(slot), Err(err)) = (prepared, &result) {
                use teamclu_apps::ErrorKind;
                if matches!(
                    err.kind,
                    ErrorKind::Invalid
                        | ErrorKind::Forbidden
                        | ErrorKind::NotFound
                        | ErrorKind::Conflict
                        | ErrorKind::Unauthenticated
                ) && !matches!(
                    tokio::task::spawn_blocking(move || slot.rollback()).await,
                    Ok(Ok(()))
                ) {
                    return Err(OpError::conflict("runtime_checkout_preserved","Activation refused. The local worktree changed or could not be safely removed."));
                }
            }
            result
        }
        "agent_disable" => ops.agent_disable(row).await,
        "agent_server_actions" => {
            let enabled = args
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| OpError::invalid("missing_enabled", "say on or off"))?;
            ops.agent_server_actions(row, enabled).await
        }
        "action_ls" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n.min(100) as u32);
            ops.action_ls(row, arg_str(args, "status").as_deref(), limit)
                .await
        }
        "action_show" => {
            ops.action_show(row, &need_str(args, "id", "the action's id")?)
                .await
        }
        "action_ack" => {
            let id = need_str(args, "id", "the action's id")?;
            let status = arg_str(args, "status").unwrap_or_else(|| "done".to_string());
            let reply = args.get("reply").and_then(Value::as_str);
            ops.action_ack(row, &id, &status, reply, args.get("result"))
                .await
        }
        "files_ls" => {
            let q = FilesQuery {
                prefix: arg_str(args, "prefix"),
                recursive: args
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                after: arg_str(args, "after"),
                limit: args.get("limit").and_then(Value::as_u64),
            };
            ops.files_list(row, &q).await
        }
        "files_url" => {
            ops.files_url(row, &need_str(args, "path", "a file path")?)
                .await
        }
        "files_sign_upload" => {
            let path = need_str(args, "path", "where to store the file")?;
            let content_type = need_str(args, "contentType", "the upload's content type")?;
            ops.files_sign_upload(row, &path, &content_type).await
        }
        "files_uploaded" => ops.files_uploaded(row),
        "files_rm" => {
            ops.files_delete(row, &need_str(args, "path", "a file path")?)
                .await
        }
        "files_rm_r" => {
            ops.files_delete_folder(row, &need_str(args, "prefix", "a folder")?)
                .await
        }
        "files_purge" => ops.files_purge(row).await,
        "files_usage" => {
            let refresh = args
                .get("refresh")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            ops.files_usage(row, refresh).await
        }
        "files_quota" => {
            let bytes = match args.get("bytes") {
                Some(Value::Null) | None => None,
                Some(v) => Some(v.as_u64().ok_or_else(|| {
                    OpError::invalid(
                        "invalid_quota",
                        "a quota is a positive number of bytes, or `default`",
                    )
                })?),
            };
            ops.files_set_quota(row, bytes).await
        }
        "access_ls" => ops.access_list(row).await,
        "access_grant" => {
            let level = need_str(args, "level", "a level: read, write or admin")?;
            if for_org(args) {
                ops.access_org(row, Some(&level)).await
            } else {
                let who = named(args, "who", "who to grant: an actor id or a name")?;
                ops.access_grant(row, &who, &level).await
            }
        }
        "access_revoke" => {
            if for_org(args) {
                ops.access_org(row, None).await
            } else {
                let who = named(args, "who", "whose grant to revoke: an actor id or a name")?;
                ops.access_revoke(row, &who).await
            }
        }
        "gate_show" => ops.gate_show(row).await,
        "gate_set" => {
            let set = GateSet {
                mode: arg_str(args, "mode"),
                audience: arg_str(args, "audience"),
                scope: arg_str(args, "scope"),
                rules: args.get("rules").filter(|v| !v.is_null()).cloned(),
            };
            ops.gate_set(row, &set).await
        }
        "gate_rule_add" => {
            let rule = GateRule {
                path: need_str(args, "path", "a path starting with /")?,
                auth: need_str(args, "auth", "--auth required or public")?,
                audience: arg_str(args, "audience"),
                roles: args.get("roles").and_then(Value::as_array).map(|roles| {
                    roles
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                }),
            };
            ops.gate_rule_add(row, &rule).await
        }
        "gate_rule_rm" => {
            ops.gate_rule_rm(row, &need_str(args, "path", "the rule's path")?)
                .await
        }
        "env_list" => ops.env_list(row).await,
        "env_set" => {
            let key = need_str(args, "key", "the variable name")?;
            // Empty is a real value; only a missing one is refused.
            let value = args.get("value").and_then(Value::as_str).ok_or_else(|| {
                OpError::invalid(
                    "missing_argument",
                    "needs a value (an empty string is allowed)",
                )
            })?;
            let secret = args
                .get("isSecret")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            ops.env_set(row, &key, value, secret).await
        }
        "env_delete" => {
            ops.env_delete(row, &need_str(args, "key", "the variable name")?)
                .await
        }
        "cron_list" => ops.cron_list(row).await,
        "cron_create" => ops.cron_create(row, &cron_fields(args)).await,
        "cron_update" => {
            ops.cron_update(row, &named_job(args)?, &cron_fields(args))
                .await
        }
        "cron_enable" | "cron_disable" => {
            let fields = CronFields {
                enabled: Some(action == "cron_enable"),
                ..Default::default()
            };
            ops.cron_update(row, &named_job(args)?, &fields).await
        }
        "cron_delete" => ops.cron_delete(row, &named_job(args)?).await,
        "cron_run" => ops.cron_run(row, &named_job(args)?).await,
        "cron_runs" => {
            ops.cron_runs(
                row,
                &named_job(args)?,
                args.get("limit").and_then(Value::as_u64),
            )
            .await
        }
        "domain_show" => ops.domain_show(row),
        "domain_set" => {
            ops.domain_set(
                row,
                &need_str(args, "domain", "a hostname, like app.example.com")?,
            )
            .await
        }
        "domain_verify" => ops.domain_verify(row).await,
        "domain_remove" => ops.domain_remove(row).await,
        "data_rds" => {
            let from = need_str(args, "from", "a UTC start timestamp")?;
            let to = need_str(args, "to", "a UTC end timestamp")?;
            ops.data_rds(row, &from, &to).await
        }
        "data_tables" => ops.data_tables(row).await,
        "data_rows" => {
            let table = need_str(args, "table", "a table name")?;
            let filter = match (arg_str(args, "filterColumn"), arg_str(args, "filterOp")) {
                (Some(column), Some(op)) => Some((column, op, arg_str(args, "filterValue"))),
                (None, None) => None,
                _ => {
                    return Err(OpError::invalid(
                        "invalid_filter",
                        "a filter needs a column and an op (eq, contains, isNull, notNull)",
                    ))
                }
            };
            let q = RowsQuery {
                limit: args.get("limit").and_then(Value::as_u64),
                after: arg_str(args, "after"),
                direction: arg_str(args, "direction"),
                filter,
            };
            ops.data_rows(row, &table, &q).await
        }
        "data_insert" => {
            let table = need_str(args, "table", "a table name")?;
            ops.data_insert(row, &table, args.get("values").unwrap_or(&Value::Null))
                .await
        }
        "data_update" => {
            let table = need_str(args, "table", "a table name")?;
            ops.data_update(
                row,
                &table,
                &row_ref(args)?,
                args.get("patch").unwrap_or(&Value::Null),
            )
            .await
        }
        "data_delete" => {
            let table = need_str(args, "table", "a table name")?;
            ops.data_delete(row, &table, &row_ref(args)?).await
        }
        other => unreachable!("action {other} passed the allow-list"),
    }
}

#[cfg(test)]
mod main_session_tests {
    use super::*;

    #[test]
    fn a_main_session_worktree_is_one_under_the_main_folder() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        assert!(is_main_session_worktree("/u/apps/.teamclu-main/ledger"));
        assert!(is_main_session_worktree("/u/apps/.teamclu-main/ledger/src"));
        assert!(!is_main_session_worktree("/u/apps/ledger"));
        assert!(!is_main_session_worktree("/u/apps/x.teamclu-main/ledger"));
    }

    /// A white-label build names the folder after its own brand, never the
    /// official one (docs/architecture/amuxd-home-layout-v2.md §6).
    #[test]
    fn a_white_label_build_uses_its_own_main_folder() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("betly");
        assert_eq!(main_session_worktree_dir_name(), ".betly-main");
        assert!(is_main_session_worktree("/u/apps/.betly-main/ledger"));
        assert!(!is_main_session_worktree("/u/apps/.teamclu-main/ledger"));
    }

    #[test]
    fn the_deploy_class_is_what_changes_the_live_app() {
        for action in [
            "deploy",
            "undeploy",
            "delete",
            "env_set",
            "domain_set",
            "gate_set",
            "access_grant",
            // Opening the agent to the app's backend is the owner's call.
            "agent_server_actions",
        ] {
            assert!(DEPLOY_CLASS.contains(&action), "{action}");
        }
        for action in [
            "data_insert",
            "files_rm",
            "action_ack",
            "agent_show",
            "status",
            "cron_create",
        ] {
            assert!(!DEPLOY_CLASS.contains(&action), "{action}");
        }
    }
}

#[test]
fn explicit_environment_deploy_uses_server_capability_and_keeps_agent_enable_admin_only() {
    use serde_json::json;
    let writer = json!({"canDeploy":true,"canManageDeployment":false});
    assert!(check_environment_permission("deploy", &writer).is_ok());
    assert!(check_environment_permission("agent_enable", &writer).is_err());

    let admin = json!({"canManageDeployment":true});
    assert!(check_environment_permission("deploy", &admin).is_ok());
    for flag in [json!(false), json!(null), json!("true"), json!(1)] {
        let row = json!({"canDeploy":flag,"canManageDeployment":true});
        assert!(check_environment_permission("deploy", &row).is_err());
        assert!(check_environment_permission("agent_enable", &row).is_ok());
    }
    for row in [
        json!({}),
        json!({"canManageDeployment":false}),
        json!({"canManageDeployment":"true"}),
    ] {
        assert!(check_environment_permission("deploy", &row).is_err());
        assert!(check_environment_permission("agent_enable", &row).is_err());
        assert!(check_environment_permission("status", &row).is_ok());
    }
}

#[test]
fn b2_environment_refuses_spoofed_authority() {
    for key in [
        "sessionId",
        "teamId",
        "gatewayEnvironmentId",
        "environmentId",
        "trustedSession",
    ] {
        assert!(serde_json::from_value::<AppOpsBody>(
            serde_json::json!({"action":"status",key:"x"})
        )
        .is_err());
    }
}

#[test]
fn b2_environment_requires_current_checkout_and_scoped_echo() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().to_str().unwrap();
    let sibling = tempfile::tempdir().unwrap();
    let wrong = sibling.path().to_str().unwrap();
    assert!(check_workspace(tmp.path(), dir, dir).is_ok());
    assert!(check_workspace(tmp.path(), wrong, dir).is_err());
    assert!(check_workspace(tmp.path(), dir, wrong).is_err());

    let id = uuid::Uuid::new_v4();
    let target = teamclu_apps::EnvironmentTarget {
        app_id: id,
        app_environment_id: uuid::Uuid::new_v4(),
    };
    let mut row = serde_json::json!({"id":id,"teamId":"t"});
    assert!(check_detail(&row, "t", id, None).is_err());
    row["environmentMode"] = "multi".into();
    assert_eq!(
        check_detail(&row, "t", id, None).unwrap_err().code,
        "app_environment_required"
    );
    assert!(check_detail(&row, "t", id, Some(&target)).is_err());
    row["appEnvironmentId"] = serde_json::json!(target.app_environment_id);
    assert!(check_detail(&row, "t", id, Some(&target)).is_ok());
    assert!(check_detail(&row, "other", id, Some(&target)).is_err());
    let mut body: AppOpsBody = serde_json::from_value(
        serde_json::json!({"action":"b2_undeploy","appEnvironmentId":target.app_environment_id}),
    )
    .unwrap();
    normalize_action(&mut body);
    assert!(DEPLOY_CLASS.contains(&body.action.as_str()));
}

#[test]
fn b2_environment_same_sha_cannot_mask_rebinding() {
    use serde_json::json;
    let sha = "a".repeat(40);
    let row = json!({"id":"app","workSource":{"commitSha":sha,"treeSha":sha}});
    let record = json!({"appEnvironmentId":"e","bindingRevision":"7","branch":"test"});
    let pin = json!({"appId":"app","appEnvironmentId":"e","branch":"test","bindingRevision":"7","repositoryId":"github:42","commitSha":sha,"treeSha":sha});
    assert!(verify_source(&row, &record, &pin, None, true).is_ok());
    let mut body = AppOpsBody::default();
    assert!(check_confirmation(&body, &pin).is_err());
    body.expected_commit_sha = Some(sha.clone());
    body.expected_binding_revision = Some("7".to_owned());
    assert!(check_confirmation(&body, &pin).is_ok());
    body.expected_binding_revision = Some("6".to_owned());
    assert!(check_confirmation(&body, &pin).is_err());
    body.expected_binding_revision = Some("7".to_owned());
    body.expected_commit_sha = Some("b".repeat(40));
    assert!(check_confirmation(&body, &pin).is_err());
    for (key, value) in [
        ("branch", "prod"),
        ("bindingRevision", "9"),
        ("appEnvironmentId", "other"),
        ("treeSha", &"b".repeat(40)),
    ] {
        let mut stale = pin.clone();
        stale[key] = json!(value);
        assert!(verify_source(&row, &record, &stale, None, true).is_err());
    }
}

#[test]
fn b2_deploy_build_wire_preserves_attempt_source_and_proof() {
    use serde_json::json;
    let app = uuid::Uuid::from_u128(1);
    let env = uuid::Uuid::from_u128(2);
    let attempt = uuid::Uuid::from_u128(3);
    let sha = "a".repeat(40);
    let tree = "b".repeat(40);
    let digest = format!("sha256:{}", "1".repeat(64));
    let proof = json!({"artifactDigest":digest,"buildInputDigest":digest,"declarationDigest":digest,"migrationDigest":digest,"commitSha":sha,"treeSha":tree});
    let pin = json!({"appId":app,"appEnvironmentId":env,"branch":"test","repositoryId":"github:123","commitSha":sha,"treeSha":tree,"bindingRevision":"9007199254740993"});
    let request = json!({"appId":app,"teamId":"team","revision":sha,"sourcePin":pin,"attemptId":attempt,"gitCommitSha":sha,"gitRemoteUrl":"https://github.com/example/app","presignedPut":"https://example.org/code.zip?signed",
        "expectedDeclaration":{"build":{"kind":"node"},"start":{"port":9000}}});
    let body: apps::BuildAppBody = from_value(&request).unwrap();
    let response = to_value(Json(apps::BuildAppResponse {
        status: "built",
        source_pin: body.source_pin,
        attempt_id: body.attempt_id,
        build_proof: Some(proof.clone()),
        declaration: body.expected_declaration.unwrap(),
        revision: body.revision,
        artifact_verification: Some(crate::sync::app_build::ArtifactVerification {
            status: "checked",
            target: "Linux/x86_64",
            host_os: "linux".into(),
            host_arch: "x86_64".into(),
            unknown_files: vec![],
            revision: Some(sha.clone()),
        }),
        git_commit_sha: Some(body.git_commit_sha),
        image: None,
        migrations: vec![],
    }))
    .unwrap();
    teamclu_apps::require_artifact_verification(&response, &sha).unwrap();
    assert_eq!(response["sourcePin"], pin);
    assert_eq!(response["attemptId"], attempt.to_string());
    assert_eq!(response["buildProof"], proof);
    assert_eq!(response["gitCommitSha"], sha);
    assert!(response.get("presignedPut").is_none());
}
