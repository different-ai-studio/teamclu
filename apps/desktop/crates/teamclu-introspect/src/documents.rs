//! Documents-library search/read via amuxd `cmd: documents`.

use serde_json::{json, Value};

use crate::daemon_sock;

pub fn tool_definitions() -> [Value; 2] {
    [
        json!({
            "name": "document_search",
            "description": "Search the team's documents library (资料库, documents/), not the knowledge vault and not the workspace. Results are limited to directories this user can read. Covers text files and the text inside PDF, Word, Excel and PowerPoint files; cloud-only files are fetched on demand within a size limit. Returns path, title, snippet, sourceRef, and citation. skipped lists files whose text was not searched, or only in part (partly_read), so an empty result with skipped files is not proof of absence. Reason indexing means the file is still being read: say so, and search again in a minute. Files with every term rank first, title hits above body hits; when none has them all, the closest files come back marked partial: true — check those really answer the question. totalMatches says how many matched beyond the ones returned. If nothing matches, tell the user you don't know; do not invent files. After a useful hit, call document_read with its sourceRef before quoting the file.",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "A question or keywords, Chinese or English. Spaces between terms are optional."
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
            "description": "Read a few documents-library files previously returned by document_search. Pass sourceRef values or documents/ paths. Cloud-only files are fetched on demand. PDF and Office files return their extracted text. Files that are too large or have no text (scans, images) are omitted with a reason. Total characters across chunks are hard-capped: a chunk with truncated: true stops early, and calling again with its sourceRef and offset: nextOffset returns the rest. A chunk with incomplete set lacks part of the file, for the reason it gives: do not conclude from it that something is not in the file. Only quote what this tool returns, and cite the document path.",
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
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Continue a truncated chunk: pass its nextOffset with that one sourceRef."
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
