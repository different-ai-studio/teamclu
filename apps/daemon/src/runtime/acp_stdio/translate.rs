//! Pure ACP v1 JSON-RPC wire payload → `amux::AcpEvent` translation.

use std::collections::HashMap;
use std::path::Path;

use tracing::warn;

use crate::proto::amux;
use crate::runtime::pi_rpc::translate::{
    aborted_turn_error, status_change, truncate_tool_summary, PROVIDER_ERROR_MESSAGE,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpPermissionOptionSpec {
    pub option_id: String,
    pub kind: String,
    pub name: String,
}

#[derive(Debug, Default)]
pub struct AcpTranslateState {
    tool_titles: HashMap<String, String>,
    tool_kinds: HashMap<String, String>,
}

impl AcpTranslateState {
    pub fn reset_turn(&mut self) {
        self.tool_titles.clear();
        self.tool_kinds.clear();
    }
}

/// Format an ACP backend session id namespaced by provider so switching
/// providers or switching back to `pi` never attempts cross-agent resume.
pub fn format_acp_session_id(provider_id: &str, raw_session_id: &str) -> String {
    format!("acp:{provider_id}:{raw_session_id}")
}

/// Extract the raw ACP session id only if it belongs to `provider_id`.
pub fn parse_acp_session_id<'a>(provider_id: &str, acp_session_id: &'a str) -> Option<&'a str> {
    let prefix = format!("acp:{provider_id}:");
    acp_session_id
        .strip_prefix(&prefix)
        .filter(|s| !s.is_empty())
}

/// Prefix a raw ACP model id with `<provider_id>/` when not already namespaced.
pub fn qualify_model_id(provider_id: &str, raw_model_id: &str) -> String {
    let trimmed = raw_model_id.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let prefix = format!("{provider_id}/");
    if trimmed.starts_with(&prefix) {
        trimmed.to_string()
    } else {
        format!("{prefix}{trimmed}")
    }
}

/// Strip `<provider_id>/` prefix before sending a model id to the ACP server.
pub fn strip_provider_prefix<'a>(provider_id: &str, model_id: &'a str) -> &'a str {
    let trimmed = model_id.trim();
    let prefix = format!("{provider_id}/");
    trimmed.strip_prefix(&prefix).unwrap_or(trimmed)
}

/// Extract `(available_models, current_model)` from a `session/new` or
/// `session/load` JSON-RPC result.
///
/// Supports both the `models: { availableModels, currentModelId }` shape (used
/// by Antigravity and ACP v1) and the newer `configOptions` `category == "model"`
/// fallback.
pub fn parse_models_from_session_response(
    provider_id: &str,
    provider_name: &str,
    result: &serde_json::Value,
) -> (Vec<amux::ModelInfo>, Option<String>) {
    let mut models = Vec::new();
    let mut current: Option<String> = None;

    if let Some(models_obj) = result.get("models").and_then(|v| v.as_object()) {
        if let Some(arr) = models_obj.get("availableModels").and_then(|v| v.as_array()) {
            for item in arr {
                let raw_id = item
                    .get("modelId")
                    .or_else(|| item.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if raw_id.is_empty() {
                    continue;
                }
                let display_name = item
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(raw_id)
                    .to_string();
                models.push(amux::ModelInfo {
                    id: qualify_model_id(provider_id, raw_id),
                    display_name,
                    provider_name: provider_name.to_string(),
                });
            }
        }
        current = models_obj
            .get("currentModelId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|id| qualify_model_id(provider_id, id));
    }

    if models.is_empty() {
        if let Some(config_opts) = result.get("configOptions").and_then(|v| v.as_array()) {
            for opt in config_opts {
                let is_model = opt.get("category").and_then(|v| v.as_str()) == Some("model")
                    || opt.get("id").and_then(|v| v.as_str()) == Some("model");
                if !is_model {
                    continue;
                }
                if let Some(options) = opt.get("options").and_then(|v| v.as_array()) {
                    for item in options {
                        let raw_id = item
                            .get("value")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        if raw_id.is_empty() {
                            continue;
                        }
                        let display_name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or(raw_id)
                            .to_string();
                        models.push(amux::ModelInfo {
                            id: qualify_model_id(provider_id, raw_id),
                            display_name,
                            provider_name: provider_name.to_string(),
                        });
                    }
                }
                if current.is_none() {
                    current = opt
                        .get("currentValue")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|id| qualify_model_id(provider_id, id));
                }
                break;
            }
        }
    }

    (models, current)
}

/// Extract text from an ACP content object or array of content blocks.
fn extract_content_text(content: Option<&serde_json::Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.to_string();
    }
    if let Some(obj) = val.as_object() {
        if let Some(text) = obj.get("text").and_then(|v| v.as_str()) {
            return text.to_string();
        }
        if let Some(inner) = obj.get("content") {
            return extract_content_text(Some(inner));
        }
        return String::new();
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            let t = extract_content_text(Some(item));
            if !t.is_empty() {
                parts.push(t);
            }
        }
        return parts.join("\n");
    }
    String::new()
}

