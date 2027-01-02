//! `amuxd approval …` — send a write request or submit a change for approval,
//! send a request once it is approved, read one request, and configure
//! connections, actions and roles.
//!
//! Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §7 and
//! docs/specs/2026-12-26-approval-api-rules-design.md
//!
//! A skill names the action and the parameters. The daemon attaches the
//! session and the triggering message; this command never sends them, and
//! there is no approve verb. Output follows the `amuxd app` JSON contract.
//! Secrets are read from a file or stdin, never from the command line.

use clap::{Args, Subcommand};
use serde_json::{json, Value};

use super::daemon_http::LocalDaemonClient;
use super::envelope::{emit, error_envelope, http_envelope, unreachable, usage, Usage};
use crate::http::team_cloud::CALL_RESULT_UNKNOWN;

#[derive(Args, Debug)]
pub struct ApprovalArgs {
    /// json (default), table, or file:<path>.
    #[arg(
        short = 'o',
        long = "output",
        global = true,
        default_value = "json",
        hide_default_value = true
    )]
    pub output: String,
    #[command(subcommand)]
    pub action: ApprovalAction,
}

#[derive(Subcommand, Debug)]
pub enum ApprovalAction {
    /// Send one write request to a business system, as the person who asked.
    ///
    /// `data.decision` says what happened: `allow` means it was sent and
    /// `data.result` is the answer; `require_approval` means a person has to
    /// approve first. What follows an approval depends on the connection:
    /// either the result comes back to this conversation, or this
    /// conversation is told to run `amuxd approval run <request-id>`. Exit 8
    /// means it may have been sent: check, do not retry.
    ///
    /// Example: amuxd approval call crm PATCH /customers/C001 --body-file body.json --reason "客户来电要求更换"
    Call {
        /// Name of the business connection, as the team admin set it.
        connection: String,
        /// POST, PUT, PATCH or DELETE.
        method: String,
        /// Path under the connection's address, URL-encoded, e.g. /customers/C001.
        path: String,
        /// JSON body. `-` reads stdin.
        #[arg(long)]
        body_file: Option<String>,
        /// Why this change is needed; the approver reads it.
        #[arg(long)]
        reason: Option<String>,
    },
    /// Submit an action for approval. Always waits for a person; never writes.
    ///
    /// Example: amuxd approval request customer.update_phone --params-file change.json --reason "客户来电要求更换"
    Request {
        /// Action code, e.g. customer.update_phone.
        code: String,
        /// JSON object of parameters. `-` reads stdin.
        #[arg(long)]
        params_file: String,
        /// Why this change is needed.
        #[arg(long)]
        reason: Option<String>,
    },
    /// Send a request that has been approved, exactly as it was submitted.
    ///
    /// Only for a request this conversation was told to run. It is sent once:
    /// the method, path and body come from the stored request, not from this
    /// command. Exit 8 means it may have been sent: check, do not retry.
    ///
    /// Example: amuxd approval run <request-id>
    Run { id: String },
    /// One approval request this agent submitted or may see.
    ///
    /// Example: amuxd approval show <request-id>
    Show { id: String },
    /// Business connections. Secrets come from `--secret-file`, never argv.
    #[command(subcommand)]
    Connection(ConnectionAction),
    /// Field-level actions and `kind: api` rules.
    #[command(subcommand)]
    Action(ActionCommand),
    /// Org roles used by approval grants. Not workspace `amuxd role`.
    #[command(subcommand)]
    Role(OrgRoleAction),
}

#[derive(Subcommand, Debug)]
pub enum ConnectionAction {
    /// List business connections. Credentials are never returned.
    Ls,
    /// Create a connection. The secret is read from `--secret-file`.
    Create {
        #[arg(long)]
        name: String,
        #[arg(long = "base-url")]
        base_url: String,
        /// File with the write credential. `-` reads stdin.
        #[arg(long = "secret-file")]
        secret_file: String,
        #[arg(long = "auth-header", default_value = "Authorization")]
        auth_header: String,
        /// Allow `amuxd approval call` on this connection.
        #[arg(long = "direct-calls")]
        direct_calls: bool,
        #[arg(long, default_value = "active")]
        status: String,
    },
    /// Update a connection. Changing `--base-url` or `--auth-header` needs a new `--secret-file`.
    Update {
        id: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long = "base-url")]
        base_url: Option<String>,
        #[arg(long = "secret-file")]
        secret_file: Option<String>,
        #[arg(long = "auth-header")]
        auth_header: Option<String>,
        #[arg(long = "direct-calls")]
        direct_calls: bool,
        #[arg(long = "no-direct-calls")]
        no_direct_calls: bool,
        #[arg(long)]
        status: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
