//! Built-in ACP v1 stdio agent presets and executable resolution.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::config::AcpAgentConfig;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPresetInfo {
    pub id: &'static str,
    pub display_name: &'static str,
    pub default_command: &'static str,
    pub default_args: &'static [&'static str],
    pub login_hint: &'static str,
    pub description: &'static str,
}

pub const ACP_PRESETS: &[AcpPresetInfo] = &[
    AcpPresetInfo {
        id: "antigravity",
        display_name: "Antigravity (agy)",
        default_command: "agy",
        default_args: &["acp", "--stdio", "--dangerously-skip-permissions=false"],
        login_hint: "agy login",
        description: "Google Antigravity CLI native ACP server (Gemini & Claude subscriptions)",
    },
    AcpPresetInfo {
        id: "claude",
        display_name: "Claude Code (ACP)",
        default_command: "claude-agent-acp",
        default_args: &[],
        login_hint: "claude /login",
        description: "Claude Code via @zed-industries/claude-agent-acp stdio adapter",
    },
    AcpPresetInfo {
        id: "codex",
        display_name: "Codex (ACP)",
        default_command: "codex-acp",
        default_args: &[],
        login_hint: "codex login",
        description: "OpenAI Codex via @zed-industries/codex-acp stdio adapter",
    },
    AcpPresetInfo {
        id: "cursor",
        display_name: "Cursor (ACP)",
        default_command: "cursor-agent",
        default_args: &["acp"],
        login_hint: "cursor-agent login",
        description: "Cursor CLI ACP server",
    },
    AcpPresetInfo {
        id: "custom",
        display_name: "Custom ACP",
        default_command: "",
        default_args: &[],
        login_hint: "",
        description: "Any ACP v1 stdio-compatible CLI command and arguments",
    },
];

pub fn find_preset(id: &str) -> Option<&'static AcpPresetInfo> {
    let normalized = id.trim().to_ascii_lowercase();
    let canonical = match normalized.as_str() {
        "agy" => "antigravity",
        "claude-code" | "claude_code" => "claude",
        other => other,
    };
    ACP_PRESETS.iter().find(|p| p.id == canonical)
}

#[derive(Debug, Clone)]
pub struct ResolvedAcpLaunch {
    pub provider_id: String,
    pub provider_name: String,
    pub command: String,
    pub args: Vec<String>,
    pub extra_env: HashMap<String, String>,
    pub login_hint: String,
}

impl ResolvedAcpLaunch {
    pub fn from_config(cfg: &AcpAgentConfig) -> Self {
        let raw_provider = cfg
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("antigravity");
        let preset = find_preset(raw_provider);
        let (provider_id, provider_name, default_cmd, default_args, login_hint) = match preset {
            Some(p) => (
                p.id.to_string(),
                p.display_name.to_string(),
                p.default_command.to_string(),
                p.default_args
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect::<Vec<_>>(),
                p.login_hint.to_string(),
            ),
            None => (
                raw_provider.to_ascii_lowercase(),
                raw_provider.to_string(),
                String::new(),
                Vec::new(),
                String::new(),
            ),
        };

        let command = cfg
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(default_cmd);

        let args = cfg.args.clone().unwrap_or(default_args);
        let extra_env = cfg.env.clone().unwrap_or_default();

        Self {
            provider_id,
            provider_name,
            command,
            args,
            extra_env,
            login_hint,
        }
    }
}

/// Resolve an ACP executable name or path on the current OS (handling Windows
/// `.exe` / `.cmd` / `.bat` PATHEXT lookup).
pub fn resolve_executable(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() || trimmed.contains('/') || trimmed.contains('\\') {
        if candidate.is_file() {
            return Some(candidate.to_path_buf());
        }
        #[cfg(windows)]
        {
            for ext in windows_pathext() {
                let with_ext = PathBuf::from(format!("{trimmed}{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
        return None;
    }

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let direct = dir.join(trimmed);
        if direct.is_file() {
            return Some(direct);
        }
        #[cfg(windows)]
        {
            for ext in windows_pathext() {
                let with_ext = dir.join(format!("{trimmed}{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

#[cfg(windows)]
fn windows_pathext() -> Vec<String> {
    std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect()
}

/// Status payload returned by `/v1/acp/status` when the daemon is running `pi`.
pub fn pi_status_json() -> serde_json::Value {
    let cfg = crate::config::AgentsConfig::load_default();
    let acp_cfg = cfg.acp.unwrap_or_default();
    let resolved = ResolvedAcpLaunch::from_config(&acp_cfg);
    let resolved_path = resolve_executable(&resolved.command);
    serde_json::json!({
        "activeRuntime": "pi",
        "configuredRuntime": cfg.runtime.unwrap_or_else(|| "pi".to_string()),
        "acp": {
            "provider": resolved.provider_id,
            "providerName": resolved.provider_name,
            "command": resolved.command,
            "args": resolved.args,
            "binaryFound": resolved_path.is_some(),
            "resolvedPath": resolved_path.map(|p| p.to_string_lossy().into_owned()),
            "loginHint": resolved.login_hint,
        },
        "presets": ACP_PRESETS,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_antigravity_preset() {
        let launch = ResolvedAcpLaunch::from_config(&AcpAgentConfig::default());
        assert_eq!(launch.provider_id, "antigravity");
        assert_eq!(launch.command, "agy");
        assert_eq!(
            launch.args,
            vec!["acp", "--stdio", "--dangerously-skip-permissions=false"]
        );
    }

    #[test]
    fn overrides_command_and_args_while_keeping_provider() {
        let launch = ResolvedAcpLaunch::from_config(&AcpAgentConfig {
            provider: Some("claude".into()),
            command: Some("npx".into()),
            args: Some(vec!["-y".into(), "@zed-industries/claude-agent-acp".into()]),
            env: None,
        });
        assert_eq!(launch.provider_id, "claude");
        assert_eq!(launch.command, "npx");
        assert_eq!(launch.args, vec!["-y", "@zed-industries/claude-agent-acp"]);
    }

    #[test]
    fn normalizes_agy_alias_to_antigravity() {
        let launch = ResolvedAcpLaunch::from_config(&AcpAgentConfig {
            provider: Some("agy".into()),
            ..Default::default()
        });
        assert_eq!(launch.provider_id, "antigravity");
        assert_eq!(launch.command, "agy");
    }
}