fn translate_tool_contents(val: Option<&serde_json::Value>) -> Vec<amux::AcpToolCallContent> {
    let Some(arr) = val.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let kind = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "diff" => {
                let path = obj
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let old_text = obj
                    .get("oldText")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                let new_text = obj
                    .get("newText")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                out.push(amux::AcpToolCallContent {
                    payload: Some(amux::acp_tool_call_content::Payload::Diff(
                        amux::AcpToolCallDiff {
                            path,
                            old_text,
                            new_text,
                        },
                    )),
                });
            }
            "terminal" => {
                if let Some(tid) = obj.get("terminalId").and_then(|v| v.as_str()) {
                    out.push(amux::AcpToolCallContent {
                        payload: Some(amux::acp_tool_call_content::Payload::Terminal(
                            amux::AcpToolCallTerminal {
                                terminal_id: tid.to_string(),
                            },
                        )),
                    });
                }
            }
            "content" => {
                let text = extract_content_text(obj.get("content"));
                if !text.is_empty() {
                    out.push(amux::AcpToolCallContent {
                        payload: Some(amux::acp_tool_call_content::Payload::Text(
                            amux::AcpToolCallTextContent { text },
                        )),
                    });
                }
            }
            _ => {
                let text = extract_content_text(Some(item));
                if !text.is_empty() {
                    out.push(amux::AcpToolCallContent {
                        payload: Some(amux::acp_tool_call_content::Payload::Text(
                            amux::AcpToolCallTextContent { text },
                        )),
                    });
                }
            }
        }
    }
    out
}

fn translate_locations(val: Option<&serde_json::Value>) -> Vec<amux::AcpToolCallLocation> {
    let Some(arr) = val.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let path = item.get("path")?.as_str()?.to_string();
            let line = item
                .get("line")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok());
            Some(amux::AcpToolCallLocation { path, line })
        })
        .collect()
}

fn raw_input_params_map(raw: Option<&serde_json::Value>) -> HashMap<String, String> {
    let mut params = HashMap::new();
    if let Some(obj) = raw.and_then(|v| v.as_object()) {
        for (k, v) in obj {
            let s = match v {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Null => continue,
                other => other.to_string(),
            };
            params.insert(k.clone(), s);
        }
    }
    params
}

