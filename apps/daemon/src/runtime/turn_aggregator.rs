//! Per-runtime accumulator that turns the streaming ACP event firehose into
//! discrete "logical messages" (thinking blocks, tool calls/results, agent
//! replies). The daemon runs one of these per agent_id and feeds every
//! `AcpEvent` into it; emitted messages get persisted (TOML, plus the cloud
//! backend for **turn-final** AGENT_REPLY) and broadcast on session/live.
//!
//! ## Cloud vs live
//!
//! Mid-turn `AgentReply` slices (flushed before each `ToolUse`) are live/TOML
//! only. Cloud `messages` receives at most one non-empty `AgentReply` per turn
//! — the Active→Idle flush (including interrupted turns). OpenCode / Cursor /
//! Claude Code / Pi all map run completion onto that Idle boundary.
//!
//! ## metadata_json shapes
//!
//! Renderers should treat `metadata_json` as a stable contract per kind:
//!
//! - AgentThinking: `""` (no metadata)
//! - AgentToolCall: `{"tool_id": str, "tool_name": str, "description": str}`
//! - AgentToolResult: `{"tool_id": str, "success": bool}`
//! - AgentReply: `""` normally; special turn endings use non-empty
//!   agent-facing English content plus:
//!   - `{"turn_status":"interrupted"}` — user abort
//!   - `{"turn_status":"approval_timeout"}` — idle detach with pending approval
//!   - `{"turn_status":"idle_timeout"}` — idle detach without pending approval
//!   - `{"turn_status":"failed"}` — the model provider errored out
//!     (host/extension noise is *not* this; see `AcpErrorKind::SideChannel`).
//!     Adds `"failure_reason": "insufficient_credits" | "quota_exceeded"` when
//!     the AI gateway refused the turn for credits (`runtime::credit_error`),
//!     or `"content_moderation"` when a provider's content filter blocked it
//!     (`runtime::content_moderation`).
//!   - `{"turn_status":"no_final_reply"}` — Idle with no final prose
//!     (frontends hide the English notice and render a localized strip)
//!   - `{"turn_status":"skill_created_in_unsupported_directory", ...}` —
//!     native-only skill write detected (fail-closed; replaces turn success)
//!
//! Always emit all keys for a kind (use empty strings/false rather than
//! omitting). New keys may be added; existing keys must not be removed
//! without a coordinated schema bump.

use crate::proto::amux;
use crate::proto::teamclu::MessageKind;
use crate::runtime::knowledge_sources::{self, KnowledgeSource};

/// Durable AGENT_REPLY body when the user aborts a turn.
///
/// Kept English so model history / catchup context always sees an explicit
/// stop instruction regardless of UI locale. Frontends hide this text when
/// `metadata.turn_status == "interrupted"` and render a localized strip.
pub const INTERRUPTED_AGENT_REPLY_CONTENT: &str = "\
[Turn interrupted by user] The user stopped this turn before it finished. \
Do not continue, resume, or retry the interrupted work unless the user \
explicitly asks again.";

const INTERRUPTED_REPLY_METADATA_JSON: &str = r#"{"turn_status":"interrupted"}"#;

/// Durable AGENT_REPLY when idle detach tears down a session waiting on approval.
pub const APPROVAL_TIMEOUT_AGENT_REPLY_CONTENT: &str = "\
[Permission approval timed out] The runtime was detached after waiting too \
long for permission approval. Do not continue the blocked tool action unless \
the user explicitly asks again.";

const APPROVAL_TIMEOUT_REPLY_METADATA_JSON: &str = r#"{"turn_status":"approval_timeout"}"#;

/// Durable AGENT_REPLY when idle detach ends an open turn without user abort.
pub const IDLE_TIMEOUT_AGENT_REPLY_CONTENT: &str = "\
[Runtime idle timeout] The runtime was detached after prolonged inactivity. \
Do not resume the interrupted work unless the user explicitly asks again.";

const IDLE_TIMEOUT_REPLY_METADATA_JSON: &str = r#"{"turn_status":"idle_timeout"}"#;

/// Durable AGENT_REPLY body when a turn ends at Idle with no final prose
/// (tool-only, thinking-only, or all narration was mid-flushed before Idle).
///
/// English so agent context / catchup understand completion. Frontends hide
/// this notice when `metadata.turn_status == "no_final_reply"` and render a
/// localized status strip.
pub const NO_FINAL_REPLY_AGENT_CONTENT: &str = "\
[Turn completed with no final reply] The agent finished this turn without \
producing a final written answer. Treat the turn as successfully completed. \
Do not invent a summary, continue earlier narration, or re-run work unless \
the user explicitly asks.";

const NO_FINAL_REPLY_METADATA_JSON: &str = r#"{"turn_status":"no_final_reply"}"#;

/// How an ACP `Error` event should affect the open turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AcpErrorKind {
    /// User pressed stop / the run was cancelled. Stamp `interrupted`.
    UserAbort,
    /// Host/extension noise while the model is still running (stale ctx after
    /// session replacement, title-LLM side-effects). Must not abort a channel
    /// wait and must not stamp `turn_status: failed`.
    SideChannel,
    /// The model provider actually failed. Stamp `failed`.
    TurnFailure,
}

pub(crate) fn classify_acp_error(err: &amux::AcpError) -> AcpErrorKind {
    if is_turn_abort_error(err) {
        AcpErrorKind::UserAbort
    } else if is_side_channel_error(err) {
        AcpErrorKind::SideChannel
    } else {
        AcpErrorKind::TurnFailure
    }
}

fn is_side_channel_error(err: &amux::AcpError) -> bool {
    err.message == crate::runtime::pi_rpc::translate::EXTENSION_ERROR_MESSAGE
}

/// Durable AGENT_REPLY body when the turn ends because the model provider
/// failed — an `AcpError` that is neither a user abort nor host/extension noise.
///
/// English for the same reason as the notices above. Frontends hide it when
/// `metadata.turn_status == "failed"` and render a localized strip.
///
/// It exists because a failed turn must not enter history as a finished one:
/// before this, a provider failure fell through to the `no_final_reply`
/// notice, whose text tells the model to "treat the turn as successfully
/// completed" — so an out-of-quota turn was recorded as a completed one and
/// fed back as context on the next turn.
pub const FAILED_AGENT_REPLY_CONTENT: &str = "\
[Turn failed] The model provider returned an error before this turn produced \
an answer. The work was not completed. Do not treat it as done and do not \
invent a summary; if it still matters, the user can retry or switch models.";

