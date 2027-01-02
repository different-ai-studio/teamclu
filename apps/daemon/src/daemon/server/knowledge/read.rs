//! Read a handful of vault pages (or heading sections) for the agent.
//!
//! Path-locked to the vault. No index. `maxChars` is a hard budget across all
//! returned chunks so a single tool call cannot dump the vault into context.
//! A chunk cut by that budget says so (`truncated`) and carries `nextOffset`;
//! pass it back as `offset` to read on.

use serde_json::{json, Value};

use super::source_ref::{
    decode_source_ref, encode_source_ref, extract_section, page_title, without_bom, SourceRef,
};
use super::{err, ok, read_offset, resolve_in_vault, str_field, text_match};

const DEFAULT_MAX_CHARS: usize = 8000;
const HARD_MAX_CHARS: usize = 12_000;
const MAX_REFS: usize = 8;

pub(super) fn read(root: &std::path::Path, payload: &Value) -> String {
    let refs = collect_refs(payload);
    if refs.is_empty() {
        return err(
            "invalid_query",
            "sourceRefs is required (1–8 paths or kb:v1: refs)",
        );
    }
    if refs.len() > MAX_REFS {
        return err("invalid_query", "sourceRefs is capped at 8");
    }
    let max_chars = payload
        .get("maxChars")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_CHARS)
        .clamp(1, HARD_MAX_CHARS);

    let offset = match read_offset(payload, refs.len()) {
        Ok(n) => n,
        Err(e) => return e,
    };

    let mut chunks = Vec::new();
    let mut omitted = Vec::new();
    let mut used = 0usize;

    for raw in refs {
        // A path as it stands on disk comes first: `C#规范.md` is a file name,
        // not the section 规范.md of a page called C.
        let is_page = resolve_in_vault(root, &raw).is_ok_and(|p| p.is_file());
        let decoded = if is_page {
            Ok(SourceRef {
                path: raw.clone(),
                heading: None,
                nth: 1,
            })
        } else {
            decode_source_ref(&raw)
        };
        let SourceRef { path, heading, nth } = match decoded {
            Ok(v) => v,
            Err(_) => {
                omitted.push(json!({ "sourceRef": raw, "reason": "invalid_ref" }));
                continue;
            }
        };
        let abs = match resolve_in_vault(root, &path) {
            Ok(p) => p,
            Err(_) => {
                omitted.push(json!({ "sourceRef": raw, "reason": "not_in_vault" }));
                continue;
            }
        };
        let Ok(file) = std::fs::read_to_string(&abs) else {
            omitted.push(json!({ "sourceRef": raw, "reason": "not_found" }));
            continue;
        };
        let content = without_bom(&file);
        let section = extract_section(content, heading.as_deref(), nth);
        let remaining = max_chars.saturating_sub(used);
        if remaining == 0 {
            omitted.push(json!({ "sourceRef": raw, "reason": "budget" }));
            continue;
        }
        let part = text_match::slice(&section, offset, remaining);
        if part.text.is_empty() && offset > 0 {
            omitted.push(json!({ "sourceRef": raw, "reason": "past_end" }));
            continue;
        }
        used += part.text.chars().count();
        let title = {
            let t = page_title(content);
            if t.is_empty() {
                path.clone()
            } else {
                t
            }
        };
        chunks.push(json!({
            "sourceRef": encode_source_ref(&path, heading.as_deref(), nth),
            "path": path,
            "title": title,
            "heading": heading,
            "content": part.text,
            "truncated": part.next_offset.is_some(),
            "nextOffset": part.next_offset,
            "totalChars": part.total_chars,
            "contentHash": crate::sync::oss::crypto::sha256_hex(file.as_bytes()),
        }));
    }

    ok(json!({ "chunks": chunks, "omitted": omitted }))
}

