//! Dynamic UI degradation for IM channels (WeCom / Feishu / DingTalk — #2817).
//!
//! TeamClu agents emit inline ```` ```ui ```` (or ```` ```spec ```` / ```` ```yaml-ui ````)
//! blocks for desktop/mobile native rendering via `json-render`. IM channels
//! cannot execute `json-render` trees directly, so outgoing replies pass
//! through [`degrade_dynamic_ui_for_im`] to convert every UI block into clean,
//! readable Markdown summaries while leaving surrounding prose untouched.

use serde_json::Value;

const UI_FENCES: &[&str] = &["ui", "spec", "json-render", "yaml-ui", "ui-yaml"];

/// Replace any inline dynamic UI fenced blocks (or bare json-render specs) with
/// clean Markdown summaries suitable for WeCom, Feishu, and other IM channels.
pub fn degrade_dynamic_ui_for_im(input: &str) -> String {
    if !may_contain_dynamic_ui(input) {
        return input.to_string();
    }

    let normalized = input.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut fence_lang: Option<String> = None;
    let mut fence_open = String::new();
    let mut fence_buf: Vec<&str> = Vec::new();
    let mut degraded_any = false;

    for line in lines {
        let trimmed = line.trim();
        if fence_lang.is_none() {
            if let Some(rest) = trimmed.strip_prefix("```") {
                let lang = rest.trim().to_ascii_lowercase();
                if UI_FENCES.contains(&lang.as_str()) || lang == "json" {
                    fence_lang = Some(lang);
                    fence_open = line.to_string();
                    fence_buf.clear();
                    continue;
                }
            }
            out.push(line.to_string());
        } else if trimmed == "```" {
            let lang = fence_lang.take().unwrap_or_default();
            let body = fence_buf.join("\n");
            if let Some(summary) = summarize_ui_block(&body) {
                degraded_any = true;
                out.push(summary);
            } else if lang == "json" {
                // Ordinary ```json code block — keep intact!
                out.push(fence_open.clone());
                for b in &fence_buf {
                    out.push((*b).to_string());
                }
                out.push(line.to_string());
            } else {
                degraded_any = true;
                out.push("📋 [动态卡片，请在 TeamClu 客户端查看完整交互视图]".to_string());
            }
            fence_buf.clear();
        } else {
            fence_buf.push(line);
        }
    }

    // Unclosed fence while streaming
    if let Some(lang) = fence_lang {
        let body = fence_buf.join("\n");
        if UI_FENCES.contains(&lang.as_str()) {
            degraded_any = true;
            if let Some(summary) = summarize_ui_block(&body) {
                out.push(summary);
            } else {
                out.push("📋 正在生成动态卡片…".to_string());
            }
        } else {
            out.push(fence_open);
            for b in &fence_buf {
                out.push((*b).to_string());
            }
        }
    }

    if !degraded_any {
        let trimmed = normalized.trim();
        if trimmed.starts_with('{')
            && trimmed.contains("\"root\"")
            && trimmed.contains("\"elements\"")
        {
            if let Some(summary) = summarize_ui_block(trimmed) {
                return summary;
            }
        }
    }

    out.join("\n")
}

fn may_contain_dynamic_ui(s: &str) -> bool {
    s.contains("```ui")
        || s.contains("```spec")
        || s.contains("```json-render")
        || s.contains("```yaml-ui")
        || s.contains("```ui-yaml")
        || (s.contains("\"root\"") && s.contains("\"elements\""))
}

fn summarize_ui_block(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1. JSON Spec or Template invocation
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return summarize_json_value(&val);
    }

    // 2. JSONL patch lines
    if trimmed.starts_with('{') && trimmed.contains("\"op\"") && trimmed.contains("\"path\"") {
        let mut lines_out = Vec::new();
        for raw_line in trimmed.lines() {
            if let Ok(patch) = serde_json::from_str::<Value>(raw_line.trim()) {
                if let Some(val) = patch.get("value") {
                    extract_props_lines(val, &mut lines_out);
                }
            }
        }
        if !lines_out.is_empty() {
            return Some(dedup_join(lines_out));
        }
    }

    // 3. Lightweight YAML key extraction (`summary:`, `title:`, `template:`)
    let mut yaml_lines = Vec::new();
    for raw_line in trimmed.lines() {
        let t = raw_line.trim();
        for prefix in [
            "title:",
            "summary:",
            "description:",
            "content:",
            "template:",
        ] {
            if let Some(rest) = t.strip_prefix(prefix) {
                let v = rest.trim().trim_matches('"').trim_matches('\'');
                if !v.is_empty() {
                    if prefix == "title:" {
                        yaml_lines.push(format!("**{v}**"));
                    } else if prefix == "template:" {
                        yaml_lines.push(format!("📋 卡片模板: `{v}`"));
                    } else {
                        yaml_lines.push(v.to_string());
                    }
                }
            }
        }
    }
    if !yaml_lines.is_empty() {
        return Some(dedup_join(yaml_lines));
    }

    None
}