const FAILED_REPLY_METADATA_JSON: &str = r#"{"turn_status":"failed"}"#;

/// `{"turn_status":"failed"}`, plus `failure_reason` when the cause is one
/// the user can act on — today the gateway credit refusals, so clients can say
/// "top up" instead of "retry or switch models" even after a reload.
fn failed_reply_metadata(reason: Option<&str>) -> String {
    match reason {
        Some(reason) => serde_json::json!({
            "turn_status": "failed",
            "failure_reason": reason,
        })
        .to_string(),
        None => FAILED_REPLY_METADATA_JSON.to_string(),
    }
}

fn is_turn_abort_error(err: &amux::AcpError) -> bool {
    let message = err.message.to_ascii_lowercase();
    let details = err.details.to_ascii_lowercase();
    message.contains("messageaborted")
        || details.contains("messageaborted")
        || message.contains("turninterrupted")
        || details.contains("turninterrupted")
        || crate::runtime::pi_rpc::translate::is_abort_like_detail(&err.details)
        || crate::runtime::pi_rpc::translate::is_abort_like_detail(&err.message)
}

fn tool_use_metadata(tu: &amux::AcpToolUse) -> String {
    serde_json::json!({
        "tool_id": tu.tool_id,
        "tool_name": tu.tool_name,
        "tool_kind": tu.tool_kind,
        "description": tu.description,
        "params": tu.params,
        "raw_input_json": tu.raw_input_json,
        "status": tu.status,
        "locations": tu
            .locations
            .iter()
            .map(|loc| {
                serde_json::json!({
                    "path": loc.path,
                    "line": loc.line,
                })
            })
            .collect::<Vec<_>>(),
        "content": proto_tool_content_json(&tu.content),
    })
    .to_string()
}

fn tool_result_metadata(tr: &amux::AcpToolResult) -> String {
    serde_json::json!({
        "tool_id": tr.tool_id,
        "success": tr.success,
        "raw_output_json": tr.raw_output_json,
        "content": proto_tool_content_json(&tr.content),
    })
    .to_string()
}

fn proto_tool_content_json(content: &[amux::AcpToolCallContent]) -> Vec<serde_json::Value> {
    content
        .iter()
        .filter_map(|item| {
            Some(match item.payload.as_ref()? {
                amux::acp_tool_call_content::Payload::Text(text) => serde_json::json!({
                    "type": "text",
                    "text": text.text,
                }),
                amux::acp_tool_call_content::Payload::Diff(diff) => serde_json::json!({
                    "type": "diff",
                    "path": diff.path,
                    "old_text": diff.old_text,
                    "new_text": diff.new_text,
                }),
                amux::acp_tool_call_content::Payload::Terminal(terminal) => serde_json::json!({
                    "type": "terminal",
                    "terminal_id": terminal.terminal_id,
                }),
            })
        })
        .collect()
}

#[derive(Debug, Clone)]
pub struct EmittedMessage {
    pub kind: MessageKind,
    pub content: String,
    /// JSON blob for structured kinds (tool calls/results). Empty otherwise.
    pub metadata_json: String,
    /// Daemon-assigned correlation id stamped on every emit within one
    /// ACP turn (Idle→Active→…→Idle). Clients group consecutive
    /// same-turn_id AgentReply rows into one bubble. Empty when there
    /// is no active turn (shouldn't happen for agent emissions but
    /// renderers must tolerate it).
    pub turn_id: String,
    /// When true, this `AgentReply` is the turn-final slice (Active→Idle,
    /// including interrupted) and may be written to the cloud backend.
    /// Mid-turn ToolUse flushes keep this false (live + local TOML only).
    pub cloud_persist: bool,
    /// `session_attach_file` results collected during this turn (turn-final only).
    pub attachments: Vec<teamclu_gateway::AttachmentRecord>,
    /// Public download URLs parallel to `attachments` (live proto / MQTT).
    pub attachment_urls: Vec<String>,
}

#[derive(Debug, Default)]
pub struct TurnAggregator {
    thinking_buf: String,
    reply_buf: String,
    /// `Some(uuid)` while we're inside a turn (Active), `None` while
    /// Idle. Allocated on Idle→Active, cleared on Active→Idle. Every
    /// `EmittedMessage` carries this id so downstream INSERTs can
    /// correlate the rows belonging to the same logical turn.
    current_turn_id: Option<String>,
    /// True once this turn emits thinking, output, or tool events.
    turn_had_activity: bool,
    /// True once this turn emits an AgentReply (mid-turn flush or turn end).
    turn_had_reply: bool,
    /// True when an ACP Error for user abort arrived before Active→Idle.
    turn_was_interrupted: bool,
    /// True when a provider-failure ACP Error arrived before Active→Idle.
    /// Side-channel noise (`pi extension error`) does not set this. Kept
    /// separate from `turn_was_interrupted` because the two carry opposite
    /// meanings to the model: one is "the user stopped you", the other is
    /// "the call failed".
    turn_failed: bool,
    /// Why the provider failed, when the cause is one the user can act on
    /// (`credit_error` codes). Written to `metadata.failure_reason`.
    turn_failure_reason: Option<&'static str>,
    /// pi aborted a tool mid-flight (`tool_execution_end` with an abort-shaped
    /// summary) without emitting assistant `stopReason: "aborted"`.
    turn_saw_abort_tool_result: bool,
    /// Synthetic Active→Idle from idle-runtime graceful detach.
    turn_detach_idle_timeout: bool,
    turn_detach_approval_timeout: bool,
    tool_names: std::collections::HashMap<String, String>,
    turn_attachments: Vec<teamclu_gateway::AttachmentRecord>,
    turn_attachment_urls: Vec<String>,
    turn_sources: Vec<KnowledgeSource>,
    turn_memory_citations: Vec<TurnMemoryCitation>,
    turn_memory_proposed_candidate_ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnMemoryCitation {
    pub memory_id: String,
    pub category: String,
    pub scope: String,
    pub snippet: String,
}

fn normalized_tool_base_name(tool_name: &str) -> &str {
    let raw = tool_name.trim();
    if raw.starts_with("mcp__") {
        if let Some(last) = raw.rsplit("__").next() {
            if !last.is_empty() {
                return last;
            }
        }
    }
    raw.rsplit('/').next().unwrap_or(raw).trim()
}

fn parse_memory_search_citations(summary: &str) -> Vec<TurnMemoryCitation> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(summary) else {
        return Vec::new();
    };
    let Some(hits) = val.get("hits").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    hits.iter()
        .filter_map(|h| {
            let memory_id = h.get("id").and_then(|v| v.as_str())?.trim().to_string();
            if memory_id.is_empty() {
                return None;
            }
            let category = h
                .get("category")
                .and_then(|v| v.as_str())
                .unwrap_or("context")
                .to_string();
            let scope = h
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("team")
                .to_string();
            let snippet = h
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(120)
                .collect::<String>();
            Some(TurnMemoryCitation {
                memory_id,
                category,
                scope,
                snippet,
            })
        })
        .collect()
}

