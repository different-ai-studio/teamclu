//! `amuxd approval …` — send a write request or submit a change for approval,
//! and read one request.
//!
//! Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §7 and
//! docs/specs/2026-12-26-approval-api-rules-design.md
//!
//! A skill names the action and the parameters. The daemon attaches the
//! session and the triggering message; this command never sends them, and
//! there is no approve verb. Output follows the `amuxd app` JSON contract.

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
    /// Send one write request with the credential kept in the cloud.
    ///
    /// `data.decision` says what happened: `allow` means it was sent and
    /// `data.result` is the answer; `require_approval` means a person has to
    /// approve first and the result comes back to this conversation. Exit 8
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
    /// One approval request this agent submitted or may see.
    ///
    /// Example: amuxd approval show <request-id>
    Show { id: String },
}

/// The conversation this command runs in, as the pi extension and amuxd put it
/// in the environment. `None` outside an agent's shell, or under an older
/// extension; the daemon then falls back to the only turn in flight.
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

fn read_params(path: &str) -> Result<Value, Usage> {
    let raw = if path == "-" {
        let mut s = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).map_err(|e| {
            usage("invalid_params", format!("cannot read params: {e}"), Some("amuxd approval request --help"))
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
            let daemon = match LocalDaemonClient::connect("approval-cli").await {
                Ok(d) => d,
                Err(e) => return unreachable(e),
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
                return usage("invalid", "action code must not be empty", Some("amuxd approval request --help"))
                    .envelope();
            }
            let params = match read_params(params_file) {
                Ok(p) => p,
                Err(u) => return u.envelope(),
            };
            let daemon = match LocalDaemonClient::connect("approval-cli").await {
                Ok(d) => d,
                Err(e) => return unreachable(e),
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
                    .send(reqwest::Method::POST, "/v1/team/approval-requests", Some(body))
                    .await,
                Some("amuxd approval show <request-id>"),
            )
        }
        ApprovalAction::Show { id } => {
            if id.trim().is_empty() {
                return usage("invalid", "request id must not be empty", Some("amuxd approval show --help"))
                    .envelope();
            }
            let daemon = match LocalDaemonClient::connect("approval-cli").await {
                Ok(d) => d,
                Err(e) => return unreachable(e),
            };
            http_envelope(
                daemon
                    .send(
                        reqwest::Method::GET,
                        &format!("/v1/team/approval-requests/{}", urlencoding::encode(id.trim())),
                        None,
                    )
                    .await,
                Some("amuxd approval show <request-id>"),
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
        assert!(crate::cli::Cli::try_parse_from(["amuxd", "approval", "approve", "req-1"]).is_err());
    }

    #[test]
    fn params_must_be_a_json_object() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.json");
        std::fs::write(&path, "[1]").unwrap();
        assert_eq!(read_params(path.to_str().unwrap()).unwrap_err().code, "invalid_params");
        std::fs::write(&path, "{").unwrap();
        assert_eq!(read_params(path.to_str().unwrap()).unwrap_err().code, "invalid_params");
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
