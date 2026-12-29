//! What an answer was built from: the team-library pages this turn read.
//!
//! Collected from the tool results themselves, not from what the model says it
//! used — models leave citations out. A search hit is not a source; only a page
//! that was read is. The list goes on the turn-final reply as
//! `metadata.knowledge.sources` and the desktop draws it under the answer.

use serde_json::{json, Map, Value};

use crate::proto::amux;

/// Enough to trace an answer; a turn that reads more is a crawl.
const MAX_SOURCES: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeSource {
    source_ref: String,
    path: String,
    title: String,
    heading: Option<String>,
    content_hash: String,
}

/// `knowledge_read`, or the same tool behind an MCP bridge prefix.
fn is_read_tool(tool_name: &str) -> bool {
    ["knowledge_read", "document_read"].iter().any(|name| {
        tool_name
            .strip_suffix(name)
            .is_some_and(|prefix| !prefix.ends_with(|c: char| c.is_ascii_alphanumeric()))
    })
}

/// Sources in one tool result; empty unless it is a successful library read.
pub fn sources_from_tool_result(tool_name: &str, tr: &amux::AcpToolResult) -> Vec<KnowledgeSource> {
    if !tr.success || !is_read_tool(tool_name) {
        return Vec::new();
    }
    // `summary` is cut for display, so the raw result is the one that parses.
    [&tr.raw_output_json, &tr.summary]
        .into_iter()
        .filter_map(|raw| serde_json::from_str::<Value>(raw).ok())
        .find_map(|value| chunks_in(&value))
        .map(|chunks| chunks.iter().filter_map(source_from_chunk).collect())
        .unwrap_or_default()
}

/// The `chunks` array, wherever the tool transport wrapped it: bare, under
/// `structuredContent` / `result`, or as JSON text in an MCP `content` list.
fn chunks_in(value: &Value) -> Option<Vec<Value>> {
    if let Some(chunks) = value.get("chunks").and_then(Value::as_array) {
        return Some(chunks.clone());
    }
    for key in ["structuredContent", "result", "details"] {
        if let Some(found) = value.get(key).and_then(chunks_in) {
            return Some(found);
        }
    }
    value
        .get("content")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .filter_map(|text| serde_json::from_str::<Value>(text).ok())
        .find_map(|inner| chunks_in(&inner))
}

fn source_from_chunk(chunk: &Value) -> Option<KnowledgeSource> {
    let text = |key: &str| {
        chunk
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let path = text("path")?;
    Some(KnowledgeSource {
        source_ref: text("sourceRef")?,
        title: text("title").unwrap_or_else(|| path.clone()),
        heading: text("heading"),
        content_hash: text("contentHash").unwrap_or_default(),
        path,
    })
}

/// Add without repeating: reading a long page in two parts is one source.
pub fn collect(into: &mut Vec<KnowledgeSource>, found: Vec<KnowledgeSource>) {
    for source in found {
        if into.len() < MAX_SOURCES && !into.iter().any(|s| s.source_ref == source.source_ref) {
            into.push(source);
        }
    }
}

/// Put the sources on a reply's metadata, keeping every key already there.
pub fn stamp(metadata_json: String, sources: Vec<KnowledgeSource>) -> String {
    if sources.is_empty() {
        return metadata_json;
    }
    let mut metadata = match serde_json::from_str::<Value>(&metadata_json) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    };
    let sources: Vec<Value> = sources
        .into_iter()
        .map(|s| {
            json!({
                "sourceRef": s.source_ref,
                "path": s.path,
                "title": s.title,
                "heading": s.heading,
                "contentHash": s.content_hash,
            })
        })
        .collect();
    metadata.insert("knowledge".into(), json!({ "sources": sources }));
    Value::Object(metadata).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(raw: Value, success: bool) -> amux::AcpToolResult {
        amux::AcpToolResult {
            tool_id: "t".into(),
            success,
            summary: "{\"chunks\":[{\"pa…".into(),
            raw_output_json: raw.to_string(),
            content: vec![],
        }
    }

    fn chunk(path: &str) -> Value {
        json!({ "sourceRef": format!("kb:v1:{path}"), "path": path, "title": "T",
                "heading": null, "content": "…", "contentHash": "h" })
    }

    #[test]
    fn reads_chunks_out_of_an_mcp_text_result() {
        let inner = json!({ "chunks": [chunk("a.md")], "omitted": [] }).to_string();
        let raw = json!({ "content": [{ "type": "text", "text": inner }] });
        let got = sources_from_tool_result("knowledge_read", &result(raw.clone(), true));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].path, "a.md");
        assert_eq!(
            sources_from_tool_result("teamclu_document_read", &result(raw.clone(), true)).len(),
            1
        );
        assert!(
            sources_from_tool_result("knowledge_search", &result(raw.clone(), true)).is_empty()
        );
        assert!(sources_from_tool_result("knowledge_read", &result(raw, false)).is_empty());
    }

    #[test]
    fn repeats_collapse_and_existing_metadata_survives() {
        let raw = json!({ "chunks": [chunk("a.md"), chunk("a.md"), chunk("b.md")] });
        let mut sources = Vec::new();
        collect(
            &mut sources,
            sources_from_tool_result("knowledge_read", &result(raw, true)),
        );
        let stamped: Value =
            serde_json::from_str(&stamp(r#"{"turn_status":"failed"}"#.into(), sources)).unwrap();
        assert_eq!(stamped["turn_status"], "failed");
        assert_eq!(stamped["knowledge"]["sources"].as_array().unwrap().len(), 2);
        assert_eq!(stamp(String::new(), Vec::new()), "");
    }
}
