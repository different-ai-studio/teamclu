//! `amuxd approval …` — submit a change for approval, and read one request.
//!
//! Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §7
//!
//! A skill names the action and the parameters. The daemon attaches the
//! session and the triggering message; this command never sends them, and
//! there is no approve verb. Output follows the `amuxd app` JSON contract.

use clap::{Args, Subcommand};
use serde_json::{json, Value};

use super::daemon_http::LocalDaemonClient;
use super::envelope::{emit, http_envelope, unreachable, usage, Usage};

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

async fn run_async(action: &ApprovalAction) -> Value {
    match action {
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
    fn show_takes_the_request_id() {
        match parse(&["amuxd", "approval", "show", "req-1"]) {
            ApprovalAction::Show { id } => assert_eq!(id, "req-1"),
            other => panic!("{other:?}"),
        }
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
