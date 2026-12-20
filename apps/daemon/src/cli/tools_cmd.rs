//! `amuxd tools connector …` — install, probe, remove and log in capability-pack
//! CLIs through `/v1/tools/connectors/*`.
//!
//! The catalog lives in the Cloud API; the daemon route wants the locked spec
//! (`connectorKey`, `npmPackage`, `lockedVersion`, …). Pass that object with
//! `--config-file` (`-` for stdin). Output: the `amuxd app` contract.

use std::time::{Duration, Instant};

use clap::{Args, Subcommand};
use serde_json::{json, Value};

use super::daemon_http::LocalDaemonClient;
use super::envelope::{call_http, emit, http_envelope, read_json_object, usage};

#[derive(Args, Debug)]
pub struct ToolsArgs {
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
    pub action: ToolsAction,
}

#[derive(Subcommand, Debug)]
pub enum ToolsAction {
    /// Capability-pack connectors on this machine.
    #[command(subcommand)]
    Connector(ConnectorAction),
}

#[derive(Subcommand, Debug)]
pub enum ConnectorAction {
    /// Install the locked npm package for a connector.
    ///
    /// Example: amuxd tools connector install --config-file ./connector.json
    Install {
        /// Connector spec JSON (`-` for stdin).
        #[arg(long)]
        config_file: String,
    },
    /// Whether the connector is installed, too old, logged out, or usable.
    ///
    /// Example: amuxd tools connector status --config-file ./connector.json
    Status {
        #[arg(long)]
        config_file: String,
    },
    /// Remove an installed connector.
    ///
    /// Example: amuxd tools connector rm wecom-cli --yes
    Rm {
        connector_key: String,
        #[arg(long)]
        yes: bool,
    },
    /// Start a connector login and wait until it finishes (or `--no-wait`).
    ///
    /// Example: amuxd tools connector login --config-file ./connector.json
    Login {
        #[arg(long)]
        config_file: String,
        /// Return the login id immediately instead of waiting.
        #[arg(long)]
        no_wait: bool,
    },
}

pub fn run(args: ToolsArgs) -> anyhow::Result<i32> {
    let envelope = match args.action {
        ToolsAction::Connector(action) => match dispatch(action) {
            Ok(e) => e,
            Err(u) => u.envelope(),
        },
    };
    Ok(emit(&args.output, envelope))
}

fn spec_body(config_file: &str) -> Result<Value, super::envelope::Usage> {
    Ok(Value::Object(read_json_object(config_file)?))
}

fn dispatch(action: ConnectorAction) -> Result<Value, super::envelope::Usage> {
    match action {
        ConnectorAction::Install { config_file } => call_http(
            "tools-cli",
            reqwest::Method::POST,
            "/v1/tools/connectors/install",
            Some(spec_body(&config_file)?),
            None,
        )
        .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status"))),
        ConnectorAction::Status { config_file } => call_http(
            "tools-cli",
            reqwest::Method::POST,
            "/v1/tools/connectors/status",
            Some(spec_body(&config_file)?),
            None,
        )
        .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status"))),
        ConnectorAction::Rm { connector_key, yes } => {
            if !yes {
                return Err(usage(
                    "confirm_required",
                    format!("this removes connector {connector_key}"),
                    Some("amuxd tools connector rm <key> --yes"),
                ));
            }
            call_http(
                "tools-cli",
                reqwest::Method::POST,
                "/v1/tools/connectors/remove",
                Some(json!({ "connectorKey": connector_key })),
                None,
            )
            .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
        }
        ConnectorAction::Login {
            config_file,
            no_wait,
        } => login(&config_file, no_wait),
    }
}

fn login(config_file: &str, no_wait: bool) -> Result<Value, super::envelope::Usage> {
    let body = spec_body(config_file)?;
    let started = call_http(
        "tools-cli",
        reqwest::Method::POST,
        "/v1/tools/connectors/login",
        Some(body),
        None,
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))?;
    if started["ok"] != true || no_wait {
        return Ok(started);
    }
    let Some(id) = started["data"]["id"].as_str().map(str::to_owned) else {
        return Ok(started);
    };
    let rt = tokio::runtime::Runtime::new()
        .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))?;
    Ok(rt.block_on(async {
        let daemon = match LocalDaemonClient::connect("tools-cli").await {
            Ok(d) => d,
            Err(e) => return super::envelope::unreachable(e),
        };
        let deadline = Instant::now() + Duration::from_secs(600);
        loop {
            let outcome = daemon
                .send(
                    reqwest::Method::GET,
                    &format!("/v1/tools/connectors/login/{id}"),
                    None,
                )
                .await;
            let envelope = http_envelope(outcome, None);
            if envelope["ok"] != true {
                return envelope;
            }
            let state = envelope["data"]["state"].as_str().unwrap_or("");
            if state != "running" {
                return envelope;
            }
            if Instant::now() >= deadline {
                return envelope;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn connector_commands_parse() {
        match crate::cli::Cli::try_parse_from([
            "amuxd",
            "tools",
            "connector",
            "install",
            "--config-file",
            "-",
        ])
        .unwrap()
        .command
        {
            crate::cli::Commands::Tools(args) => match args.action {
                ToolsAction::Connector(ConnectorAction::Install { config_file }) => {
                    assert_eq!(config_file, "-");
                }
                _ => unreachable!(),
            },
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from([
            "amuxd",
            "tools",
            "connector",
            "rm",
            "wecom-cli",
            "--yes",
        ])
        .unwrap()
        .command
        {
            crate::cli::Commands::Tools(args) => match args.action {
                ToolsAction::Connector(ConnectorAction::Rm { connector_key, yes }) => {
                    assert_eq!(connector_key, "wecom-cli");
                    assert!(yes);
                }
                _ => unreachable!(),
            },
            _ => unreachable!(),
        }
    }

    #[test]
    fn rm_without_yes_is_refused() {
        let err = dispatch(ConnectorAction::Rm {
            connector_key: "wecom-cli".into(),
            yes: false,
        })
        .unwrap_err();
        assert_eq!(err.code, "confirm_required");
    }
}
