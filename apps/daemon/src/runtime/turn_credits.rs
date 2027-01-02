//! In-memory sum of gateway credits for the turn currently open on a session.
//!
//! The AI proxy adds each chat completion as its response finishes. The turn
//! writer takes the sum when the turn-final `AGENT_REPLY` is persisted. A miss
//! means the reply is stored without a credits field; the turn itself is
//! unchanged.

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;

#[derive(Clone, Default)]
pub struct TurnCreditLedger {
    inner: Arc<Mutex<HashMap<String, u64>>>,
}

impl TurnCreditLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add(&self, teamclu_session_id: &str, credits: u64) {
        let session = teamclu_session_id.trim();
        if session.is_empty() || credits == 0 {
            return;
        }
        let mut guard = self.inner.lock();
        let slot = guard.entry(session.to_string()).or_insert(0);
        *slot = slot.saturating_add(credits);
    }

    /// Credits accumulated since the previous take, if any were recorded.
    pub fn take(&self, teamclu_session_id: &str) -> Option<u64> {
        let session = teamclu_session_id.trim();
        if session.is_empty() {
            return None;
        }
        self.inner
            .lock()
            .remove(session)
            .filter(|credits| *credits > 0)
    }
}

/// Stamp `metadata.credits` onto an agent reply. Leaves the original JSON
/// unchanged when it cannot be parsed as an object.
pub fn stamp_credits(metadata_json: &str, credits: u64) -> String {
    let mut root: serde_json::Value =
        serde_json::from_str(metadata_json).unwrap_or_else(|_| serde_json::json!({}));
    if !root.is_object() {
        root = serde_json::json!({});
    }
    root["credits"] = serde_json::json!(credits);
    root.to_string()
}

pub fn is_team_tier_model(model: &str) -> bool {
    let trimmed = model.trim();
    let id = trimmed.strip_prefix("team/").unwrap_or(trimmed);
    matches!(id, "default" | "pro" | "max")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_then_take_clears() {
        let ledger = TurnCreditLedger::new();
        ledger.add("sess-1", 10);
        ledger.add("sess-1", 5);
        ledger.add("sess-2", 7);
        assert_eq!(ledger.take("sess-1"), Some(15));
        assert_eq!(ledger.take("sess-1"), None);
        assert_eq!(ledger.take("sess-2"), Some(7));
    }

    #[test]
    fn stamps_credits_onto_existing_metadata() {
        let stamped = stamp_credits(r#"{"turn_status":"completed"}"#, 42);
        let value: serde_json::Value = serde_json::from_str(&stamped).unwrap();
        assert_eq!(value["turn_status"], "completed");
        assert_eq!(value["credits"], 42);
    }

    #[test]
    fn recognizes_team_tier_model_refs() {
        assert!(is_team_tier_model("team/pro"));
        assert!(is_team_tier_model("max"));
        assert!(!is_team_tier_model("anthropic/claude"));
        assert!(!is_team_tier_model("team/image"));
    }
}