fn summarize_json_value(val: &Value) -> Option<String> {
    let obj = val.as_object()?;

    // Team template invocation (`{ template, state, summary }`)
    if let Some(tpl) = obj.get("template").and_then(|v| v.as_str()) {
        let mut lines = Vec::new();
        if let Some(summary) = obj.get("summary").and_then(|v| v.as_str()) {
            if !summary.trim().is_empty() {
                lines.push(summary.trim().to_string());
            }
        }
        if lines.is_empty() {
            lines.push(format!("📋 组件卡片 `{tpl}`"));
            if let Some(state) = obj.get("state").and_then(|v| v.as_object()) {
                for (k, v) in state.iter().take(6) {
                    if let Some(s) = scalar_str(v) {
                        lines.push(format!("- {k}: {s}"));
                    }
                }
            }
        }
        return Some(lines.join("\n"));
    }

    // json-render Spec (`{ root, elements }`)
    if obj.get("root").and_then(|v| v.as_str()).is_some() {
        if let Some(elements) = obj.get("elements").and_then(|v| v.as_object()) {
            let mut lines = Vec::new();
            for el in elements.values() {
                extract_props_lines(el, &mut lines);
            }
            if !lines.is_empty() {
                return Some(dedup_join(lines));
            }
            return Some("📋 [动态卡片，请在 TeamClu 客户端查看完整视图]".to_string());
        }
    }

    None
}

fn extract_props_lines(el: &Value, out: &mut Vec<String>) {
    let props = el.get("props").unwrap_or(el);
    let Some(obj) = props.as_object() else {
        return;
    };
    let el_type = el.get("type").and_then(|v| v.as_str()).unwrap_or("");

    if let Some(title) = obj.get("title").and_then(|v| v.as_str()) {
        if !title.trim().is_empty() {
            out.push(format!("**{}**", title.trim()));
        }
    }
    if let Some(summary) = obj.get("summary").and_then(|v| v.as_str()) {
        if !summary.trim().is_empty() {
            out.push(summary.trim().to_string());
        }
    }
    if let Some(desc) = obj.get("description").and_then(|v| v.as_str()) {
        if !desc.trim().is_empty() {
            out.push(desc.trim().to_string());
        }
    }
    if let Some(content) = obj.get("content").and_then(|v| v.as_str()) {
        if !content.trim().is_empty() {
            out.push(content.trim().to_string());
        }
    }
    if let (Some(label), Some(value)) = (
        obj.get("label").and_then(|v| v.as_str()),
        obj.get("value").and_then(scalar_str),
    ) {
        let delta = obj
            .get("delta")
            .and_then(|v| v.as_str())
            .map(|d| format!(" ({d})"))
            .unwrap_or_default();
        out.push(format!("- {label}: {value}{delta}"));
    }
    if let Some(items) = obj.get("items").and_then(|v| v.as_array()) {
        for item in items.iter().take(10) {
            if let (Some(label), Some(val)) = (
                item.get("label").and_then(|v| v.as_str()),
                item.get("value").and_then(scalar_str),
            ) {
                out.push(format!("- {label}: {val}"));
            }
        }
    }
    if let Some(metrics) = obj.get("metrics").and_then(|v| v.as_array()) {
        for m in metrics.iter().take(5) {
            if let (Some(label), Some(val)) = (
                m.get("label").and_then(|v| v.as_str()),
                m.get("value").and_then(scalar_str),
            ) {
                out.push(format!("- {label}: {val}"));
            }
        }
    }
    if el_type == "AppEntryCard" {
        if let (Some(slug), Some(view_id)) = (
            obj.get("appSlug").and_then(|v| v.as_str()),
            obj.get("viewId").and_then(|v| v.as_str()),
        ) {
            out.push(format!(
                "🔗 自建应用视图: `{slug}/{view_id}`（请在 TeamClu 客户端打开）"
            ));
        }
    }
}

fn scalar_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn dedup_join(lines: Vec<String>) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for line in lines {
        if seen.insert(line.clone()) {
            out.push(line);
        }
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_plain_markdown_and_ordinary_json_untouched() {
        let plain = "普通回复\n```json\n{\"foo\": 1}\n```";
        assert_eq!(degrade_dynamic_ui_for_im(plain), plain);
    }

    #[test]
    fn degrades_inline_ui_spec_and_preserves_surrounding_text() {
        let input = r#"已查到华东科技档案：

```ui
{
  "root": "c",
  "elements": {
    "c": { "type": "Card", "props": { "title": "华东科技", "description": "A级客户" }, "children": ["m1"] },
    "m1": { "type": "MetricCard", "props": { "label": "待回款", "value": 128000, "delta": "+12%" } }
  }
}
```

如需安排回访请告诉我。"#;
        let out = degrade_dynamic_ui_for_im(input);
        assert!(out.contains("已查到华东科技档案："));
        assert!(out.contains("**华东科技**"));
        assert!(out.contains("- 待回款: 128000 (+12%)"));
        assert!(out.contains("如需安排回访请告诉我。"));
        assert!(!out.contains("```ui"));
        assert!(!out.contains("\"elements\""));
    }

    #[test]
    fn degrades_template_invocation_using_summary() {
        let input = "```ui\n{\"template\":\"crm/customer-detail\",\"state\":{\"customerName\":\"华东科技\"},\"summary\":\"华东科技（A级）｜待回款 ¥128,000\"}\n```";
        let out = degrade_dynamic_ui_for_im(input);
        assert_eq!(out, "华东科技（A级）｜待回款 ¥128,000");
    }

    #[test]
    fn degrades_app_entry_card_with_deep_link_hint() {
        let input = r#"```ui
{"root":"e","elements":{"e":{"type":"AppEntryCard","props":{"appSlug":"crm","viewId":"customer-detail","title":"华东科技工作台","summary":"可在客户端右侧分栏查看详情","metrics":[{"label":"订单","value":3}]}}}}
```"#;
        let out = degrade_dynamic_ui_for_im(input);
        assert!(out.contains("**华东科技工作台**"));
        assert!(out.contains("crm/customer-detail"));
        assert!(out.contains("- 订单: 3"));
    }
}