pub enum ActionCommand {
    /// List approval actions and api rules.
    Ls,
    /// One action or rule, by code.
    Show { code: String },
    /// Dry-run the read request. File is the Cloud API test-read body.
    TestRead {
        #[arg(long)]
        file: String,
    },
    /// Create or replace an action or `kind: api` rule. New actions default to inactive.
    Set {
        code: String,
        #[arg(long)]
        file: String,
    },
    /// Who may submit and who may approve.
    #[command(subcommand)]
    Roles(ActionRolesAction),
}

#[derive(Subcommand, Debug)]
pub enum ActionRolesAction {
    /// Replace submit and approve role ids. File is `{ "submit": [...], "approve": [...] }`.
    Set {
        code: String,
        #[arg(long)]
        file: String,
    },
}

#[derive(Subcommand, Debug)]
pub enum OrgRoleAction {
    /// List the team's org roles.
    Ls,
}

/// The conversation this command runs in, as the pi extension and amuxd put it
/// in the environment. `None` outside an agent's shell, or under an older
/// extension; the daemon then refuses, since it cannot tell whose turn this is.
fn caller_context(env: impl Fn(&str) -> Option<String>) -> Option<Value> {
    use teamclu_runtime_env::session_context as ctx;
    let get = |name: &str| {
        env(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let session = get(ctx::TEAMCLU_BACKEND_SESSION_ID_ENV)?;
    let session = urlencoding::decode(&session).ok()?.into_owned();
    Some(json!({
        "backendSessionId": session,
        "hostGenerationId": get(ctx::TEAMCLU_HOST_GENERATION_ID_ENV)?,
        "backendKind": get(ctx::TEAMCLU_AGENT_BACKEND_ENV)?,
        "token": get(ctx::TEAMCLU_RUNTIME_CONTEXT_TOKEN_ENV)?,
    }))
}

fn with_caller(mut body: Value) -> Value {
    if let Some(caller) = caller_context(|name| std::env::var(name).ok()) {
        body["caller"] = caller;
    }
    body
}

fn caller_query() -> String {
    let Some(caller) = caller_context(|name| std::env::var(name).ok()) else {
        return String::new();
    };
    let pairs = [
        ("backendSessionId", caller["backendSessionId"].as_str()),
        ("hostGenerationId", caller["hostGenerationId"].as_str()),
        ("backendKind", caller["backendKind"].as_str()),
        ("token", caller["token"].as_str()),
    ];
    let encoded: Vec<String> = pairs
        .iter()
        .filter_map(|(k, v)| v.map(|v| format!("{k}={}", urlencoding::encode(v))))
        .collect();
    if encoded.is_empty() {
        String::new()
    } else {
        format!("?{}", encoded.join("&"))
    }
}

fn read_text(path: &str, code: &'static str, next: &'static str) -> Result<String, Usage> {
    if path == "-" {
        std::io::read_to_string(std::io::stdin())
            .map_err(|e| usage(code, format!("cannot read stdin: {e}"), Some(next)))
    } else {
        std::fs::read_to_string(path)
            .map_err(|e| usage(code, format!("cannot read {path}: {e}"), Some(next)))
    }
}

fn read_json_file(path: &str, code: &'static str, next: &'static str) -> Result<Value, Usage> {
    let raw = read_text(path, code, next)?;
    serde_json::from_str(&raw)
        .map_err(|e| usage(code, format!("{path} is not JSON: {e}"), Some(next)))
}

fn read_secret(path: &str) -> Result<String, Usage> {
    let secret = read_text(
        path,
        "invalid_secret",
        "amuxd approval connection create --help",
    )?;
    let secret = secret.trim_end_matches(['\n', '\r']).to_string();
    if secret.is_empty() {
        return Err(usage(
            "invalid_secret",
            "secret must not be empty",
            Some("amuxd approval connection create --help"),
        ));
    }
    Ok(secret)
}

fn read_status(status: &str, next: &'static str) -> Result<String, Usage> {
    match status {
        "active" | "inactive" => Ok(status.to_string()),
        _ => Err(usage(
            "invalid",
            "status must be active or inactive",
            Some(next),
        )),
    }
}

fn read_params(path: &str) -> Result<Value, Usage> {
    let raw = if path == "-" {
        let mut s = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).map_err(|e| {
            usage(
                "invalid_params",
                format!("cannot read params: {e}"),
                Some("amuxd approval request --help"),
            )
        })?;
        s
    } else {
        std::fs::read_to_string(path).map_err(|e| {
            usage(
                "invalid_params",
                format!("cannot read {path}: {e}"),
                Some("amuxd approval request --help"),
            )
        })?
    };
    let value: Value = serde_json::from_str(&raw).map_err(|e| {
        usage(
            "invalid_params",
            format!("params file is not JSON: {e}"),
            Some("amuxd approval request --help"),
        )
    })?;
    if !value.is_object() {
        return Err(usage(
            "invalid_params",
            "params file must be a JSON object",
            Some("amuxd approval request --help"),
        ));
    }
    Ok(value)
}

fn read_body(path: &str) -> Result<Value, Usage> {
    let bad = |message: String| usage("invalid_body", message, Some("amuxd approval call --help"));
    let raw = if path == "-" {
        std::io::read_to_string(std::io::stdin())
    } else {
        std::fs::read_to_string(path)
    }
    .map_err(|e| bad(format!("cannot read {path}: {e}")))?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|e| bad(format!("body file is not JSON: {e}")))?;
    if !value.is_object() && !value.is_array() {
        return Err(bad("body file must be a JSON object or array".into()));
    }
    Ok(value)
}

