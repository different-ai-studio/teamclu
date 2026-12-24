//! `amuxd provider …` — non-interactive LLM provider credentials.
//!
//! Device-level `/v1/providers*` by default (ADR-0017). `--workspace` uses
//! the per-workspace overlay. Custom pi providers are `provider custom …`
//! (`/v1/pi/custom-providers*`). API keys are read from `--api-key-file`
//! (or `-` for stdin), never from argv. Output: the `amuxd app` contract.

use clap::{Args, Subcommand};
use serde_json::{json, Value};

use super::envelope::{call_http, emit, urlencode, usage, workspace_id};

#[derive(Args, Debug)]
pub struct ProviderArgs {
    /// json (default), table, or file:<path>.
    #[arg(
        short = 'o',
        long = "output",
        global = true,
        default_value = "json",
        hide_default_value = true
    )]
    pub output: String,
    /// Act on this workspace's overlay instead of the device-level store.
    #[arg(long, global = true)]
    pub workspace: Option<std::path::PathBuf>,
    #[command(subcommand)]
    pub action: ProviderAction,
}

#[derive(Subcommand, Debug)]
pub enum ProviderAction {
    /// Providers this machine (or workspace) can use.
    ///
    /// Example: amuxd provider ls -o table
    #[command(alias = "list")]
    Ls,
    /// Save a provider API key (and optional base URL / models).
    ///
    /// Example: printf %s "$KEY" | amuxd provider set anthropic --api-key-file -
    Set {
        provider_id: String,
        /// File holding the API key (`-` for stdin).
        #[arg(long)]
        api_key_file: String,
        #[arg(long)]
        base_url: Option<String>,
        #[arg(long)]
        display_name: Option<String>,
        /// Repeatable `model_id` or `model_id:display name`.
        #[arg(long = "model")]
        models: Vec<String>,
    },
    /// Remove a provider's stored credentials.
    ///
    /// Example: amuxd provider rm anthropic --yes
    Rm {
        provider_id: String,
        /// Required: this cannot be undone.
        #[arg(long)]
        yes: bool,
    },
    /// Custom providers in pi's `models.json`.
    #[command(subcommand)]
    Custom(CustomAction),
}

#[derive(Subcommand, Debug)]
pub enum CustomAction {
    /// Custom providers from `models.json`.
    ///
    /// Example: amuxd provider custom ls
    #[command(alias = "list")]
    Ls,
    /// Add or replace one custom provider. The JSON object is the
    /// `models.json` provider entry.
    ///
    /// Example: amuxd provider custom set my-llm --config-file ./provider.json
    Set {
        provider_id: String,
        /// JSON object (`-` for stdin).
        #[arg(long)]
        config_file: String,
    },
    /// Remove one custom provider.
    ///
    /// Example: amuxd provider custom rm my-llm --yes
    Rm {
        provider_id: String,
        #[arg(long)]
        yes: bool,
    },
}

pub fn run(args: ProviderArgs) -> anyhow::Result<i32> {
    let envelope = match dispatch(&args) {
        Ok(e) => e,
        Err(u) => u.envelope(),
    };
    Ok(emit(&args.output, envelope))
}

fn dispatch(args: &ProviderArgs) -> Result<Value, super::envelope::Usage> {
    match &args.action {
        ProviderAction::Ls => list(args.workspace.as_deref()),
        ProviderAction::Set {
            provider_id,
            api_key_file,
            base_url,
            display_name,
            models,
        } => set(
            args.workspace.as_deref(),
            provider_id,
            api_key_file,
            base_url.as_deref(),
            display_name.as_deref(),
            models,
        ),
        ProviderAction::Rm { provider_id, yes } => rm(args.workspace.as_deref(), provider_id, *yes),
        ProviderAction::Custom(CustomAction::Ls) => custom_ls(args.workspace.as_deref()),
        ProviderAction::Custom(CustomAction::Set {
            provider_id,
            config_file,
        }) => custom_set(args.workspace.as_deref(), provider_id, config_file),
        ProviderAction::Custom(CustomAction::Rm { provider_id, yes }) => {
            custom_rm(args.workspace.as_deref(), provider_id, *yes)
        }
    }
}

fn workspace_query(
    workspace: Option<&std::path::Path>,
) -> Result<Option<String>, super::envelope::Usage> {
    if workspace.is_some() {
        Ok(Some(workspace_id(workspace)?))
    } else {
        Ok(None)
    }
}

