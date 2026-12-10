//! Recognise a provider's content-moderation refusal inside a turn error.
//!
//! Domestic providers (DeepSeek, DashScope and relays in front of them) answer
//! 400 with "Output data may contain inappropriate content." when their filter
//! blocks a completion — often ordinary business content such as meeting
//! minutes. A retry with the same content is blocked again, so the generic
//! "provider error, please retry" notice is the wrong advice.
//!
//! The AI gateway fails a `failover` tier over to its next route on these, and
//! when no route is left it answers with the code `upstream_content_blocked`
//! (`services/ai-gateway/src/upstream.ts`). A single-route tier, or a
//! provider reached without the gateway, passes the vendor's own words through,
//! so the vendor markers are matched as well. Same markers as the gateway's
//! `MODERATION_TEXT` (`services/ai-gateway/src/key-pool.ts`) and the frontend
//! twin `packages/app/src/lib/agent/content-moderation.ts`; keep the three in
//! step.

/// Stable reason code, written into `metadata.failure_reason` on a failed
/// AGENT_REPLY so every client can render the cause after a reload.
pub const CONTENT_MODERATION: &str = "content_moderation";

/// Markers, compared with case and the separators `_`, `-` and whitespace
/// removed — so `content_filter`, `content filter` and `ContentFilter` match.
const MARKERS: &[&str] = &[
    "upstreamcontentblocked",
    "inappropriatecontent",
    "contentfilter",
    "datainspection",
    "sensitivecontent",
    "moderationblocked",
    "moderationrejected",
    "moderationfailed",
];

/// Whether `text` is a provider content-moderation refusal.
pub fn detect(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let squashed: String = text
        .chars()
        .filter(|c| !(c.is_whitespace() || *c == '_' || *c == '-'))
        .flat_map(char::to_lowercase)
        .collect();
    MARKERS.iter().any(|m| squashed.contains(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_vendor_refusals_and_the_gateway_code() {
        for text in [
            "400 Output data may contain inappropriate content.",
            r#"400: {"error":{"code":"upstream_content_blocked","message":"…"}}"#,
            r#"{"error":{"code":"content_filter","message":"blocked"}}"#,
            r#"{"code":"DataInspectionFailed","message":"Output data may contain inappropriate content."}"#,
            "Response may contain sensitive content",
            r#"{"error":{"code":"moderation_blocked"}}"#,
        ] {
            assert!(detect(text), "{text}");
        }
    }

    #[test]
    fn ignores_other_provider_errors() {
        for text in [
            "",
            "400 missing required parameter: messages",
            r#"402: {"code":"insufficient_credits"}"#,
            "503 upstream unavailable",
            "The model finished without text, reasoning, or tool calls.",
        ] {
            assert!(!detect(text), "{text}");
        }
    }
}