fn collect_refs(payload: &Value) -> Vec<String> {
    if let Some(arr) = payload.get("sourceRefs").and_then(Value::as_array) {
        return arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
    }
    if let Some(one) = str_field(payload, "sourceRef") {
        return vec![one.to_string()];
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;

    fn vault() -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("40-runbooks")).unwrap();
        std::fs::write(
            root.join("40-runbooks/payment.md"),
            "# 支付回调故障处理\n\nintro\n\n## 回滚步骤\n\n先停渠道再回滚。\n\n## 超时策略\n\n别读这段。\n",
        )
        .unwrap();
        tmp
    }

    fn run(root: &Path, payload: Value) -> Value {
        serde_json::from_str(&read(root, &payload)).unwrap()
    }

    #[test]
    fn reads_a_heading_section_and_hashes_the_page() {
        let tmp = vault();
        let v = run(
            tmp.path(),
            json!({ "sourceRefs": ["40-runbooks/payment.md#回滚步骤"] }),
        );
        assert_eq!(v["ok"], true, "{v}");
        let chunks = v["result"]["chunks"].as_array().unwrap();
        assert_eq!(chunks.len(), 1, "{v}");
        let content = chunks[0]["content"].as_str().unwrap();
        assert!(content.contains("先停渠道再回滚"), "{content}");
        assert!(!content.contains("别读这段"), "{content}");
        assert_eq!(chunks[0]["title"], "支付回调故障处理");
        assert_eq!(chunks[0]["heading"], "回滚步骤");
        assert_eq!(chunks[0]["contentHash"].as_str().unwrap().len(), 64);
        assert!(v["result"]["omitted"].as_array().unwrap().is_empty());
    }

    #[test]
    fn missing_files_are_omitted_not_fatal() {
        let tmp = vault();
        let v = run(
            tmp.path(),
            json!({ "sourceRefs": ["nope.md", "40-runbooks/payment.md"] }),
        );
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["chunks"].as_array().unwrap().len(), 1);
        assert_eq!(v["result"]["omitted"][0]["reason"], "not_found");
    }

    #[test]
    fn a_path_with_a_hash_in_its_name_is_read_as_a_path() {
        let tmp = vault();
        std::fs::write(tmp.path().join("C#规范.md"), "# C#\n\n缩进四格\n").unwrap();
        let v = run(tmp.path(), json!({ "sourceRefs": ["C#规范.md"] }));
        let chunk = &v["result"]["chunks"][0];
        assert_eq!(chunk["path"], "C#规范.md", "{v}");
        assert_eq!(chunk["title"], "C#");
        let again = run(tmp.path(), json!({ "sourceRefs": [chunk["sourceRef"]] }));
        assert_eq!(again["result"]["chunks"][0]["content"], chunk["content"]);
    }

    #[test]
    fn traversal_is_rejected() {
        let tmp = vault();
        let v = run(tmp.path(), json!({ "sourceRefs": ["../secret.md"] }));
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["chunks"].as_array().unwrap().len(), 0);
        assert_eq!(v["result"]["omitted"][0]["reason"], "not_in_vault");
    }

    #[test]
    fn max_chars_is_a_hard_budget() {
        let tmp = vault();
        let v = run(
            tmp.path(),
            json!({
                "sourceRefs": ["40-runbooks/payment.md"],
                "maxChars": 8
            }),
        );
        let content = v["result"]["chunks"][0]["content"].as_str().unwrap();
        assert!(content.chars().count() <= 8, "{content}");
    }

    #[test]
    fn a_page_cut_short_says_so_and_can_be_continued() {
        let tmp = vault();
        let page = |extra: Value| {
            let mut p = json!({ "sourceRefs": ["40-runbooks/payment.md"] });
            p.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            run(tmp.path(), p)["result"]["chunks"][0].clone()
        };
        let whole = page(json!({}));
        assert_eq!(whole["truncated"], false);
        assert_eq!(whole["nextOffset"], Value::Null);

        let first = page(json!({ "maxChars": 8 }));
        assert_eq!(first["truncated"], true);
        assert_eq!(first["totalChars"], whole["totalChars"]);
        let rest = page(json!({ "offset": first["nextOffset"] }));
        assert_eq!(
            format!(
                "{}{}",
                first["content"].as_str().unwrap(),
                rest["content"].as_str().unwrap()
            ),
            whole["content"].as_str().unwrap()
        );
    }

    #[test]
    fn an_offset_needs_exactly_one_ref() {
        let tmp = vault();
        let v = run(
            tmp.path(),
            json!({ "sourceRefs": ["a.md", "b.md"], "offset": 5 }),
        );
        assert_eq!(v["errorCode"], "invalid_query", "{v}");
    }
}