fn list(workspace: Option<&std::path::Path>) -> Result<Value, super::envelope::Usage> {
    let path = match workspace {
        Some(_) => format!("/v1/workspaces/{}/providers", workspace_id(workspace)?),
        None => "/v1/providers".into(),
    };
    call_http(
        "provider-cli",
        reqwest::Method::GET,
        &path,
        None,
        Some("amuxd provider ls"),
    )
    .map(super::envelope::wrap_ok_list)
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

fn parse_models(raw: &[String]) -> Vec<Value> {
    raw.iter()
        .map(|item| {
            let item = item.trim();
            match item.split_once(':') {
                Some((id, name)) if !id.trim().is_empty() => json!({
                    "model_id": id.trim(),
                    "model_name": name.trim(),
                }),
                _ => json!({ "model_id": item }),
            }
        })
        .filter(|v| v["model_id"].as_str().is_some_and(|s| !s.is_empty()))
        .collect()
}

fn set(
    workspace: Option<&std::path::Path>,
    provider_id: &str,
    api_key_file: &str,
    base_url: Option<&str>,
    display_name: Option<&str>,
    models: &[String],
) -> Result<Value, super::envelope::Usage> {
    let provider_id = provider_id.trim();
    if provider_id.is_empty() {
        return Err(usage(
            "missing_provider",
            "provider id must not be empty",
            Some("amuxd provider set --help"),
        ));
    }
    let api_key = super::envelope::read_text_file(api_key_file, true)?;
    if api_key.is_empty() {
        return Err(usage("missing_secret", "the API key is empty", None));
    }
    let mut body = json!({ "api_key": api_key });
    if let Some(url) = base_url.map(str::trim).filter(|s| !s.is_empty()) {
        body["base_url"] = json!(url);
    }
    if let Some(name) = display_name.map(str::trim).filter(|s| !s.is_empty()) {
        body["display_name"] = json!(name);
    }
    let models = parse_models(models);
    if !models.is_empty() {
        body["models"] = json!(models);
    }
    let path = match workspace {
        Some(_) => format!(
            "/v1/workspaces/{}/providers/{}/auth",
            workspace_id(workspace)?,
            urlencode(provider_id)
        ),
        None => format!("/v1/providers/{}/auth", urlencode(provider_id)),
    };
    call_http(
        "provider-cli",
        reqwest::Method::POST,
        &path,
        Some(body),
        Some("amuxd provider ls"),
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

fn rm(
    workspace: Option<&std::path::Path>,
    provider_id: &str,
    yes: bool,
) -> Result<Value, super::envelope::Usage> {
    if !yes {
        return Err(usage(
            "confirm_required",
            format!("this removes stored credentials for {provider_id}"),
            Some("amuxd provider rm <id> --yes"),
        ));
    }
    let path = match workspace {
        Some(_) => format!(
            "/v1/workspaces/{}/providers/{}/auth",
            workspace_id(workspace)?,
            urlencode(provider_id)
        ),
        None => format!("/v1/providers/{}/auth", urlencode(provider_id)),
    };
    call_http(
        "provider-cli",
        reqwest::Method::DELETE,
        &path,
        None,
        Some("amuxd provider ls"),
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

fn custom_ls(workspace: Option<&std::path::Path>) -> Result<Value, super::envelope::Usage> {
    let path = match workspace_query(workspace)? {
        Some(id) => format!("/v1/pi/custom-providers?workspaceId={}", urlencode(&id)),
        None => "/v1/pi/custom-providers".into(),
    };
    call_http("provider-cli", reqwest::Method::GET, &path, None, None)
        .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

fn custom_set(
    workspace: Option<&std::path::Path>,
    provider_id: &str,
    config_file: &str,
) -> Result<Value, super::envelope::Usage> {
    let provider = Value::Object(super::envelope::read_json_object(config_file)?);
    let mut body = json!({ "provider": provider });
    if let Some(id) = workspace_query(workspace)? {
        body["workspaceId"] = json!(id);
    }
    call_http(
        "provider-cli",
        reqwest::Method::PUT,
        &format!("/v1/pi/custom-providers/{}", urlencode(provider_id)),
        Some(body),
        None,
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

fn custom_rm(
    workspace: Option<&std::path::Path>,
    provider_id: &str,
    yes: bool,
) -> Result<Value, super::envelope::Usage> {
    if !yes {
        return Err(usage(
            "confirm_required",
            format!("this removes custom provider {provider_id}"),
            Some("amuxd provider custom rm <id> --yes"),
        ));
    }
    let path = match workspace_query(workspace)? {
        Some(id) => format!(
            "/v1/pi/custom-providers/{}?workspaceId={}",
            urlencode(provider_id),
            urlencode(&id)
        ),
        None => format!("/v1/pi/custom-providers/{}", urlencode(provider_id)),
    };
    call_http(
        "provider-cli",
        reqwest::Method::DELETE,
        &path,
        None,
        Some("amuxd provider custom ls"),
    )
    .map_err(|e| usage("daemon_unreachable", e.to_string(), Some("amuxd status")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn parse(words: &[&str]) -> ProviderArgs {
        match crate::cli::Cli::try_parse_from(words).unwrap().command {
            crate::cli::Commands::Provider(args) => args,
            _ => unreachable!(),
        }
    }

    #[test]
    fn provider_commands_parse() {
        let ls = parse(&["amuxd", "provider", "ls"]);
        assert!(matches!(ls.action, ProviderAction::Ls));
        let set = parse(&[
            "amuxd",
            "provider",
            "set",
            "anthropic",
            "--api-key-file",
            "-",
            "--model",
            "claude:Claude",
        ]);
        match set.action {
            ProviderAction::Set {
                provider_id,
                api_key_file,
                models,
                ..
            } => {
                assert_eq!(provider_id, "anthropic");
                assert_eq!(api_key_file, "-");
                assert_eq!(models, vec!["claude:Claude"]);
            }
            _ => unreachable!(),
        }
        let custom = parse(&[
            "amuxd",
            "provider",
            "custom",
            "set",
            "my-llm",
            "--config-file",
            "-",
        ]);
        assert!(matches!(
            custom.action,
            ProviderAction::Custom(CustomAction::Set { .. })
        ));
    }

    #[test]
    fn models_split_on_the_first_colon() {
        assert_eq!(
            parse_models(&["claude:Claude 3".into(), "gpt".into()]),
            vec![
                json!({ "model_id": "claude", "model_name": "Claude 3" }),
                json!({ "model_id": "gpt" }),
            ]
        );
    }

    #[test]
    fn rm_without_yes_is_refused_before_the_daemon() {
        let err = rm(None, "anthropic", false).unwrap_err();
        assert_eq!(err.code, "confirm_required");
    }

    #[test]
    fn plaintext_api_key_flag_is_not_accepted() {
        assert!(crate::cli::Cli::try_parse_from([
            "amuxd",
            "provider",
            "set",
            "anthropic",
            "--api-key",
            "sk-secret",
        ])
        .is_err());
    }
}
