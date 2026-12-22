//! Documents-library search/read via amuxd `cmd: documents`.

use serde_json::{json, Value};

use crate::daemon_sock;

pub fn tool_definitions() -> [Value; 2] {
    [
        json!({
            "name": "document_search",
            "description": "Search the team's documents library (资料库, documents/), not the knowledge vault and not the workspace. Results are limited to directories this user can read. Cloud-only files are fetched on demand when they are small text files. Returns path, title, snippet, sourceRef, and citation. If nothing matches, tell the user you don't know; do not invent files. After a useful hit, call document_read with its sourceRef before quoting the file.",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Free text. Whitespace-separated terms are ANDed."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 8,
                        "description": "Max hits. Defaults to 8."
                    },
                    "pathPrefix": {
                        "type": "string",
                        "description": "Optional documents folder, e.g. handbook/ or documents/handbook/."
                    }
                }
            }
        }),
        json!({
            "name": "document_read",
            "description": "Read a few documents-library files previously returned by document_search. Pass sourceRef values or documents/ paths. Cloud-only files are fetched on demand. Oversized and binary files are omitted. Total characters across chunks are hard-capped. Only quote what this tool returns, and cite the document path.",
            "inputSchema": {
                "type": "object",
                "required": ["sourceRefs"],
                "properties": {
                    "sourceRefs": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 8,
                        "items": { "type": "string" },
                        "description": "doc:v1:… refs or documents/ paths from document_search."
                    },
                    "maxChars": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 12000,
                        "description": "Hard cap across all chunks. Defaults to 8000."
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
        "document_search" => "search",
        "document_read" => "read",
        other => return Err(format!("Unknown documents tool: {other}")),
    };

    let mut payload = arguments.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("cmd".to_string(), json!("documents"));
        obj.insert("action".to_string(), json!(action));
        if action == "search" && obj.get("limit").is_none() {
            obj.insert("limit".to_string(), json!(8));
        }
    }

    let raw = daemon_sock::documents_via_daemon(sock.to_path_buf(), payload).await?;
    if raw.get("ok").and_then(Value::as_bool) == Some(false) {
        let code = raw
            .get("errorCode")
            .and_then(Value::as_str)
            .unwrap_or("documents_failed");
        let message = raw
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("documents operation failed");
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
        assert_eq!(names, ["document_search", "document_read"]);
    }
}