/// A call whose answer was lost may have written; that is never retryable.
fn call_envelope(outcome: anyhow::Result<Result<Value, (u16, String)>>) -> Value {
    let unknown = match &outcome {
        Err(_) => true,
        Ok(Err((_, detail))) => detail.contains(CALL_RESULT_UNKNOWN),
        Ok(Ok(_)) => false,
    };
    if unknown {
        return error_envelope("outcome_unknown", CALL_RESULT_UNKNOWN, None, 8, false);
    }
    http_envelope(outcome, None)
}

fn items_of(value: &Value) -> Vec<Value> {
    value
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

async fn daemon() -> Result<LocalDaemonClient, Value> {
    LocalDaemonClient::connect("approval-cli")
        .await
        .map_err(unreachable)
}

async fn run_async(action: &ApprovalAction) -> Value {
    match action {
        ApprovalAction::Call {
            connection,
            method,
            path,
            body_file,
            reason,
        } => {
            let payload = match body_file.as_deref().map(read_body).transpose() {
                Ok(b) => b,
                Err(u) => return u.envelope(),
            };
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            let mut body = json!({
                "connection": connection.trim(),
                "method": method.to_ascii_uppercase(),
                "path": path,
                "body": payload,
                "reason": reason,
            });
            if let Some(caller) = caller_context(|name| std::env::var(name).ok()) {
                body["caller"] = caller;
            }
            call_envelope(
                daemon
                    .send(reqwest::Method::POST, "/v1/team/approval-calls", Some(body))
                    .await,
            )
        }
        ApprovalAction::Request {
            code,
            params_file,
            reason,
        } => {
            if code.trim().is_empty() {
                return usage(
                    "invalid",
                    "action code must not be empty",
                    Some("amuxd approval request --help"),
                )
                .envelope();
            }
            let params = match read_params(params_file) {
                Ok(p) => p,
                Err(u) => return u.envelope(),
            };
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            let mut body = json!({ "action": code.trim(), "params": params });
            if let Some(reason) = reason.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["reason"] = json!(reason);
            }
            if let Some(caller) = caller_context(|name| std::env::var(name).ok()) {
                body["caller"] = caller;
            }
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::POST,
                        "/v1/team/approval-requests",
                        Some(body),
                    )
                    .await,
                Some("amuxd approval show <request-id>"),
            )
        }
        ApprovalAction::Run { id } => {
            if id.trim().is_empty() {
                return usage(
                    "invalid",
                    "request id must not be empty",
                    Some("amuxd approval run --help"),
                )
                .envelope();
            }
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            call_envelope(
                daemon
                    .send(
                        reqwest::Method::POST,
                        &format!(
                            "/v1/team/approval-requests/{}/run",
                            urlencoding::encode(id.trim())
                        ),
                        Some(json!({})),
                    )
                    .await,
            )
        }
        ApprovalAction::Show { id } => {
            if id.trim().is_empty() {
                return usage(
                    "invalid",
                    "request id must not be empty",
                    Some("amuxd approval show --help"),
                )
                .envelope();
            }
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::GET,
                        &format!(
                            "/v1/team/approval-requests/{}",
                            urlencoding::encode(id.trim())
                        ),
                        None,
                    )
                    .await,
                Some("amuxd approval show <request-id>"),
            )
        }
        ApprovalAction::Connection(cmd) => run_connection(cmd).await,
        ApprovalAction::Action(cmd) => run_action(cmd).await,
        ApprovalAction::Role(OrgRoleAction::Ls) => {
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            http_envelope(
                daemon
                    .send(reqwest::Method::GET, "/v1/team/roles", None)
                    .await,
                Some("amuxd approval role ls"),
            )
        }
    }
}