/// Translate one `session/update` `params.update` payload into `amux::AcpEvent`s.
pub fn translate_session_update(
    update: &serde_json::Value,
    state: &mut AcpTranslateState,
) -> Vec<amux::AcpEvent> {
    let kind = update
        .get("sessionUpdate")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match kind {
        "agent_message_chunk" => {
            let text = extract_content_text(update.get("content"));
            if text.is_empty() {
                return Vec::new();
            }
            vec![amux::AcpEvent {
                event: Some(amux::acp_event::Event::Output(amux::AcpOutput {
                    text,
                    is_complete: false,
                })),
                model: String::new(),
            }]
        }
        "agent_thought_chunk" => {
            let text = extract_content_text(update.get("content"));
            if text.is_empty() {
                return Vec::new();
            }
            vec![amux::AcpEvent {
                event: Some(amux::acp_event::Event::Thinking(amux::AcpThinking { text })),
                model: String::new(),
            }]
        }
        "tool_call" => {
            let tool_id = update
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tool_name = update
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_string();
            let tool_kind = update
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("other")
                .to_string();
            let status = update
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("pending")
                .to_string();
            if !tool_id.is_empty() {
                state.tool_titles.insert(tool_id.clone(), tool_name.clone());
                state.tool_kinds.insert(tool_id.clone(), tool_kind.clone());
            }
            let raw_input = update.get("rawInput");
            let raw_input_json = raw_input
                .filter(|v| !v.is_null())
                .map(|v| v.to_string())
                .unwrap_or_default();
            let raw_output_json = update
                .get("rawOutput")
                .filter(|v| !v.is_null())
                .map(|v| v.to_string())
                .unwrap_or_default();
            vec![amux::AcpEvent {
                event: Some(amux::acp_event::Event::ToolUse(amux::AcpToolUse {
                    tool_id,
                    tool_name,
                    description: String::new(),
                    params: raw_input_params_map(raw_input),
                    tool_kind,
                    raw_input_json,
                    content: translate_tool_contents(update.get("content")),
                    locations: translate_locations(update.get("locations")),
                    status,
                    raw_output_json,
                })),
                model: String::new(),
            }]
        }
        "tool_call_update" => {
            let tool_id = update
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let status = update.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(title) = update.get("title").and_then(|v| v.as_str()) {
                if !title.is_empty() && !tool_id.is_empty() {
                    state.tool_titles.insert(tool_id.clone(), title.to_string());
                }
            }
            if let Some(k) = update.get("kind").and_then(|v| v.as_str()) {
                if !k.is_empty() && !tool_id.is_empty() {
                    state.tool_kinds.insert(tool_id.clone(), k.to_string());
                }
            }

            let content = translate_tool_contents(update.get("content"));
            let raw_output = update.get("rawOutput");
            let raw_output_json = raw_output
                .filter(|v| !v.is_null())
                .map(|v| v.to_string())
                .unwrap_or_default();

            if status == "completed" || status == "failed" {
                let text_summary = extract_content_text(update.get("content"));
                let summary = if !text_summary.is_empty() {
                    truncate_tool_summary(text_summary)
                } else if !raw_output_json.is_empty() {
                    truncate_tool_summary(raw_output_json.clone())
                } else {
                    String::new()
                };
                vec![amux::AcpEvent {
                    event: Some(amux::acp_event::Event::ToolResult(amux::AcpToolResult {
                        tool_id,
                        success: status == "completed",
                        summary,
                        raw_output_json,
                        content,
                    })),
                    model: String::new(),
                }]
            } else {
                let tool_name = update
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| state.tool_titles.get(&tool_id).cloned())
                    .unwrap_or_else(|| "tool".to_string());
                let tool_kind = update
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| state.tool_kinds.get(&tool_id).cloned())
                    .unwrap_or_else(|| "other".to_string());
                let raw_input = update.get("rawInput");
                let raw_input_json = raw_input
                    .filter(|v| !v.is_null())
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                vec![amux::AcpEvent {
                    event: Some(amux::acp_event::Event::ToolUse(amux::AcpToolUse {
                        tool_id,
                        tool_name,
                        description: String::new(),
                        params: raw_input_params_map(raw_input),
                        tool_kind,
                        raw_input_json,
                        content,
                        locations: translate_locations(update.get("locations")),
                        status: if status.is_empty() {
                            "in_progress".to_string()
                        } else {
                            status.to_string()
                        },
                        raw_output_json,
                    })),
                    model: String::new(),
                }]
            }
        }
        "plan" => {
            let entries = update
                .get("entries")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|e| {
                            let content = e.get("content")?.as_str()?.to_string();
                            Some(amux::AcpPlanEntry {
                                content,
                                priority: e
                                    .get("priority")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("medium")
                                    .to_string(),
                                status: e
                                    .get("status")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("pending")
                                    .to_string(),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            vec![amux::AcpEvent {
                event: Some(amux::acp_event::Event::PlanUpdate(amux::AcpPlanUpdate {
                    entries,
                })),
                model: String::new(),
            }]
        }
        "available_commands_update" => {
            let commands = parse_available_commands(update.get("availableCommands"));
            vec![amux::AcpEvent {
                event: Some(amux::acp_event::Event::AvailableCommands(
                    amux::AcpAvailableCommands { commands },
                )),
                model: String::new(),
            }]
        }
        _ => Vec::new(),
    }
}

pub fn parse_available_commands(val: Option<&serde_json::Value>) -> Vec<amux::AcpAvailableCommand> {
    let Some(arr) = val.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|c| {
            let name = c.get("name")?.as_str()?.trim();
            if name.is_empty() {
                return None;
            }
            let description = c
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input_hint = c
                .pointer("/input/hint")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            Some(amux::AcpAvailableCommand {
                name: name.to_string(),
                description,
                input_hint,
            })
        })
        .collect()
}

