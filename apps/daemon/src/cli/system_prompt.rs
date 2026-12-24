//! `amuxd system-prompt show|set` — the device-wide system prompt
//! (`GET/PUT /v1/system-prompt`). `--file -` reads stdin.

use clap::{Args, Subcommand};
use serde_json::{json, Value};

use super::envelope::{call_http, emit, read_text_file, success, usage};

#[derive(Args, Debug)]
pub struct SystemPromptArgs {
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
    pub action: SystemPromptAction,
}

#[derive(Subcommand, Debug)]
pub enum SystemPromptAction {
    /// The current system prompt (empty when unset).
    ///
    /// Example: amuxd system-prompt show
    Show,
    /// Replace the system prompt. Pass `--file -` to read stdin. An empty
    /// file clears it. Running runtimes pick the change up on next start.
    ///
    /// Example: amuxd system-prompt set --file prompt.md
    Set {
        /// UTF-8 text (`-` for stdin).
        #[arg(long)]
        file: String,
    },
}

pub fn run(args: SystemPromptArgs) -> anyhow::Result<i32> {
    let envelope = match args.action {
        SystemPromptAction::Show => call_http(
            "system-prompt-cli",
            reqwest::Method::GET,
            "/v1/system-prompt",
            None,
            None,
        )?,
        SystemPromptAction::Set { file } => match set(&file) {
            Ok(e) => e,
            Err(u) => u.envelope(),
        },
    };
    Ok(emit(&args.output, envelope))
}

fn set(file: &str) -> Result<Value, super::envelope::Usage> {
    let prompt = read_text_file(file, false)?;
    let envelope = call_http(
        "system-prompt-cli",
        reqwest::Method::PUT,
        "/v1/system-prompt",
        Some(json!({ "prompt": prompt })),
        None,
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))?;
    if envelope["ok"] == true {
        Ok(success(json!({ "saved": true, "bytes": prompt.len() })))
    } else {
        Ok(envelope)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn show_and_set_parse() {
        match crate::cli::Cli::try_parse_from(["amuxd", "system-prompt", "show"])
            .unwrap()
            .command
        {
            crate::cli::Commands::SystemPrompt(args) => {
                assert!(matches!(args.action, SystemPromptAction::Show));
            }
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from(["amuxd", "system-prompt", "set", "--file", "-"])
            .unwrap()
            .command
        {
            crate::cli::Commands::SystemPrompt(args) => match args.action {
                SystemPromptAction::Set { file } => assert_eq!(file, "-"),
                _ => unreachable!(),
            },
            _ => unreachable!(),
        }
    }
}