async fn run_connection(cmd: &ConnectionAction) -> Value {
    match cmd {
        ConnectionAction::Ls => {
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::GET,
                        &format!("/v1/team/approval-connections{}", caller_query()),
                        None,
                    )
                    .await,
                Some("amuxd approval connection ls"),
            )
        }
        ConnectionAction::Create {
            name,
            base_url,
            secret_file,
            auth_header,
            direct_calls,
            status,
        } => {
            let status = match read_status(status, "amuxd approval connection create --help") {
                Ok(s) => s,
                Err(u) => return u.envelope(),
            };
            let secret = match read_secret(secret_file) {
                Ok(s) => s,
                Err(u) => return u.envelope(),
            };
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            let body = with_caller(json!({
                "name": name.trim(),
                "baseUrl": base_url.trim(),
                "authHeader": auth_header.trim(),
                "secret": secret,
                "directCalls": direct_calls,
                "status": status,
            }));
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::POST,
                        "/v1/team/approval-connections",
                        Some(body),
                    )
                    .await,
                Some("amuxd approval connection ls"),
            )
        }
        ConnectionAction::Update {
            id,
            name,
            base_url,
            secret_file,
            auth_header,
            direct_calls,
            no_direct_calls,
            status,
        } => {
            if id.trim().is_empty() {
                return usage(
                    "invalid",
                    "connection id must not be empty",
                    Some("amuxd approval connection update --help"),
                )
                .envelope();
            }
            if *direct_calls && *no_direct_calls {
                return usage(
                    "invalid",
                    "pass only one of --direct-calls and --no-direct-calls",
                    Some("amuxd approval connection update --help"),
                )
                .envelope();
            }
            if let Some(status) = status.as_deref() {
                if let Err(u) = read_status(status, "amuxd approval connection update --help") {
                    return u.envelope();
                }
            }
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            let listed = match daemon
                .send(
                    reqwest::Method::GET,
                    &format!("/v1/team/approval-connections{}", caller_query()),
                    None,
                )
                .await
            {
                Ok(Ok(v)) => v,
                other => return http_envelope(other, Some("amuxd approval connection ls")),
            };
            let Some(current) = items_of(&listed)
                .into_iter()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(id.trim()))
            else {
                return error_envelope(
                    "not_found",
                    "connection not found",
                    Some("amuxd approval connection ls"),
                    5,
                    false,
                );
            };
            let next_name = name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| current["name"].as_str().unwrap_or(""));
            let next_url = base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| current["baseUrl"].as_str().unwrap_or(""));
            let next_header = auth_header
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| current["authHeader"].as_str().unwrap_or("Authorization"));
            let target_changed = current["baseUrl"].as_str() != Some(next_url)
                || current["authHeader"].as_str() != Some(next_header);
            if target_changed && secret_file.is_none() {
                return usage(
                    "invalid_secret",
                    "changing base-url or auth-header requires --secret-file",
                    Some("amuxd approval connection update --help"),
                )
                .envelope();
            }
            let mut body = json!({
                "name": next_name,
                "baseUrl": next_url,
                "authHeader": next_header,
                "status": status.as_deref().unwrap_or_else(|| current["status"].as_str().unwrap_or("active")),
            });
            if *direct_calls {
                body["directCalls"] = json!(true);
            } else if *no_direct_calls {
                body["directCalls"] = json!(false);
            }
            if let Some(path) = secret_file.as_deref() {
                match read_secret(path) {
                    Ok(secret) => body["secret"] = json!(secret),
                    Err(u) => return u.envelope(),
                }
            }
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::PATCH,
                        &format!(
                            "/v1/team/approval-connections/{}",
                            urlencoding::encode(id.trim())
                        ),
                        Some(with_caller(body)),
                    )
                    .await,
                Some("amuxd approval connection ls"),
            )
        }
    }
}

