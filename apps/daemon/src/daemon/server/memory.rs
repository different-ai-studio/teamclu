//! Team Memory local Core cache and control-socket handler (`cmd: "memory"`).
//!
//! Design: docs/specs/2026-12-30-team-memory-design.md (§7)

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tracing::{debug, warn};

use crate::backend::{Backend, TeamCoreMemorySnapshot};
use crate::config::layout;

const CORE_CACHE_FILENAME: &str = "team-memory-core.json";
const CORE_CACHE_TTL_SECS: u64 = 5 * 60;
const CORE_FETCH_TIMEOUT: Duration = Duration::from_millis(800);
pub const DEFAULT_CORE_MAX_TOKENS: u32 = 1500;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CachedTeamCoreMemory {
    pub team_id: String,
    pub etag: String,
    pub text: String,
    pub token_count: u32,
    pub pinned_token_usage: u32,
    pub token_budget: u32,
    pub total_active_count: u32,
    pub fetched_at_epoch_secs: u64,
}

impl From<TeamCoreMemorySnapshot> for CachedTeamCoreMemory {
    fn from(s: TeamCoreMemorySnapshot) -> Self {
        Self {
            team_id: s.team_id,
            etag: s.etag,
            text: s.text,
            token_count: s.token_count,
            pinned_token_usage: s.pinned_token_usage,
            token_budget: s.token_budget,
            total_active_count: s.total_active_count,
            fetched_at_epoch_secs: now_epoch_secs(),
        }
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn core_cache_path(team_id: &str) -> PathBuf {
    layout::team_state_dir(team_id).join(CORE_CACHE_FILENAME)
}

pub fn load_cached_core_memory_from(path: &Path) -> Option<CachedTeamCoreMemory> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<CachedTeamCoreMemory>(&raw).ok()
}

pub fn save_cached_core_memory_to(path: &Path, cached: &CachedTeamCoreMemory) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(cached)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Load the active team's core memory, refreshing from Cloud API when stale
/// (or missing) within a strict timeout, and falling back cleanly to disk cache
/// when offline or timed out.
pub async fn load_or_refresh_core_memory(
    backend: &Arc<dyn Backend>,
    team_id: &str,
    max_tokens: u32,
    force_refresh: bool,
) -> Option<CachedTeamCoreMemory> {
    if team_id.trim().is_empty() || team_id == layout::UNCLAIMED_TEAM {
        return None;
    }
    let path = core_cache_path(team_id);
    load_or_refresh_core_memory_at(backend, team_id, &path, max_tokens, force_refresh).await
}

pub async fn load_or_refresh_core_memory_at(
    backend: &Arc<dyn Backend>,
    team_id: &str,
    path: &Path,
    max_tokens: u32,
    force_refresh: bool,
) -> Option<CachedTeamCoreMemory> {
    let existing = load_cached_core_memory_from(path);
    let now = now_epoch_secs();
    if !force_refresh {
        if let Some(cached) = existing.as_ref() {
            if now.saturating_sub(cached.fetched_at_epoch_secs) < CORE_CACHE_TTL_SECS {
                return Some(cached.clone());
            }
        }
    }

    let if_none_match = existing.as_ref().map(|c| c.etag.as_str());
    match tokio::time::timeout(
        CORE_FETCH_TIMEOUT,
        backend.fetch_team_core_memory(team_id, max_tokens, if_none_match),
    )
    .await
    {
        Ok(Ok(Some(snapshot))) => {
            let fresh: CachedTeamCoreMemory = snapshot.into();
            if let Err(err) = save_cached_core_memory_to(path, &fresh) {
                warn!(team_id, error = %err, "failed to persist team core memory cache");
            }
            Some(fresh)
        }
        Ok(Ok(None)) => {
            // 304 Not Modified — bump timestamp and reuse existing cache.
            if let Some(mut cached) = existing {
                cached.fetched_at_epoch_secs = now;
                let _ = save_cached_core_memory_to(path, &cached);
                return Some(cached);
            }
            None
        }
        Ok(Err(err)) => {
            debug!(team_id, error = %err, "team core memory fetch failed; falling back to local cache");
            existing
        }
        Err(_) => {
            debug!(team_id, "team core memory fetch timed out; falling back to local cache");
            existing
        }
    }
}

/// Format the `[Team Memory]` system prompt section injected via `session-prompt`.
pub fn build_team_memory_prompt(core: Option<&CachedTeamCoreMemory>) -> String {
    let mut section = String::from(
        "[Team Memory]\n\
         Team memory holds lightweight operational conventions, glossary definitions, \
         ownership context, pitfalls, and output preferences confirmed by the team.\n\
         - Priority: official Knowledge Base / Wiki documents override Team Memory if they conflict.\n\
         - Recall: call `memory_search` when you need long-tail team context, client background, or past pitfalls not listed below.\n\
         - Capture: when the user explicitly says to remember something (e.g. \"记住…\"), or clearly corrects a reusable team convention/definition/workflow (not a one-off edit), finish answering with the corrected rule and call `memory_propose` once with a self-contained statement (12-160 chars, no secrets or unresolved pronouns like \"刚才那个\"). Never call `memory_propose` for casual chat or one-time tasks.",
    );

    if let Some(cached) = core {
        let trimmed = cached.text.trim();
        if !trimmed.is_empty() {
            let safe_text = trimmed.replace("</team-core-memory>", "&lt;/team-core-memory&gt;");
            section.push_str("\n\n<team-core-memory>\n");
            section.push_str(&safe_text);
            section.push_str("\n</team-core-memory>");
        }
    }

    section
}

fn ok_json(result: Value) -> String {
    json!({ "ok": true, "result": result }).to_string()
}

fn err_json(code: &str, message: impl Into<String>) -> String {
    json!({ "ok": false, "errorCode": code, "error": message.into() }).to_string()
}

fn active_team_id() -> Result<String, String> {
    let team_id = layout::active_team();
    if team_id == layout::UNCLAIMED_TEAM || team_id.trim().is_empty() {
        return Err(err_json(
            "no_team",
            "daemon is not onboarded to a team; team memory is team-scoped",
        ));
    }
    Ok(team_id)
}

pub fn spawn_memory_command(
    backend: Arc<dyn Backend>,
    payload: Value,
    reply_tx: oneshot::Sender<String>,
) {
    tokio::spawn(async move {
        let reply = handle_memory_command(&backend, &payload).await;
        let _ = reply_tx.send(reply);
    });
}

pub async fn handle_memory_command(backend: &Arc<dyn Backend>, payload: &Value) -> String {
    let team_id = match active_team_id() {
        Ok(id) => id,
        Err(e) => return e,
    };

    let action = payload
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();

    match action {
        "search" => {
            let query = payload
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if query.is_empty() {
                return err_json("validation_failed", "query is required");
            }
            let mut body = json!({ "query": query });
            if let Some(sid) = payload
                .get("session_id")
                .or_else(|| payload.get("sessionId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                body["sessionId"] = json!(sid);
            }
            if let Some(limit) = payload.get("limit").and_then(Value::as_u64) {
                body["limit"] = json!(limit.clamp(1, 16));
            }
            if let Some(cats) = payload.get("categories").and_then(Value::as_array) {
                body["categories"] = json!(cats);
            }
            match tokio::time::timeout(
                Duration::from_secs(5),
                backend.recall_team_memories(&team_id, body),
            )
            .await
            {
                Ok(Ok(result)) => ok_json(result),
                Ok(Err(err)) => err_json("memory_recall_failed", err.to_string()),
                Err(_) => err_json("memory_timeout", "team memory recall timed out"),
            }
        }
        "propose" => {
            let content = payload
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if content.is_empty() {
                return err_json("validation_failed", "content is required");
            }
            let mut body = json!({ "content": content });
            for (src_snake, src_camel, dst) in [
                ("session_id", "sessionId", "sessionId"),
                ("message_id", "messageId", "messageId"),
                ("trigger_source", "triggerSource", "triggerSource"),
                ("evidence_quote", "evidenceQuote", "evidenceQuote"),
                ("suggested_supersede_id", "suggestedSupersedeId", "suggestedSupersedeId"),
            ] {
                if let Some(v) = payload.get(src_snake).or_else(|| payload.get(src_camel)) {
                    if !v.is_null() {
                        body[dst] = v.clone();
                    }
                }
            }
            for key in ["scope", "category", "confidence", "reusable", "pinned"] {
                if let Some(v) = payload.get(key) {
                    if !v.is_null() {
                        body[key] = v.clone();
                    }
                }
            }
            match tokio::time::timeout(
                Duration::from_secs(8),
                backend.propose_team_memory(&team_id, body),
            )
            .await
            {
                Ok(Ok(result)) => ok_json(result),
                Ok(Err(err)) => err_json("memory_propose_failed", err.to_string()),
                Err(_) => err_json("memory_timeout", "team memory propose timed out"),
            }
        }
        "core" => {
            let max_tokens = payload
                .get("maxTokens")
                .and_then(Value::as_u64)
                .map(|n| n as u32)
                .unwrap_or(DEFAULT_CORE_MAX_TOKENS);
            let force = payload
                .get("force")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let cached = load_or_refresh_core_memory(backend, &team_id, max_tokens, force).await;
            ok_json(json!({ "core": cached }))
        }
        "citations" => {
            let memory_ids = payload
                .get("memoryIds")
                .or_else(|| payload.get("memory_ids"))
                .cloned()
                .unwrap_or_else(|| json!([]));
            let body = json!({
                "sessionId": payload.get("session_id").or_else(|| payload.get("sessionId")),
                "messageId": payload.get("message_id").or_else(|| payload.get("messageId")),
                "memoryIds": memory_ids,
            });
            match backend.record_team_memory_citations(&team_id, body).await {
                Ok(()) => ok_json(json!({ "recorded": true })),
                Err(err) => err_json("memory_citations_failed", err.to_string()),
            }
        }
        other => err_json("unknown_action", format!("unknown memory action: {other}")),
    }
}

/// Minimal explicit confirmation directive parser for external channels
/// (WeCom, Feishu, etc., #2801 / #2831):
/// - `"记住：..."` / `"记住:..."` -> ExplicitRemember(text)
/// - `"确认"` -> Confirm
/// - `"忽略"` / `"取消"` -> Reject
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelMemoryDirective {
    ExplicitRemember(String),
    Confirm,
    Reject,
}

pub fn parse_channel_memory_directive(text: &str) -> Option<ChannelMemoryDirective> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if matches!(trimmed, "确认" | "确认写入" | "confirm") {
        return Some(ChannelMemoryDirective::Confirm);
    }
    if matches!(trimmed, "忽略" | "取消" | "ignore" | "cancel") {
        return Some(ChannelMemoryDirective::Reject);
    }
    for prefix in ["记住：", "记住:", "记到团队记忆：", "记到团队记忆:", "团队记忆：", "团队记忆:"] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let body = rest.trim();
            if body.chars().count() >= 6 {
                return Some(ChannelMemoryDirective::ExplicitRemember(body.to_string()));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::mock::MockBackend;

    #[test]
    fn core_memory_cache_roundtrip_and_prompt_formatting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(CORE_CACHE_FILENAME);
        let entry = CachedTeamCoreMemory {
            team_id: "team-1".to_string(),
            etag: "\"memcore-123\"".to_string(),
            text: "- [规则] 发版前必须同步测试群。".to_string(),
            token_count: 15,
            pinned_token_usage: 15,
            token_budget: 1500,
            total_active_count: 1,
            fetched_at_epoch_secs: now_epoch_secs(),
        };
        save_cached_core_memory_to(&path, &entry).unwrap();
        let loaded = load_cached_core_memory_from(&path).unwrap();
        assert_eq!(loaded, entry);

        let prompt = build_team_memory_prompt(Some(&loaded));
        assert!(prompt.contains("[Team Memory]"));
        assert!(prompt.contains("<team-core-memory>"));
        assert!(prompt.contains("发版前必须同步测试群"));
    }

    #[tokio::test]
    async fn offline_or_default_backend_falls_back_to_cached_core_memory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(CORE_CACHE_FILENAME);
        let stale = CachedTeamCoreMemory {
            team_id: "team-1".to_string(),
            etag: "\"memcore-stale\"".to_string(),
            text: "- [口径] 有效客流不含免费体验券。".to_string(),
            token_count: 16,
            pinned_token_usage: 16,
            token_budget: 1500,
            total_active_count: 1,
            fetched_at_epoch_secs: 1, // expired TTL
        };
        save_cached_core_memory_to(&path, &stale).unwrap();

        let backend: Arc<dyn Backend> = Arc::new(MockBackend::new());
        let resolved =
            load_or_refresh_core_memory_at(&backend, "team-1", &path, DEFAULT_CORE_MAX_TOKENS, true)
                .await
                .expect("should keep cached core memory on 304/none");
        assert_eq!(resolved.text, stale.text);
    }

    #[test]
    fn channel_memory_directive_parses_explicit_remember_confirm_and_reject() {
        assert_eq!(
            parse_channel_memory_directive("记住：发版前必须同步测试群"),
            Some(ChannelMemoryDirective::ExplicitRemember(
                "发版前必须同步测试群".to_string()
            ))
        );
        assert_eq!(
            parse_channel_memory_directive("确认"),
            Some(ChannelMemoryDirective::Confirm)
        );
        assert_eq!(
            parse_channel_memory_directive("忽略"),
            Some(ChannelMemoryDirective::Reject)
        );
        assert_eq!(parse_channel_memory_directive("今天天气不错"), None);
    }
}
