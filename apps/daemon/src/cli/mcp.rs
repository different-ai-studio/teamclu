//! `amuxd mcp team install|uninstall` — team MCP servers for this daemon's
//! agent actor (`PUT/DELETE /v1/team/mcp-servers/:name/install`).
//!
//! Workspace MCP stays read-only (`amuxd workspace mcp`). This tree does not
//! write a workspace's MCP config.

use clap::{Args, Subcommand};
use serde_json::Value;

use super::envelope::{call_http, emit, urlencode, usage};

#[derive(Args, Debug)]
pub struct McpArgs {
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
    pub action: McpAction,
}

#[derive(Subcommand, Debug)]
pub enum McpAction {
    /// Team MCP servers installed for this daemon's agent.
    #[command(subcommand)]
    Team(TeamMcpAction),
}

#[derive(Subcommand, Debug)]
pub enum TeamMcpAction {
    /// Install a team MCP server for this agent, then refresh the cache.
    ///
    /// Example: amuxd mcp team install github
    Install { name: String },
    /// Uninstall a team MCP server from this agent.
    ///
    /// Example: amuxd mcp team uninstall github
    Uninstall { name: String },
}

pub fn run(args: McpArgs) -> anyhow::Result<i32> {
    let envelope = match args.action {
        McpAction::Team(TeamMcpAction::Install { name }) => team_mcp(&name, true),
        McpAction::Team(TeamMcpAction::Uninstall { name }) => team_mcp(&name, false),
    };
    let envelope = match envelope {
        Ok(e) => e,
        Err(u) => u.envelope(),
    };
    Ok(emit(&args.output, envelope))
}

fn team_mcp(name: &str, install: bool) -> Result<Value, super::envelope::Usage> {
    let name = name.trim();
    if name.is_empty() {
        return Err(usage(
            "missing_name",
            "the MCP server name must not be empty",
            Some("amuxd mcp team install --help"),
        ));
    }
    let method = if install {
        reqwest::Method::PUT
    } else {
        reqwest::Method::DELETE
    };
    call_http(
        "mcp-cli",
        method,
        &format!("/v1/team/mcp-servers/{}/install", urlencode(name)),
        None,
        Some("amuxd workspace mcp"),
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn team_install_and_uninstall_parse() {
        match crate::cli::Cli::try_parse_from(["amuxd", "mcp", "team", "install", "github"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Mcp(args) => match args.action {
                McpAction::Team(TeamMcpAction::Install { name }) => assert_eq!(name, "github"),
                _ => unreachable!(),
            },
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from(["amuxd", "mcp", "team", "uninstall", "github"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Mcp(args) => {
                assert!(matches!(
                    args.action,
                    McpAction::Team(TeamMcpAction::Uninstall { .. })
                ));
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn empty_name_is_refused() {
        assert_eq!(team_mcp("  ", true).unwrap_err().code, "missing_name");
    }
}