async fn run_action(cmd: &ActionCommand) -> Value {
    match cmd {
        ActionCommand::Ls => {
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            http_envelope(
                daemon
                    .send(reqwest::Method::GET, "/v1/team/approval-actions", None)
                    .await,
                Some("amuxd approval action ls"),
            )
        }
        ActionCommand::Show { code } => {
            if code.trim().is_empty() {
                return usage(
                    "invalid",
                    "action code must not be empty",
                    Some("amuxd approval action show --help"),
                )
                .envelope();
            }
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            match daemon
                .send(reqwest::Method::GET, "/v1/team/approval-actions", None)
                .await
            {
                Ok(Ok(listed)) => {
                    match items_of(&listed)
                        .into_iter()
                        .find(|row| row.get("code").and_then(Value::as_str) == Some(code.trim()))
                    {
                        Some(row) => json!({ "v": 1, "ok": true, "data": row }),
                        None => {
                            let message = format!("no approval action {}", code.trim());
                            error_envelope(
                                "not_found",
                                &message,
                                Some("amuxd approval action ls"),
                                5,
                                false,
                            )
                        }
                    }
                }
                other => http_envelope(other, Some("amuxd approval action ls")),
            }
        }
        ActionCommand::TestRead { file } => {
            let mut body = match read_json_file(
                file,
                "invalid_file",
                "amuxd approval action test-read --help",
            ) {
                Ok(v) if v.is_object() => v,
                Ok(_) => {
                    return usage(
                        "invalid_file",
                        "test-read file must be a JSON object",
                        Some("amuxd approval action test-read --help"),
                    )
                    .envelope()
                }
                Err(u) => return u.envelope(),
            };
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            if let Some(caller) = caller_context(|name| std::env::var(name).ok()) {
                body["caller"] = caller;
            }
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::POST,
                        "/v1/team/approval-actions/test-read",
                        Some(body),
                    )
                    .await,
                Some("amuxd approval action ls"),
            )
        }
        ActionCommand::Set { code, file } => {
            if code.trim().is_empty() {
                return usage(
                    "invalid",
                    "action code must not be empty",
                    Some("amuxd approval action set --help"),
                )
                .envelope();
            }
            let mut body =
                match read_json_file(file, "invalid_file", "amuxd approval action set --help") {
                    Ok(v) if v.is_object() => v,
                    Ok(_) => {
                        return usage(
                            "invalid_file",
                            "action file must be a JSON object",
                            Some("amuxd approval action set --help"),
                        )
                        .envelope()
                    }
                    Err(u) => return u.envelope(),
                };
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            if body.get("status").is_none() {
                let listed = match daemon
                    .send(reqwest::Method::GET, "/v1/team/approval-actions", None)
                    .await
                {
                    Ok(Ok(v)) => v,
                    other => return http_envelope(other, Some("amuxd approval action ls")),
                };
                let existing = items_of(&listed)
                    .into_iter()
                    .find(|row| row.get("code").and_then(Value::as_str) == Some(code.trim()));
                let status = existing
                    .as_ref()
                    .and_then(|row| row.get("status").and_then(Value::as_str))
                    .unwrap_or("inactive");
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("status".into(), json!(status));
                }
            }
            if let Some(caller) = caller_context(|name| std::env::var(name).ok()) {
                body["caller"] = caller;
            }
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::PUT,
                        &format!(
                            "/v1/team/approval-actions/{}",
                            urlencoding::encode(code.trim())
                        ),
                        Some(body),
                    )
                    .await,
                Some("amuxd approval action ls"),
            )
        }
        ActionCommand::Roles(ActionRolesAction::Set { code, file }) => {
            if code.trim().is_empty() {
                return usage(
                    "invalid",
                    "action code must not be empty",
                    Some("amuxd approval action roles set --help"),
                )
                .envelope();
            }
            let mut body = match read_json_file(
                file,
                "invalid_file",
                "amuxd approval action roles set --help",
            ) {
                Ok(v) if v.is_object() => v,
                Ok(_) => {
                    return usage(
                        "invalid_file",
                        "roles file must be a JSON object",
                        Some("amuxd approval action roles set --help"),
                    )
                    .envelope()
                }
                Err(u) => return u.envelope(),
            };
            if !body.get("submit").map(Value::is_array).unwrap_or(false)
                || !body.get("approve").map(Value::is_array).unwrap_or(false)
            {
                return usage(
                    "invalid_file",
                    "roles file must have submit and approve arrays",
                    Some("amuxd approval action roles set --help"),
                )
                .envelope();
            }
            if let Some(obj) = body.as_object_mut() {
                obj.retain(|k, _| k == "submit" || k == "approve");
            }
            let daemon = match daemon().await {
                Ok(d) => d,
                Err(e) => return e,
            };
            if let Some(caller) = caller_context(|name| std::env::var(name).ok()) {
                body["caller"] = caller;
            }
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::PUT,
                        &format!(
                            "/v1/team/approval-actions/{}/roles",
                            urlencoding::encode(code.trim())
                        ),
                        Some(body),
                    )
                    .await,
                Some("amuxd approval action ls"),
            )
        }
    }
}