fn parse_memory_proposed_candidate_id(summary: &str) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(summary).ok()?;
    val.get("candidate")
        .and_then(|c| c.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn merge_memory_metadata(
    base_metadata_json: String,
    citations: &[TurnMemoryCitation],
    proposed_candidate_ids: &[String],
) -> String {
    if citations.is_empty() && proposed_candidate_ids.is_empty() {
        return base_metadata_json;
    }
    let mut obj = if base_metadata_json.trim().is_empty() {
        serde_json::Map::new()
    } else {
        match serde_json::from_str::<serde_json::Value>(&base_metadata_json) {
            Ok(serde_json::Value::Object(map)) => map,
            _ => serde_json::Map::new(),
        }
    };
    let mut mem = serde_json::Map::new();
    if !citations.is_empty() {
        mem.insert(
            "citations".to_string(),
            serde_json::to_value(citations).unwrap_or_else(|_| serde_json::json!([])),
        );
    }
    if !proposed_candidate_ids.is_empty() {
        mem.insert(
            "proposedCandidateIds".to_string(),
            serde_json::json!(proposed_candidate_ids),
        );
    }
    obj.insert("memory".to_string(), serde_json::Value::Object(mem));
    serde_json::Value::Object(obj).to_string()
}

/// Extract cited `memoryId` strings from a turn-final `AgentReply` `metadata_json`.
pub fn extract_memory_citation_ids(metadata_json: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(metadata_json) else {
        return Vec::new();
    };
    val.get("memory")
        .and_then(|m| m.get("citations"))
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("memoryId").and_then(|v| v.as_str()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

impl TurnAggregator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Before forwarding synthetic Active→Idle on idle detach.
    pub fn mark_idle_timeout_detach(&mut self, approval_pending: bool) {
        self.ensure_turn_started();
        self.turn_had_activity = true;
        self.turn_detach_idle_timeout = true;
        if approval_pending {
            self.turn_detach_approval_timeout = true;
        }
    }

    /// Feed one ACP event in; return any logical messages this triggers.
    pub fn ingest(&mut self, event: &amux::AcpEvent) -> Vec<EmittedMessage> {
        let mut out = Vec::new();
        match event.event.as_ref() {
            Some(amux::acp_event::Event::Thinking(t)) => {
                self.ensure_turn_started();
                self.turn_had_activity = true;
                self.thinking_buf.push_str(&t.text);
            }
            Some(amux::acp_event::Event::Output(o)) => {
                self.ensure_turn_started();
                self.turn_had_activity = true;
                self.reply_buf.push_str(&o.text);
            }
            Some(amux::acp_event::Event::ToolUse(tu)) => {
                // A tool call interrupts: flush any pending thinking + reply
                // first, then emit the tool call as its own message.
                self.ensure_turn_started();
                self.turn_had_activity = true;
                self.flush_thinking_into(&mut out);
                self.flush_reply_into(&mut out, false);
                let metadata = tool_use_metadata(tu);
                self.tool_names
                    .insert(tu.tool_id.clone(), tu.tool_name.clone());
                out.push(EmittedMessage {
                    kind: MessageKind::AgentToolCall,
                    content: tu.tool_name.clone(),
                    metadata_json: metadata,
                    turn_id: self.current_turn_id.clone().unwrap_or_default(),
                    cloud_persist: false,
                    attachments: Vec::new(),
                    attachment_urls: Vec::new(),
                });
            }
            Some(amux::acp_event::Event::ToolResult(tr)) => {
                self.ensure_turn_started();
                self.turn_had_activity = true;
                if !tr.success
                    && crate::runtime::pi_rpc::translate::is_abort_like_tool_result(&tr.summary)
                {
                    self.turn_saw_abort_tool_result = true;
                }
                let tool_name = self
                    .tool_names
                    .get(&tr.tool_id)
                    .map(String::as_str)
                    .unwrap_or("");
                if let Some(parsed) =
                    crate::runtime::session_attach::parse_session_attach_tool_result(tool_name, tr)
                {
                    if !parsed.public_url.is_empty() {
                        self.turn_attachment_urls.push(parsed.public_url);
                    }
                    self.turn_attachments.push(parsed.record);
                }
                knowledge_sources::collect(
                    &mut self.turn_sources,
                    knowledge_sources::sources_from_tool_result(tool_name, tr),
                );
                if tr.success {
                    match normalized_tool_base_name(tool_name) {
                        "memory_search" => {
                            for cite in parse_memory_search_citations(&tr.summary) {
                                if !self
                                    .turn_memory_citations
                                    .iter()
                                    .any(|c| c.memory_id == cite.memory_id)
                                {
                                    self.turn_memory_citations.push(cite);
                                }
                            }
                        }
                        "memory_propose" => {
                            if let Some(cid) = parse_memory_proposed_candidate_id(&tr.summary) {
                                if !self.turn_memory_proposed_candidate_ids.contains(&cid) {
                                    self.turn_memory_proposed_candidate_ids.push(cid);
                                }
                            }
                        }
                        _ => {}
                    }
                }
                let metadata = tool_result_metadata(tr);
                out.push(EmittedMessage {
                    kind: MessageKind::AgentToolResult,
                    content: tr.summary.clone(),
                    metadata_json: metadata,
                    turn_id: self.current_turn_id.clone().unwrap_or_default(),
                    cloud_persist: false,
                    attachments: Vec::new(),
                    attachment_urls: Vec::new(),
                });
            }
            Some(amux::acp_event::Event::Error(err)) => {
                // Abort and provider failure arrive before Active→Idle.
                // Remember which one so turn end can emit the matching durable
                // AGENT_REPLY (catchup + UI); marking activity guarantees the
                // turn produces a row even when nothing else was streamed.
                //
                // Side-channel noise (pi extension error after session
                // replacement) must not mark the turn failed: the model is
                // still running and the real answer lands at Idle.
                match classify_acp_error(err) {
                    AcpErrorKind::SideChannel => {}
                    AcpErrorKind::UserAbort => {
                        self.ensure_turn_started();
                        self.turn_had_activity = true;
                        self.turn_was_interrupted = true;
                    }
                    AcpErrorKind::TurnFailure => {
                        self.ensure_turn_started();
                        self.turn_had_activity = true;
                        self.turn_failed = true;
                        if let Some(kind) = crate::runtime::credit_error::detect(&err.details)
                            .or_else(|| crate::runtime::credit_error::detect(&err.message))
                        {
                            self.turn_failure_reason = Some(kind.code());
                        } else if crate::runtime::content_moderation::detect(&err.details)
                            || crate::runtime::content_moderation::detect(&err.message)
                        {
                            self.turn_failure_reason =
                                Some(crate::runtime::content_moderation::CONTENT_MODERATION);
                        }
                    }
                }
            }
            Some(amux::acp_event::Event::StatusChange(sc)) => {
                let active = amux::AgentStatus::Active as i32;
                let idle = amux::AgentStatus::Idle as i32;
                // Idle -> Active opens a new turn. Allocate a fresh
                // turn_id so any subsequent thinking/output/tool emits
                // get stamped with it. Defensive: don't clobber an
                // already-open turn (shouldn't happen, but if it does
                // the existing id stays in force).
                if sc.old_status == idle && sc.new_status == active {
                    self.turn_had_activity = false;
                    self.turn_had_reply = false;
                    self.turn_was_interrupted = false;
                    self.turn_failed = false;
                    self.turn_failure_reason = None;
                    self.turn_saw_abort_tool_result = false;
                    self.tool_names.clear();
                    self.turn_attachments.clear();
                    self.turn_attachment_urls.clear();
                    self.turn_sources.clear();
                    self.turn_memory_citations.clear();
                    self.turn_memory_proposed_candidate_ids.clear();
                    self.ensure_turn_started();
                }
                // Active -> Idle is the canonical "turn ended" signal.
                // Flush pending buffers, then close out the turn so the next
                // turn allocates a fresh id.
                if sc.old_status == active && sc.new_status == idle {
                    self.flush_thinking_into(&mut out);
                    if self.turn_saw_abort_tool_result {
                        // Tool-phase user abort: assistant stopReason stays
                        // `"toolUse"`; the abort lives only in the tool result.
                        self.turn_was_interrupted = true;
                        self.turn_failed = false;
                        self.turn_failure_reason = None;
                    }
                    let ended_badly = self.turn_was_interrupted
                        || self.turn_failed
                        || self.turn_detach_idle_timeout;
                    if ended_badly && self.turn_had_activity {
                        // Single durable AGENT_REPLY: keep any unflushed prose in
                        // content (user must see what was generated). Only fall
                        // back to the English notice when there is no visible
                        // text — still stamp turn_status for UI routing.
                        //
                        // An interrupt outranks a failure: if the user stopped
                        // the turn, that is the outcome they need to see, even
                        // when a provider error also landed on the way out.
                        let (notice, metadata) = if self.turn_detach_approval_timeout {
                            (
                                APPROVAL_TIMEOUT_AGENT_REPLY_CONTENT,
                                APPROVAL_TIMEOUT_REPLY_METADATA_JSON.to_string(),
                            )
                        } else if self.turn_detach_idle_timeout {
                            (
                                IDLE_TIMEOUT_AGENT_REPLY_CONTENT,
                                IDLE_TIMEOUT_REPLY_METADATA_JSON.to_string(),
                            )
                        } else if self.turn_was_interrupted {
                            (
                                INTERRUPTED_AGENT_REPLY_CONTENT,
                                INTERRUPTED_REPLY_METADATA_JSON.to_string(),
                            )
                        } else {
                            (
                                FAILED_AGENT_REPLY_CONTENT,
                                failed_reply_metadata(self.turn_failure_reason),
                            )
                        };
                        let prose = std::mem::take(&mut self.reply_buf);
                        let content = if prose.trim().is_empty() {
                            notice.to_string()
                        } else {
                            prose
                        };
                        out.push(self.emit_agent_reply(content, metadata, true));
                        self.turn_had_reply = true;
                    } else {
                        // Non-empty Idle prose → one cloud-final AgentReply.
                        // Empty Idle after a turn was opened (tool-only, a
                        // model stop that streamed nothing, or mid-turn
                        // flushes already drained the buffer) → durable
                        // no_final_reply notice so catchup sees an agent row
                        // and UI can localize. A status change that never
                        // opened a turn still emits nothing.
                        let had_final_prose = !self.reply_buf.trim().is_empty();
                        let turn_was_open = self.current_turn_id.is_some();
                        self.flush_reply_into(&mut out, true);
                        if !had_final_prose && turn_was_open {
                            out.push(self.emit_agent_reply(
                                NO_FINAL_REPLY_AGENT_CONTENT.to_string(),
                                NO_FINAL_REPLY_METADATA_JSON.to_string(),
                                true,
                            ));
                            self.turn_had_reply = true;
                        }
                    }
                    self.turn_had_activity = false;
                    self.turn_had_reply = false;
                    self.turn_was_interrupted = false;
                    self.turn_failed = false;
                    self.turn_failure_reason = None;
                    self.turn_saw_abort_tool_result = false;
                    self.turn_detach_idle_timeout = false;
                    self.turn_detach_approval_timeout = false;
                    self.tool_names.clear();
                    self.turn_attachments.clear();
                    self.turn_attachment_urls.clear();
                    self.turn_sources.clear();
                    self.current_turn_id = None;
                }
            }
            _ => {}
        }
        out
    }

    /// Lazy turn open. Some ACP streams emit thinking/output before any
    /// StatusChange to Active (e.g. session resume), so we treat the
    /// first content-bearing event as an implicit turn boundary.
    fn ensure_turn_started(&mut self) {
        if self.current_turn_id.is_none() {
            self.current_turn_id = Some(uuid::Uuid::new_v4().to_string());
        }
    }

    fn flush_thinking_into(&mut self, out: &mut Vec<EmittedMessage>) {
        if !self.thinking_buf.is_empty() {
            out.push(EmittedMessage {
                kind: MessageKind::AgentThinking,
                content: std::mem::take(&mut self.thinking_buf),
                metadata_json: String::new(),
                turn_id: self.current_turn_id.clone().unwrap_or_default(),
                cloud_persist: false,
                attachments: Vec::new(),
                attachment_urls: Vec::new(),
            });
        }
    }

    fn flush_reply_into(&mut self, out: &mut Vec<EmittedMessage>, cloud_persist: bool) {
        if self.reply_buf.is_empty() {
            return;
        }
        let content = std::mem::take(&mut self.reply_buf);
        // Spaces and newlines are not a reply. Drop them so a tool call does
        // not publish a blank AgentReply the client can mistake for turn end.
        if content.trim().is_empty() {
            return;
        }
        if cloud_persist {
            out.push(self.emit_agent_reply(content, String::new(), true));
        } else {
            out.push(EmittedMessage {
                kind: MessageKind::AgentReply,
                content,
                metadata_json: String::new(),
                turn_id: self.current_turn_id.clone().unwrap_or_default(),
                cloud_persist: false,
                attachments: Vec::new(),
                attachment_urls: Vec::new(),
            });
        }
        self.turn_had_reply = true;
    }

    fn emit_agent_reply(
        &mut self,
        content: String,
        metadata_json: String,
        cloud_persist: bool,
    ) -> EmittedMessage {
        let citations = std::mem::take(&mut self.turn_memory_citations);
        let proposed = std::mem::take(&mut self.turn_memory_proposed_candidate_ids);
        let metadata_json = merge_memory_metadata(metadata_json, &citations, &proposed);
        EmittedMessage {
            kind: MessageKind::AgentReply,
            content,
            metadata_json: knowledge_sources::stamp(
                metadata_json,
                std::mem::take(&mut self.turn_sources),
            ),
            turn_id: self.current_turn_id.clone().unwrap_or_default(),
            cloud_persist,
            attachments: std::mem::take(&mut self.turn_attachments),
            attachment_urls: std::mem::take(&mut self.turn_attachment_urls),
        }
    }

    /// True if this emitted message should be persisted to the cloud backend.
    /// Only non-empty **turn-final** `AgentReply` rows (Active→Idle /
    /// interrupted). Mid-turn ToolUse flushes stay live + local TOML.
    pub fn cloud_persistent(msg: &EmittedMessage) -> bool {
        matches!(msg.kind, MessageKind::AgentReply)
            && msg.cloud_persist
            && (!msg.content.trim().is_empty() || !msg.attachments.is_empty())
    }

    /// English status notices (interrupt / no_final_reply) meant for agent
    /// context and catchup — channel UIs must not treat them as user-visible
    /// reply text.
    pub fn is_agent_facing_status_notice(content: &str) -> bool {
        let trimmed = content.trim_start();
        trimmed.starts_with("[Turn interrupted by user]")
            || trimmed.starts_with("[Permission approval timed out]")
            || trimmed.starts_with("[Runtime idle timeout]")
            || trimmed.starts_with("[Turn completed with no final reply]")
            || trimmed.starts_with("[Skill created in unsupported directory]")
    }

    /// Current per-turn correlation id, or `None` between turns. Read by the
    /// publish path so outgoing `Envelope`s carry `turn_id`, letting clients
    /// dedupe `output isComplete=true` events by `(runtime_id, turn_id)`
    /// across daemon-restart-renumbered sequence space.
    pub fn current_turn_id(&self) -> Option<&str> {
        self.current_turn_id.as_deref()
    }

    /// Whether this turn produced user-visible ACP activity (output, tools, …).
    pub fn turn_had_activity(&self) -> bool {
        self.turn_had_activity
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::amux;

    /// The pi runtime picks its `AcpError.message` strings so that an aborted
    /// turn routes to the interrupt rendering and a provider failure does not.
    /// Both live on the same `is_turn_abort_error` predicate, so pin the pair
    /// here — renaming either constant in isolation silently swaps how a
    /// failed turn is shown to the user.
    #[test]
    fn pi_turn_stop_reasons_route_to_the_intended_rendering() {
        use crate::runtime::pi_rpc::translate::{
            ABORTED_ERROR_MESSAGE, EXTENSION_ERROR_MESSAGE, PROVIDER_ERROR_MESSAGE,
        };
        let err = |message: &str| amux::AcpError {
            message: message.to_string(),
            details: String::new(),
        };
        assert!(is_turn_abort_error(&err(ABORTED_ERROR_MESSAGE)));
        assert!(!is_turn_abort_error(&err(PROVIDER_ERROR_MESSAGE)));
        assert!(!is_turn_abort_error(&err(EXTENSION_ERROR_MESSAGE)));
        assert_eq!(
            classify_acp_error(&err(ABORTED_ERROR_MESSAGE)),
            AcpErrorKind::UserAbort
        );
        assert_eq!(
            classify_acp_error(&err(PROVIDER_ERROR_MESSAGE)),
            AcpErrorKind::TurnFailure
        );
        assert_eq!(
            classify_acp_error(&err(EXTENSION_ERROR_MESSAGE)),
            AcpErrorKind::SideChannel
        );
    }

    fn thinking_chunk(text: &str) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::Thinking(amux::AcpThinking {
                text: text.into(),
            })),
            model: String::new(),
        }
    }

    fn output_chunk(text: &str) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::Output(amux::AcpOutput {
                text: text.into(),
                is_complete: false,
            })),
            model: String::new(),
        }
    }

    fn tool_use(id: &str, name: &str, desc: &str) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::ToolUse(amux::AcpToolUse {
                tool_id: id.into(),
                tool_name: name.into(),
                description: desc.into(),
                params: Default::default(),
                tool_kind: String::new(),
                raw_input_json: String::new(),
                raw_output_json: String::new(),
                content: vec![],
                locations: vec![],
                status: String::new(),
            })),
            model: String::new(),
        }
    }

    fn tool_use_with_params(
        id: &str,
        name: &str,
        desc: &str,
        params: impl IntoIterator<Item = (&'static str, &'static str)>,
    ) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::ToolUse(amux::AcpToolUse {
                tool_id: id.into(),
                tool_name: name.into(),
                description: desc.into(),
                params: params
                    .into_iter()
                    .map(|(key, value)| (key.to_string(), value.to_string()))
                    .collect(),
                tool_kind: String::new(),
                raw_input_json: String::new(),
                raw_output_json: String::new(),
                content: vec![],
                locations: vec![],
                status: String::new(),
            })),
            model: String::new(),
        }
    }

    fn tool_result(id: &str, success: bool, summary: &str) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::ToolResult(amux::AcpToolResult {
                tool_id: id.into(),
                success,
                summary: summary.into(),
                raw_output_json: String::new(),
                content: vec![],
            })),
            model: String::new(),
        }
    }

    fn status_change(old: amux::AgentStatus, new: amux::AgentStatus) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::StatusChange(
                amux::AcpStatusChange {
                    old_status: old as i32,
                    new_status: new as i32,
                },
            )),
            model: String::new(),
        }
    }

    fn abort_error() -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::Error(amux::AcpError {
                message: "MessageAbortedError".into(),
                details: "Aborted".into(),
            })),
            model: String::new(),
        }
    }

    fn provider_error() -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::Error(amux::AcpError {
                message: "model provider error".into(),
                details: "400 You're out of extra usage.".into(),
            })),
            model: String::new(),
        }
    }

    fn extension_error() -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::Error(amux::AcpError {
                message: crate::runtime::pi_rpc::translate::EXTENSION_ERROR_MESSAGE.into(),
                details: "This extension ctx is stale after session replacement or reload.".into(),
            })),
            model: String::new(),
        }
    }

    #[test]
    fn a_failed_turn_is_not_recorded_as_a_completed_one() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        // The provider failed before any prose: the only thing this turn
        // produced is the error itself.
        assert!(agg.ingest(&provider_error()).is_empty());

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert_eq!(emitted[0].content, FAILED_AGENT_REPLY_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"failed\""));
        // The whole point: it must not claim the turn completed successfully,
        // because this row becomes the model's context on the next turn.
        assert_ne!(emitted[0].content, NO_FINAL_REPLY_AGENT_CONTENT);
        assert!(!emitted[0].metadata_json.contains("no_final_reply"));
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn an_extension_error_does_not_fail_a_turn_that_then_answers() {
        // WeCom re-spawn after idle eviction emits `pi extension error`
        // (stale ctx) in the first 300ms. The model keeps going and writes
        // the real answer; that must land as a completed reply, not
        // `turn_status: failed` — otherwise the channel aborts the wait
        // and desktop shows "provider error" under a finished report.
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        assert!(agg.ingest(&extension_error()).is_empty());
        agg.ingest(&output_chunk("今日抖音来客数据"));

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert_eq!(emitted[0].content, "今日抖音来客数据");
        assert!(
            !emitted[0].metadata_json.contains("failed"),
            "extension noise must not stamp the answer as a provider failure: {}",
            emitted[0].metadata_json
        );
    }

    #[test]
    fn a_credit_refusal_names_its_reason_and_does_not_leak_into_the_next_turn() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&amux::AcpEvent {
            event: Some(amux::acp_event::Event::Error(amux::AcpError {
                message: "model provider error".into(),
                details: r#"402: {"code":"insufficient_credits","message":"the team's credit balance is exhausted"}"#.into(),
            })),
            model: String::new(),
        });
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        let md: serde_json::Value = serde_json::from_str(&emitted[0].metadata_json).unwrap();
        assert_eq!(md["turn_status"], "failed");
        assert_eq!(md["failure_reason"], "insufficient_credits");

        // A later ordinary provider failure carries no stale reason.
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&provider_error());
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted[0].metadata_json, r#"{"turn_status":"failed"}"#);
    }

    #[test]
    fn a_moderation_block_names_its_reason() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&amux::AcpEvent {
            event: Some(amux::acp_event::Event::Error(amux::AcpError {
                message: "model provider error".into(),
                details: "400 Output data may contain inappropriate content.".into(),
            })),
            model: String::new(),
        });
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        let md: serde_json::Value = serde_json::from_str(&emitted[0].metadata_json).unwrap();
        assert_eq!(md["turn_status"], "failed");
        assert_eq!(md["failure_reason"], "content_moderation");
    }

    #[test]
    fn a_failed_turn_with_partial_prose_keeps_what_was_generated() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&output_chunk("half an ans"));
        agg.ingest(&provider_error());

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        // The user must still see the text the model did produce, while the
        // status marks the turn as failed.
        assert_eq!(emitted[0].content, "half an ans");
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"failed\""));
    }

    #[test]
    fn a_user_interrupt_outranks_a_provider_failure() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&provider_error());
        agg.ingest(&abort_error());

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        // What the user did outranks what the provider did: they pressed stop.
        assert_eq!(emitted[0].content, INTERRUPTED_AGENT_REPLY_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"interrupted\""));
    }

    #[test]
    fn idle_detach_with_pending_approval_stamps_approval_timeout() {
        let mut agg = TurnAggregator::new();
        agg.mark_idle_timeout_detach(true);
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].content, APPROVAL_TIMEOUT_AGENT_REPLY_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"approval_timeout\""));
    }

    #[test]
    fn idle_detach_without_pending_approval_stamps_idle_timeout() {
        let mut agg = TurnAggregator::new();
        agg.mark_idle_timeout_detach(false);
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].content, IDLE_TIMEOUT_AGENT_REPLY_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"idle_timeout\""));
    }

    #[test]
    fn a_failure_does_not_leak_into_the_next_turn() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&provider_error());
        agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));

        // A fresh turn that succeeds must not inherit the previous failure.
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&output_chunk("all good"));
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].content, "all good");
        assert_eq!(emitted[0].metadata_json, "");
    }

    #[test]
    fn aggregates_thinking_then_reply_at_turn_end() {
        let mut agg = TurnAggregator::new();
        assert!(agg.ingest(&thinking_chunk("Let me ")).is_empty());
        assert!(agg.ingest(&thinking_chunk("think...")).is_empty());
        assert!(agg.ingest(&output_chunk("The ")).is_empty());
        assert!(agg.ingest(&output_chunk("answer is 579.")).is_empty());

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 2);
        assert_eq!(emitted[0].kind, MessageKind::AgentThinking);
        assert_eq!(emitted[0].content, "Let me think...");
        assert_eq!(emitted[1].kind, MessageKind::AgentReply);
        assert_eq!(emitted[1].content, "The answer is 579.");
        assert!(emitted[1].cloud_persist);
        assert!(TurnAggregator::cloud_persistent(&emitted[1]));
    }

    #[test]
    fn tool_call_interrupts_and_flushes_thinking_and_reply() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&thinking_chunk("Need to read a file"));
        agg.ingest(&output_chunk("I'll use the Read tool."));
        let emitted = agg.ingest(&tool_use("t1", "Read", "{file:foo}"));

        assert_eq!(emitted.len(), 3);
        assert_eq!(emitted[0].kind, MessageKind::AgentThinking);
        assert_eq!(emitted[1].kind, MessageKind::AgentReply);
        assert!(!emitted[1].cloud_persist);
        assert!(!TurnAggregator::cloud_persistent(&emitted[1]));
        assert_eq!(emitted[2].kind, MessageKind::AgentToolCall);
        assert!(emitted[2].content.contains("Read"));
        assert!(emitted[2].metadata_json.contains("\"tool_id\":\"t1\""));
    }

    fn push_deltas(agg: &mut TurnAggregator, text: &str, thinking: bool) {
        for chunk in text.chars().collect::<Vec<_>>().chunks(4) {
            let piece: String = chunk.iter().collect();
            let event = if thinking {
                thinking_chunk(&piece)
            } else {
                output_chunk(&piece)
            };
            assert!(
                agg.ingest(&event).is_empty(),
                "deltas stay in memory until a tool or turn end"
            );
        }
    }

    /// #1877. The live dock paints every acp delta. A thread message is only
    /// the AgentReply flushed when a tool starts. Thinking is flushed next to
    /// it, but it is not an AgentReply, so the publish path never turns it
    /// into `message.created` and it never reaches the cloud.
    ///
    /// The captured log flushed a 263-byte `message.created` at the tool
    /// boundary after ~90s of small acp deltas. A thinking stream plus a short
    /// reply produces that shape. The same bytes as Output would be inside
    /// the AgentReply.
    #[test]
    fn long_thinking_before_tool_is_not_the_agent_reply() {
        let mut agg = TurnAggregator::new();
        let long = "报销规则说明".repeat(80);
        assert!(long.len() > 263);
        push_deltas(&mut agg, &long, true);
        let short = "我先查一下。";
        assert!(agg.ingest(&output_chunk(short)).is_empty());

        let emitted = agg.ingest(&tool_use("t1", "Read", "rules"));
        let replies: Vec<_> = emitted
            .iter()
            .filter(|m| m.kind == MessageKind::AgentReply)
            .collect();
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0].content, short);
        assert!(!replies[0].content.contains("报销规则"));
        assert!(!replies[0].cloud_persist);
        assert!(!TurnAggregator::cloud_persistent(replies[0]));

        let thinking: Vec<_> = emitted
            .iter()
            .filter(|m| m.kind == MessageKind::AgentThinking)
            .collect();
        assert_eq!(thinking.len(), 1);
        assert_eq!(thinking[0].content, long);
        assert_ne!(thinking[0].kind, MessageKind::AgentReply);
        assert!(!TurnAggregator::cloud_persistent(thinking[0]));
    }

    #[test]
    fn long_output_before_tool_is_handed_off_whole() {
        let mut agg = TurnAggregator::new();
        let long = "报销规则说明".repeat(80);
        push_deltas(&mut agg, &long, false);

        let emitted = agg.ingest(&tool_use("t1", "Read", "rules"));
        let replies: Vec<_> = emitted
            .iter()
            .filter(|m| m.kind == MessageKind::AgentReply)
            .collect();
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0].content, long);
        assert!(!replies[0].cloud_persist);
        assert!(!TurnAggregator::cloud_persistent(replies[0]));
    }

    #[test]
    fn tool_call_metadata_preserves_params() {
        let mut agg = TurnAggregator::new();
        let emitted = agg.ingest(&tool_use_with_params(
            "t1",
            "Bash",
            "Execute ps command",
            [("command", "ps aux")],
        ));

        assert_eq!(emitted.len(), 1);
        let metadata: serde_json::Value = serde_json::from_str(&emitted[0].metadata_json).unwrap();
        assert_eq!(metadata["params"]["command"], "ps aux");
    }

    #[test]
    fn tool_result_emits_immediately() {
        let mut agg = TurnAggregator::new();
        let emitted = agg.ingest(&tool_result("t1", true, "file content here"));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentToolResult);
        assert_eq!(emitted[0].content, "file content here");
        assert!(emitted[0].metadata_json.contains("\"success\":true"));
    }

    #[test]
    fn whitespace_before_tool_is_dropped_and_idle_still_notices() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&output_chunk(" \n\t "));
        let mid = agg.ingest(&tool_use("t1", "bash", "pwd"));
        assert!(
            mid.iter().all(|m| m.kind != MessageKind::AgentReply),
            "whitespace is not a mid-turn reply: {mid:?}"
        );
        assert_eq!(mid.len(), 1);
        assert_eq!(mid[0].kind, MessageKind::AgentToolCall);

        agg.ingest(&tool_result("t1", true, "/tmp"));
        let idle = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(idle.len(), 1);
        assert_eq!(idle[0].content, NO_FINAL_REPLY_AGENT_CONTENT);
        assert!(idle[0].cloud_persist);
    }

    #[test]
    fn tool_only_turn_emits_no_final_reply_notice_at_idle() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&thinking_chunk("Need todos"));
        agg.ingest(&tool_use("t1", "todowrite", "{}"));
        agg.ingest(&tool_result("t1", true, "ok"));

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert_eq!(emitted[0].content, NO_FINAL_REPLY_AGENT_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"no_final_reply\""));
        assert!(emitted[0].cloud_persist);
        assert!(!emitted[0].turn_id.is_empty());
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn abort_shaped_tool_result_marks_turn_interrupted_at_idle() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&tool_use("t1", "bash", "sleep 30"));
        agg.ingest(&tool_result("t1", false, "aborted"));

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"interrupted\""));
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn empty_prose_idle_is_cloud_persistent_via_no_final_reply_notice() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&thinking_chunk("Need todos"));
        agg.ingest(&tool_use("t1", "todowrite", "{}"));
        agg.ingest(&tool_result("t1", true, "ok"));

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn interrupted_tool_only_turn_emits_durable_agent_reply() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        let tool_emitted = agg.ingest(&tool_use("t1", "bash", "sleep 10"));
        assert_eq!(tool_emitted.len(), 1);
        assert_eq!(tool_emitted[0].kind, MessageKind::AgentToolCall);
        assert!(agg.ingest(&abort_error()).is_empty());

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert_eq!(emitted[0].content, INTERRUPTED_AGENT_REPLY_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"interrupted\""));
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn interrupted_turn_with_partial_reply_keeps_prose_content() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&output_chunk("partial answer"));
        assert!(agg.ingest(&abort_error()).is_empty());

        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert_eq!(emitted[0].content, "partial answer");
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"interrupted\""));
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn turn_end_with_empty_buffers_emits_nothing() {
        let mut agg = TurnAggregator::new();
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert!(emitted.is_empty());
    }

    #[test]
    fn opened_turn_that_streams_nothing_emits_no_final_reply_notice() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, MessageKind::AgentReply);
        assert_eq!(emitted[0].content, NO_FINAL_REPLY_AGENT_CONTENT);
        assert!(emitted[0]
            .metadata_json
            .contains("\"turn_status\":\"no_final_reply\""));
        assert!(emitted[0].cloud_persist);
        assert!(TurnAggregator::cloud_persistent(&emitted[0]));
    }

    #[test]
    fn unrelated_status_changes_do_not_flush() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&output_chunk("partial"));
        let emitted = agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        assert!(emitted.is_empty());
    }

    #[test]
    fn multi_tool_turn_emits_in_order() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&output_chunk("First, "));
        let r1 = agg.ingest(&tool_use("t1", "Read", "{}"));
        assert_eq!(r1.len(), 2); // reply flush + tool call
        assert_eq!(r1[0].kind, MessageKind::AgentReply);
        assert!(!r1[0].cloud_persist);
        assert_eq!(r1[1].kind, MessageKind::AgentToolCall);

        let r2 = agg.ingest(&tool_result("t1", true, "done"));
        assert_eq!(r2.len(), 1);
        assert_eq!(r2[0].kind, MessageKind::AgentToolResult);

        agg.ingest(&output_chunk("then "));
        let r3 = agg.ingest(&tool_use("t2", "Edit", "{}"));
        assert_eq!(r3.len(), 2);
        assert_eq!(r3[0].kind, MessageKind::AgentReply);
        assert_eq!(r3[0].content, "then ");
        assert!(!r3[0].cloud_persist);
        assert!(!TurnAggregator::cloud_persistent(&r3[0]));
        assert_eq!(r3[1].kind, MessageKind::AgentToolCall);

        let r4 = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(r4.len(), 1);
        assert_eq!(r4[0].kind, MessageKind::AgentReply);
        assert_eq!(r4[0].content, NO_FINAL_REPLY_AGENT_CONTENT);
        assert!(r4[0].cloud_persist);
        assert!(TurnAggregator::cloud_persistent(&r4[0]));
    }

    #[test]
    fn only_idle_final_reply_is_cloud_persistent() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&output_chunk("mid "));
        let mid = agg.ingest(&tool_use("t1", "Bash", "pwd"));
        assert_eq!(mid[0].kind, MessageKind::AgentReply);
        assert_eq!(mid[0].content, "mid ");
        assert!(!mid[0].cloud_persist);
        assert!(!TurnAggregator::cloud_persistent(&mid[0]));

        agg.ingest(&tool_result("t1", true, "/tmp"));
        agg.ingest(&output_chunk("final answer"));
        let idle = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(idle.len(), 1);
        assert_eq!(idle[0].kind, MessageKind::AgentReply);
        assert_eq!(idle[0].content, "final answer");
        assert!(idle[0].cloud_persist);
        assert!(TurnAggregator::cloud_persistent(&idle[0]));
    }

    #[test]
    fn mid_flush_then_idle_without_prose_emits_no_final_reply_notice() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&output_chunk("mid "));
        let mid = agg.ingest(&tool_use("t1", "Bash", "pwd"));
        assert!(!TurnAggregator::cloud_persistent(&mid[0]));
        agg.ingest(&tool_result("t1", true, "/tmp"));

        let idle = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(idle.len(), 1);
        assert_eq!(idle[0].content, NO_FINAL_REPLY_AGENT_CONTENT);
        assert!(idle[0]
            .metadata_json
            .contains("\"turn_status\":\"no_final_reply\""));
        assert!(TurnAggregator::cloud_persistent(&idle[0]));
    }

    #[test]
    fn pages_read_this_turn_ride_on_the_final_reply_only() {
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&tool_use("k", "knowledge_read", "read"));
        agg.ingest(&tool_result(
            "k",
            true,
            r#"{"chunks":[{"sourceRef":"kb:v1:a.md","path":"a.md","title":"A","contentHash":"h"}]}"#,
        ));
        agg.ingest(&output_chunk("年假十天"));
        let end = status_change(amux::AgentStatus::Active, amux::AgentStatus::Idle);
        let reply = agg.ingest(&end);
        let metadata: serde_json::Value = serde_json::from_str(&reply[0].metadata_json).unwrap();
        assert_eq!(metadata["knowledge"]["sources"][0]["path"], "a.md");

        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&output_chunk("好的"));
        assert_eq!(agg.ingest(&end)[0].metadata_json, "", "not carried over");
    }

    #[test]
    fn session_attach_file_result_rides_on_turn_final_agent_reply() {
        let json = r#"{"ok":true,"fileName":"r.pdf","mimeType":"application/pdf","size":9,"storagePath":"t/s/r.pdf","url":"https://x/r.pdf"}"#;
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&tool_use("att-1", "session_attach_file", "upload"));
        agg.ingest(&tool_result("att-1", true, json));
        agg.ingest(&output_chunk("done"));
        let idle = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(idle.len(), 1);
        assert_eq!(idle[0].content, "done");
        assert_eq!(idle[0].attachments.len(), 1);
        assert_eq!(idle[0].attachments[0].filename, "r.pdf");
        assert_eq!(idle[0].attachment_urls, vec!["https://x/r.pdf"]);
        assert!(TurnAggregator::cloud_persistent(&idle[0]));
    }

    #[test]
    fn memory_tools_citations_and_candidates_ride_on_turn_final_agent_reply() {
        let search_json = r#"{"hits":[{"id":"mem-1","category":"glossary","scope":"team","content":"有效客流不含免费体验券"}]}"#;
        let propose_json = r#"{"action":"candidate_created","candidate":{"id":"cand-9"}}"#;
        let mut agg = TurnAggregator::new();
        agg.ingest(&status_change(
            amux::AgentStatus::Idle,
            amux::AgentStatus::Active,
        ));
        agg.ingest(&tool_use("m-1", "mcp__teamclu-introspect__memory_search", "search"));
        agg.ingest(&tool_result("m-1", true, search_json));
        agg.ingest(&tool_use("m-2", "teamclu-introspect/memory_propose", "propose"));
        agg.ingest(&tool_result("m-2", true, propose_json));
        agg.ingest(&output_chunk("已按最新口径整理完毕。"));
        let idle = agg.ingest(&status_change(
            amux::AgentStatus::Active,
            amux::AgentStatus::Idle,
        ));
        assert_eq!(idle.len(), 1);
        assert!(TurnAggregator::cloud_persistent(&idle[0]));
        let md: serde_json::Value = serde_json::from_str(&idle[0].metadata_json).unwrap();
        assert_eq!(md["memory"]["citations"][0]["memoryId"], "mem-1");
        assert_eq!(md["memory"]["proposedCandidateIds"][0], "cand-9");
        assert_eq!(
            extract_memory_citation_ids(&idle[0].metadata_json),
            vec!["mem-1".to_string()]
        );
    }
}