/// Translate an ACP `session/request_permission` request into a TeamClu
/// `AcpPermissionRequest` plus the raw option specs for resolving the reply.
pub fn translate_permission_request(
    request_id: &str,
    params: &serde_json::Value,
    requester_actor_id: Option<&str>,
) -> (amux::AcpPermissionRequest, Vec<AcpPermissionOptionSpec>) {
    let tool_call = params.get("toolCall");
    let tool_name = tool_call
        .and_then(|t| t.get("title").or_else(|| t.get("kind")))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("tool")
        .to_string();

    let raw_input = tool_call.and_then(|t| t.get("rawInput"));
    let mut param_map = raw_input_params_map(raw_input);
    if let Some(requester) = requester_actor_id.filter(|s| !s.is_empty()) {
        param_map.insert("requester_actor_id".to_string(), requester.to_string());
    }
    let description = raw_input
        .filter(|v| !v.is_null())
        .map(|v| serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string()))
        .unwrap_or_default();

    let mut specs = Vec::new();
    let mut proto_options = Vec::new();
    if let Some(opts) = params.get("options").and_then(|v| v.as_array()) {
        for opt in opts {
            let Some(option_id) = opt
                .get("optionId")
                .or_else(|| opt.get("id"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let kind = opt
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("allow_once")
                .to_string();
            let name = opt
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(option_id)
                .to_string();
            specs.push(AcpPermissionOptionSpec {
                option_id: option_id.to_string(),
                kind: kind.clone(),
                name: name.clone(),
            });
            proto_options.push(amux::AcpPermissionOption {
                option_id: option_id.to_string(),
                kind,
                name,
            });
        }
    }

    (
        amux::AcpPermissionRequest {
            request_id: request_id.to_string(),
            tool_name,
            description,
            params: param_map,
            options: proto_options,
        },
        specs,
    )
}

/// Choose the ACP `optionId` that satisfies a TeamClu permission resolution.
pub fn choose_permission_option_id(
    options: &[AcpPermissionOptionSpec],
    granted: bool,
    requested_option_id: Option<&str>,
) -> Option<String> {
    let requested = requested_option_id.map(str::trim).filter(|s| !s.is_empty());
    if let Some(req) = requested {
        if let Some(exact) = options.iter().find(|o| o.option_id == req) {
            return Some(exact.option_id.clone());
        }
    }

    if granted {
        if requested == Some("always") {
            if let Some(opt) = options.iter().find(|o| o.kind == "allow_always") {
                return Some(opt.option_id.clone());
            }
        }
        options
            .iter()
            .find(|o| o.kind == "allow_once")
            .or_else(|| options.iter().find(|o| o.kind.starts_with("allow")))
            .map(|o| o.option_id.clone())
    } else {
        options
            .iter()
            .find(|o| o.kind == "reject_once")
            .or_else(|| options.iter().find(|o| o.kind.starts_with("reject")))
            .map(|o| o.option_id.clone())
    }
}

/// Build the JSON-RPC `result` object for a `session/request_permission` reply.
pub fn permission_reply_result(
    options: &[AcpPermissionOptionSpec],
    granted: bool,
    requested_option_id: Option<&str>,
) -> serde_json::Value {
    match choose_permission_option_id(options, granted, requested_option_id) {
        Some(option_id) => serde_json::json!({
            "outcome": {
                "outcome": "selected",
                "optionId": option_id,
            }
        }),
        None => serde_json::json!({
            "outcome": {
                "outcome": "cancelled",
            }
        }),
    }
}

/// Translate the outcome of `session/prompt` into an optional terminal error
/// event before closing the turn (`Active → Idle`).
pub fn translate_prompt_outcome(
    outcome: Result<&serde_json::Value, &str>,
    user_cancel_requested: bool,
) -> Option<amux::AcpEvent> {
    if user_cancel_requested {
        return Some(aborted_turn_error("Aborted"));
    }
    match outcome {
        Ok(resp) => {
            let stop_reason = resp
                .get("stopReason")
                .and_then(|v| v.as_str())
                .unwrap_or("end_turn");
            match stop_reason {
                "cancelled" => Some(aborted_turn_error("Aborted")),
                _ => None,
            }
        }
        Err(err) => Some(amux::AcpEvent {
            event: Some(amux::acp_event::Event::Error(amux::AcpError {
                message: PROVIDER_ERROR_MESSAGE.to_string(),
                details: err.to_string(),
            })),
            model: String::new(),
        }),
    }
}

pub fn turn_open_event() -> amux::AcpEvent {
    status_change(amux::AgentStatus::Idle, amux::AgentStatus::Active)
}

pub fn turn_close_event() -> amux::AcpEvent {
    status_change(amux::AgentStatus::Active, amux::AgentStatus::Idle)
}

/// Convert TeamClu's merged device + team + workspace MCP map into the ACP v1
/// `mcpServers` array passed to `session/new` / `session/load`.
pub fn build_acp_mcp_servers(
    worktree: &Path,
    supports_http: bool,
    process_env: &HashMap<String, String>,
) -> Vec<serde_json::Value> {
    let merged = crate::config::team_mcp::load_merged_mcp_lossy(worktree);
    let mut out = Vec::new();
    for (name, cfg) in merged {
        if name == "amuxd-remote-tools" {
            continue;
        }
        let Ok(value) = serde_json::to_value(&cfg) else {
            continue;
        };
        let Some(obj) = value.as_object() else {
            continue;
        };
        if obj.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        if obj.get("type").and_then(|v| v.as_str()) == Some("remote") {
            if !supports_http {
                continue;
            }
            let url = obj
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if url.is_empty() {
                continue;
            }
            let headers = obj
                .get("headers")
                .and_then(|v| v.as_object())
                .map(|map| {
                    map.iter()
                        .filter_map(|(k, v)| {
                            let val = interpolate_env(v.as_str()?, process_env);
                            Some(serde_json::json!({ "name": k, "value": val }))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            out.push(serde_json::json!({
                "type": "http",
                "name": name,
                "url": url,
                "headers": headers,
            }));
            continue;
        }

        let Some(cmd_arr) = obj.get("command").and_then(|v| v.as_array()) else {
            continue;
        };
        let strings: Vec<String> = cmd_arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        let Some((command, args)) = strings.split_first() else {
            continue;
        };
        if (command.contains('/') || command.contains('\\')) && !Path::new(command).exists() {
            warn!(
                server = %name,
                command = %command,
                "MCP server binary missing on disk; skipping for ACP session"
            );
            continue;
        }
        let env_list = obj
            .get("environment")
            .and_then(|v| v.as_object())
            .map(|map| {
                map.iter()
                    .filter_map(|(k, v)| {
                        let val = interpolate_env(v.as_str()?, process_env);
                        Some(serde_json::json!({ "name": k, "value": val }))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        out.push(serde_json::json!({
            "name": name,
            "command": command,
            "args": args,
            "env": env_list,
        }));
    }
    out
}

fn interpolate_env(raw: &str, extra_env: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            if let Some(end) = raw[i + 2..].find('}') {
                let var_name = &raw[i + 2..i + 2 + end];
                let val = extra_env
                    .get(var_name)
                    .cloned()
                    .or_else(|| std::env::var(var_name).ok())
                    .unwrap_or_default();
                out.push_str(&val);
                i += 2 + end + 1;
                continue;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_namespacing_prevents_cross_provider_resume() {
        let id = format_acp_session_id("antigravity", "uuid-1");
        assert_eq!(id, "acp:antigravity:uuid-1");
        assert_eq!(parse_acp_session_id("antigravity", &id), Some("uuid-1"));
        assert_eq!(parse_acp_session_id("claude", &id), None);
        assert_eq!(parse_acp_session_id("antigravity", "pi:/tmp/s.jsonl"), None);
    }

    #[test]
    fn parses_models_from_agy_session_new_response() {
        let resp = serde_json::json!({
            "sessionId": "abc",
            "models": {
                "availableModels": [
                    { "modelId": "gemini-4-neon-high", "name": "Gemini Neon (High)" },
                    { "modelId": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)" }
                ],
                "currentModelId": "gemini-4-neon-high"
            }
        });
        let (models, current) =
            parse_models_from_session_response("antigravity", "Antigravity (agy)", &resp);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "antigravity/gemini-4-neon-high");
        assert_eq!(models[0].display_name, "Gemini Neon (High)");
        assert_eq!(current.as_deref(), Some("antigravity/gemini-4-neon-high"));
        assert_eq!(
            strip_provider_prefix("antigravity", "antigravity/gemini-4-neon-high"),
            "gemini-4-neon-high"
        );
    }

    #[test]
    fn parses_models_from_config_options_fallback() {
        let resp = serde_json::json!({
            "sessionId": "abc",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "currentValue": "sonnet-4",
                    "options": [
                        { "value": "sonnet-4", "name": "Claude Sonnet 4" }
                    ]
                }
            ]
        });
        let (models, current) =
            parse_models_from_session_response("claude", "Claude Code (ACP)", &resp);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "claude/sonnet-4");
        assert_eq!(current.as_deref(), Some("claude/sonnet-4"));
    }

    #[test]
    fn translates_streaming_chunks_tools_and_plan() {
        let mut state = AcpTranslateState::default();

        let msg = translate_session_update(
            &serde_json::json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Hello" }
            }),
            &mut state,
        );
        assert_eq!(msg.len(), 1);
        match &msg[0].event {
            Some(amux::acp_event::Event::Output(o)) => assert_eq!(o.text, "Hello"),
            other => panic!("unexpected: {other:?}"),
        }

        let thought = translate_session_update(
            &serde_json::json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "Thinking..." }
            }),
            &mut state,
        );
        assert!(matches!(
            &thought[0].event,
            Some(amux::acp_event::Event::Thinking(t)) if t.text == "Thinking..."
        ));

        let tc = translate_session_update(
            &serde_json::json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-1",
                "title": "Read file",
                "kind": "read",
                "status": "in_progress",
                "rawInput": { "path": "Cargo.toml" }
            }),
            &mut state,
        );
        assert!(matches!(
            &tc[0].event,
            Some(amux::acp_event::Event::ToolUse(tu))
                if tu.tool_id == "tc-1" && tu.tool_kind == "read"
        ));

        let done = translate_session_update(
            &serde_json::json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-1",
                "status": "completed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "ok" } }]
            }),
            &mut state,
        );
        assert!(matches!(
            &done[0].event,
            Some(amux::acp_event::Event::ToolResult(tr))
                if tr.tool_id == "tc-1" && tr.success && tr.summary == "ok"
        ));
    }

    #[test]
    fn permission_option_selection_handles_once_always_and_reject() {
        let opts = vec![
            AcpPermissionOptionSpec {
                option_id: "allow-1".into(),
                kind: "allow_once".into(),
                name: "Allow once".into(),
            },
            AcpPermissionOptionSpec {
                option_id: "allow-all".into(),
                kind: "allow_always".into(),
                name: "Always allow".into(),
            },
            AcpPermissionOptionSpec {
                option_id: "deny-1".into(),
                kind: "reject_once".into(),
                name: "Deny".into(),
            },
        ];
        assert_eq!(
            choose_permission_option_id(&opts, true, None).as_deref(),
            Some("allow-1")
        );
        assert_eq!(
            choose_permission_option_id(&opts, true, Some("always")).as_deref(),
            Some("allow-all")
        );
        assert_eq!(
            choose_permission_option_id(&opts, true, Some("allow-all")).as_deref(),
            Some("allow-all")
        );
        assert_eq!(
            choose_permission_option_id(&opts, false, None).as_deref(),
            Some("deny-1")
        );
    }
}