/// Run one command; returns the process exit status.
pub fn run(args: ApprovalArgs) -> anyhow::Result<i32> {
    let rt = tokio::runtime::Runtime::new()?;
    let envelope = rt.block_on(run_async(&args.action));
    Ok(emit(&args.output, envelope))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn parse(words: &[&str]) -> ApprovalAction {
        match crate::cli::Cli::try_parse_from(words).unwrap().command {
            crate::cli::Commands::Approval(args) => args.action,
            _ => unreachable!(),
        }
    }

    #[test]
    fn request_takes_the_action_params_file_and_reason() {
        match parse(&[
            "amuxd",
            "approval",
            "request",
            "customer.update_phone",
            "--params-file",
            "change.json",
            "--reason",
            "客户来电要求更换",
        ]) {
            ApprovalAction::Request {
                code,
                params_file,
                reason,
            } => {
                assert_eq!(code, "customer.update_phone");
                assert_eq!(params_file, "change.json");
                assert_eq!(reason.as_deref(), Some("客户来电要求更换"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn call_takes_the_connection_method_and_path() {
        match parse(&[
            "amuxd",
            "approval",
            "call",
            "crm",
            "PATCH",
            "/customers/C001",
            "--body-file",
            "b.json",
        ]) {
            ApprovalAction::Call {
                connection,
                method,
                path,
                body_file,
                reason,
            } => {
                assert_eq!((connection.as_str(), method.as_str()), ("crm", "PATCH"));
                assert_eq!(path, "/customers/C001");
                assert_eq!(body_file.as_deref(), Some("b.json"));
                assert_eq!(reason, None);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_call_that_may_have_been_sent_is_never_retryable() {
        for outcome in [
            Err(anyhow::anyhow!("connection reset")),
            Ok(Err((409, CALL_RESULT_UNKNOWN.to_string()))),
        ] {
            let envelope = call_envelope(outcome);
            assert_eq!(envelope["error"]["exit"], 8);
            assert_eq!(envelope["error"]["retryable"], false);
        }
        let refused = call_envelope(Ok(Err((422, "the business system answered 400".into()))));
        assert_eq!(refused["error"]["exit"], 2);
    }

    #[test]
    fn run_takes_only_the_request_id() {
        match parse(&["amuxd", "approval", "run", "req-1"]) {
            ApprovalAction::Run { id } => assert_eq!(id, "req-1"),
            other => panic!("{other:?}"),
        }
        assert!(crate::cli::Cli::try_parse_from(["amuxd", "approval", "run"]).is_err());
        assert!(crate::cli::Cli::try_parse_from([
            "amuxd", "approval", "run", "req-1", "--body-file", "b.json"
        ])
        .is_err());
    }

    #[test]
    fn show_takes_the_request_id() {
        match parse(&["amuxd", "approval", "show", "req-1"]) {
            ApprovalAction::Show { id } => assert_eq!(id, "req-1"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_caller_is_named_only_when_the_whole_context_is_there() {
        let full = |name: &str| {
            Some(
                match name {
                    "TEAMCLU_BACKEND_SESSION_ID" => "pi%3AC%3A%5Ca%20b.jsonl",
                    "TEAMCLU_HOST_GENERATION_ID" => "gen-1",
                    "TEAMCLU_AGENT_BACKEND" => "pi",
                    "TEAMCLU_RUNTIME_CONTEXT_TOKEN" => "tok",
                    _ => return None,
                }
                .to_string(),
            )
        };
        let caller = caller_context(full).unwrap();
        assert_eq!(caller["backendSessionId"], "pi:C:\\a b.jsonl");
        assert_eq!(caller["hostGenerationId"], "gen-1");
        let without_token = |name: &str| match name {
            "TEAMCLU_RUNTIME_CONTEXT_TOKEN" => None,
            _ => full(name),
        };
        assert!(caller_context(without_token).is_none());
        assert!(caller_context(|_| None).is_none());
    }

    #[test]
    fn there_is_no_approve_verb() {
        assert!(
            crate::cli::Cli::try_parse_from(["amuxd", "approval", "approve", "req-1"]).is_err()
        );
    }

    #[test]
    fn there_is_no_delete_or_secret_flag() {
        assert!(
            crate::cli::Cli::try_parse_from(["amuxd", "approval", "connection", "rm", "c-1"])
                .is_err()
        );
        assert!(crate::cli::Cli::try_parse_from([
            "amuxd",
            "approval",
            "connection",
            "create",
            "--name",
            "crm",
            "--base-url",
            "https://crm.example.com",
            "--secret",
            "plain",
        ])
        .is_err());
    }

    #[test]
    fn connection_create_reads_the_secret_from_a_file() {
        match parse(&[
            "amuxd",
            "approval",
            "connection",
            "create",
            "--name",
            "客户系统",
            "--base-url",
            "https://crm.example.com",
            "--secret-file",
            "-",
            "--direct-calls",
        ]) {
            ApprovalAction::Connection(ConnectionAction::Create {
                name,
                secret_file,
                direct_calls,
                status,
                ..
            }) => {
                assert_eq!(name, "客户系统");
                assert_eq!(secret_file, "-");
                assert!(direct_calls);
                assert_eq!(status, "active");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn action_set_and_roles_and_org_role_ls_parse() {
        match parse(&[
            "amuxd",
            "approval",
            "action",
            "set",
            "customer.update_phone",
            "--file",
            "action.json",
        ]) {
            ApprovalAction::Action(ActionCommand::Set { code, file }) => {
                assert_eq!(code, "customer.update_phone");
                assert_eq!(file, "action.json");
            }
            other => panic!("{other:?}"),
        }
        match parse(&[
            "amuxd",
            "approval",
            "action",
            "roles",
            "set",
            "customer.update_phone",
            "--file",
            "roles.json",
        ]) {
            ApprovalAction::Action(ActionCommand::Roles(ActionRolesAction::Set { code, file })) => {
                assert_eq!(code, "customer.update_phone");
                assert_eq!(file, "roles.json");
            }
            other => panic!("{other:?}"),
        }
        match parse(&["amuxd", "approval", "role", "ls"]) {
            ApprovalAction::Role(OrgRoleAction::Ls) => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_secret_file_is_trimmed_and_must_not_be_empty() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("secret");
        std::fs::write(&path, "tok\n").unwrap();
        assert_eq!(read_secret(path.to_str().unwrap()).unwrap(), "tok");
        std::fs::write(&path, "\n").unwrap();
        assert_eq!(
            read_secret(path.to_str().unwrap()).unwrap_err().code,
            "invalid_secret"
        );
    }

    #[test]
    fn params_must_be_a_json_object() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.json");
        std::fs::write(&path, "[1]").unwrap();
        assert_eq!(
            read_params(path.to_str().unwrap()).unwrap_err().code,
            "invalid_params"
        );
        std::fs::write(&path, "{").unwrap();
        assert_eq!(
            read_params(path.to_str().unwrap()).unwrap_err().code,
            "invalid_params"
        );
        std::fs::write(&path, r#"{"customerId":"C001"}"#).unwrap();
        assert_eq!(
            read_params(path.to_str().unwrap()).unwrap()["customerId"],
            "C001"
        );
    }

    #[test]
    fn a_missing_params_file_is_an_argument_error() {
        let err = read_params("/no/such/approval-params.json").unwrap_err();
        assert_eq!(err.code, "invalid_params");
        let envelope = err.envelope();
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["error"]["exit"], 2);
    }
}
