//! Team knowledge vault search/read via amuxd `cmd: knowledge`.

use serde_json::{json, Value};

use crate::daemon_sock;

pub fn tool_definitions() -> [Value; 2] {
    [
        json!({
            "name": "knowledge_search",
            "description": "Search the team's Markdown knowledge vault (not the workspace, not team-documents). Takes a question or keywords; versions, file names and dates such as v1.2 or node.js match as written. Returns path, title, heading, a short snippet, sourceRef, and contentHash. Pages with every term rank first, title hits above body hits; when none has them all, the closest pages come back marked partial: true — check those really answer the question. totalMatches says how many matched beyond the ones returned. If nothing matches, tell the user you don't know; do not invent pages. After a useful hit, call knowledge_read with its sourceRef before quoting the page.",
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
                        "description": "Optional vault-relative prefix, e.g. 40-runbooks/"
                    }
                }
            }
        }),
        json!({
            "name": "knowledge_read",
            "description": "Read a few knowledge-vault pages or heading sections previously returned by knowledge_search. Pass sourceRef values (or vault-relative paths). Total characters across chunks are hard-capped: a chunk with truncated: true stops early, and calling again with its sourceRef and offset: nextOffset returns the rest. Only quote what this tool returns.",
            "inputSchema": {
                "type": "object",
                "required": ["sourceRefs"],
                "properties": {
                    "sourceRefs": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 8,
                        "items": { "type": "string" },
                        "description": "kb:v1:… refs or vault-relative paths from knowledge_search."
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
        "knowledge_search" => "search",
        "knowledge_read" => "read",
        other => return Err(format!("Unknown knowledge tool: {other}")),
    };

    let mut payload = arguments.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("cmd".to_string(), json!("knowledge"));
        obj.insert("action".to_string(), json!(action));
        if action == "search" && obj.get("limit").is_none() {
            obj.insert("limit".to_string(), json!(8));
        }
    }

    let raw = daemon_sock::knowledge_via_daemon(sock.to_path_buf(), payload).await?;
    if raw.get("ok").and_then(Value::as_bool) == Some(false) {
        let code = raw
            .get("errorCode")
            .and_then(Value::as_str)
            .unwrap_or("knowledge_failed");
        let message = raw
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("knowledge operation failed");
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
        assert_eq!(names, ["knowledge_search", "knowledge_read"]);
    }

    #[test]
    fn tool_schemas_cap_search_and_read() {
        let defs = tool_definitions();
        let search = &defs[0]["inputSchema"];
        assert_eq!(search["required"], json!(["query"]));
        assert_eq!(search["properties"]["limit"]["maximum"], 8);
        let read = &defs[1]["inputSchema"];
        assert_eq!(read["required"], json!(["sourceRefs"]));
        assert_eq!(read["properties"]["sourceRefs"]["maxItems"], 8);
        assert_eq!(read["properties"]["maxChars"]["maximum"], 12000);
    }

    #[tokio::test]
    async fn unknown_tool_is_rejected_before_the_daemon() {
        let err = handle(
            std::path::Path::new("/tmp/does-not-matter.sock"),
            "knowledge_write",
            &json!({}),
        )
        .await
        .unwrap_err();
        assert!(err.contains("Unknown knowledge tool"), "{err}");
    }

    #[cfg(unix)]
    fn serve_once(
        sock: &std::path::Path,
        reply: &'static str,
    ) -> std::sync::mpsc::Receiver<String> {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let listener = UnixListener::bind(sock).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            tx.send(line).unwrap();
            let mut stream = stream;
            writeln!(stream, "{reply}").unwrap();
        });
        rx
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn search_defaults_limit_and_forwards_cmd() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("amuxd.sock");
        let rx = serve_once(&sock, r#"{"ok":true,"result":{"results":[]}}"#);
        let result = handle(&sock, "knowledge_search", &json!({ "query": "渠道" }))
            .await
            .unwrap();
        assert_eq!(result["results"], json!([]));
        let sent: Value = serde_json::from_str(rx.recv().unwrap().trim()).unwrap();
        assert_eq!(sent["cmd"], "knowledge");
        assert_eq!(sent["action"], "search");
        assert_eq!(sent["query"], "渠道");
        assert_eq!(sent["limit"], 8);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn search_keeps_an_explicit_limit() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("amuxd.sock");
        let rx = serve_once(&sock, r#"{"ok":true,"result":{"results":[]}}"#);
        handle(
            &sock,
            "knowledge_search",
            &json!({ "query": "渠道", "limit": 3 }),
        )
        .await
        .unwrap();
        let sent: Value = serde_json::from_str(rx.recv().unwrap().trim()).unwrap();
        assert_eq!(sent["limit"], 3);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_forwards_source_refs_and_maps_daemon_errors() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("amuxd.sock");
        let rx = serve_once(
            &sock,
            r#"{"ok":false,"errorCode":"invalid_query","error":"sourceRefs is capped at 8"}"#,
        );
        let err = handle(
            &sock,
            "knowledge_read",
            &json!({ "sourceRefs": ["40-runbooks/a.md"] }),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "invalid_query: sourceRefs is capped at 8");
        let sent: Value = serde_json::from_str(rx.recv().unwrap().trim()).unwrap();
        assert_eq!(sent["action"], "read");
        assert_eq!(sent["sourceRefs"], json!(["40-runbooks/a.md"]));
        assert!(sent.get("limit").is_none());
    }
}
