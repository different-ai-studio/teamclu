//! `amuxd approval …` — send a write request to a business system, send a
//! request once it is approved, and read one request.
//!
//! Design: docs/specs/2026-12-31-approval-token-connections.md
//!
//! A skill names the connection, the method, the path and the body. The
//! daemon attaches the session and the triggering message; this command
//! never sends them, and there is no approve verb. Connections are managed
//! by a team admin in settings. Output follows the `amuxd app` JSON contract.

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
    /// approve first; once approved, this conversation is told to run
    /// `amuxd approval run <request-id>`. Exit 8 means it may have been
    /// sent: check, do not retry.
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
            "amuxd",
            "approval",
            "run",
            "req-1",
            "--body-file",
            "b.json"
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
    fn only_call_run_and_show_exist() {
        use clap::CommandFactory;
        let cli = crate::cli::Cli::command();
        let mut verbs: Vec<&str> = cli
            .find_subcommand("approval")
            .unwrap()
            .get_subcommands()
            .map(|c| c.get_name())
            .collect();
        verbs.sort_unstable();
        assert_eq!(verbs, ["call", "run", "show"]);
    }

    #[test]
    fn a_body_must_be_a_json_object_or_array() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.json");
        let path = path.to_str().unwrap();
        for bad in ["\"text\"", "{"] {
            std::fs::write(path, bad).unwrap();
            assert_eq!(read_body(path).unwrap_err().code, "invalid_body");
        }
        std::fs::write(path, r#"{"customerId":"C001"}"#).unwrap();
        assert_eq!(read_body(path).unwrap()["customerId"], "C001");
        std::fs::write(path, "[1]").unwrap();
        assert_eq!(read_body(path).unwrap(), json!([1]));
    }

    #[test]
    fn a_missing_body_file_is_an_argument_error() {
        let err = read_body("/no/such/approval-body.json").unwrap_err();
        assert_eq!(err.code, "invalid_body");
        let envelope = err.envelope();
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["error"]["exit"], 2);
    }
}
