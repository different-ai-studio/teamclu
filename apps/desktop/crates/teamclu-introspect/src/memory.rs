//! Team Memory search & propose MCP tools via amuxd `cmd: memory` (#2801 / #2832).

use serde_json::{json, Value};

use crate::daemon_sock;

pub fn tool_definitions() -> [Value; 2] {
    [
        json!({
            "name": "memory_search",
            "description": "Search TeamClu Team Memory for operational conventions, glossary definitions, team ownership/background, past pitfalls, or user preferences not already in <team-core-memory>. When session_id is omitted, daemon-managed agent runtimes inject the current session automatically. Personal memories are only returned in single-human sessions.",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search keywords or question in Chinese or English."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Cloud session UUID. Optional — omit to use the current TeamClu session."
                    },
                    "categories": {
                        "type": "array",
                        "items": {
                            "type": "string",
                            "enum": ["rule", "glossary", "context", "pitfall", "preference"]
                        },
                        "description": "Optional category filter."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 16,
                        "description": "Max hits to return (default 8)."
                    }
                }
            }
        }),
        json!({
            "name": "memory_propose",
            "description": "Propose a reusable Team Memory (or personal memory) candidate for 1-second human confirmation. Call this when the user explicitly asks to remember something (e.g. '记住…'), or clearly corrects a reusable team convention, glossary definition, workflow, or recurring pitfall. Write a self-contained 12-160 char statement with no secrets and no unresolved pronouns (like '刚才那个'). Never call for casual chat or one-time edits. Team-scoped memories always require human confirmation before taking effect.",
            "inputSchema": {
                "type": "object",
                "required": ["content", "category"],
                "properties": {
                    "content": {
                        "type": "string",
                        "description": "Self-contained statement (12-160 chars) readable outside this conversation."
                    },
                    "category": {
                        "type": "string",
                        "enum": ["rule", "glossary", "context", "pitfall", "preference"],
                        "description": "Memory category."
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["team", "personal"],
                        "description": "Defaults to 'team'; use 'personal' for individual-only preferences."
                    },
                    "trigger_source": {
                        "type": "string",
                        "enum": ["explicit", "correction_agent"],
                        "description": "Use 'explicit' when the user asked to remember; 'correction_agent' when extracted from a user correction."
                    },
                    "evidence_quote": {
                        "type": "string",
                        "description": "Short quote from the user's message that motivated this memory."
                    },
                    "confidence": {
                        "type": "number",
                        "minimum": 0,
                        "maximum": 1,
                        "description": "Confidence score (0-1) that this is reusable across future sessions."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Cloud session UUID. Optional — omit to use the current TeamClu session."
                    }
                }
            }
        }),
    ]
}

pub async fn handle(
    sock: &std::path::Path,
    tool_name: &str,
    arguments: &Value,
) -> Result<Value, String> {
    let action = match tool_name {
        "memory_search" => "search",
        "memory_propose" => "propose",
        other => return Err(format!("Unknown memory tool: {other}")),
    };

    let mut payload = arguments.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("cmd".to_string(), json!("memory"));
        obj.insert("action".to_string(), json!(action));
        if action == "search" && obj.get("limit").is_none() {
            obj.insert("limit".to_string(), json!(8));
        }
        if action == "propose"
            && obj.get("trigger_source").is_none()
            && obj.get("triggerSource").is_none()
        {
            obj.insert("trigger_source".to_string(), json!("correction_agent"));
        }
    }

    let raw = daemon_sock::memory_via_daemon(sock.to_path_buf(), payload).await?;
    if raw.get("ok").and_then(Value::as_bool) == Some(false) {
        let code = raw
            .get("errorCode")
            .and_then(Value::as_str)
            .unwrap_or("memory_failed");
        let message = raw
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("memory operation failed");
        return Err(format!("{code}: {message}"));
    }
    Ok(raw.get("result").cloned().unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_names_match_dispatch() {
        let defs = tool_definitions();
        let names: Vec<&str> = defs.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["memory_search", "memory_propose"]);
    }
}
