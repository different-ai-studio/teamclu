//! Collab quote → agent prompt (same framing as channel `compose_prompt`).

const MAX_QUOTE_CHARS: usize = 2_000;

/// Wrap a quoted parent + the user's current text the way channel inbound does.
pub(crate) fn compose_quoted_prompt(quoted_text: Option<&str>, body: &str) -> String {
    let quoted = quoted_text.map(str::trim).filter(|q| !q.is_empty());
    match quoted {
        Some(q) => format!("[Quoted message]\n{q}\n[End quoted message]\n\n{body}"),
        None => body.to_string(),
    }
}

/// `sender: content` line for the quote block; truncates long bodies.
pub(crate) fn format_quoted_snippet(sender_display: &str, content: &str) -> String {
    let sender = sender_display.trim();
    let body = truncate_quote_body(content.trim());
    if sender.is_empty() {
        body
    } else if body.is_empty() {
        sender.to_string()
    } else {
        format!("{sender}: {body}")
    }
}

fn truncate_quote_body(content: &str) -> String {
    if content.chars().count() <= MAX_QUOTE_CHARS {
        return content.to_string();
    }
    let trimmed: String = content.chars().take(MAX_QUOTE_CHARS.saturating_sub(1)).collect();
    format!("{trimmed}…")
}

#[derive(Debug, Clone)]
pub(crate) struct QuoteSnippet {
    /// Owning session — reject cross-session quote injection.
    pub session_id: String,
    pub sender_display: String,
    pub content: String,
}

impl QuoteSnippet {
    pub fn as_quoted_text(&self) -> String {
        format_quoted_snippet(&self.sender_display, &self.content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compose_without_quote_is_body() {
        assert_eq!(compose_quoted_prompt(None, "hi"), "hi");
        assert_eq!(compose_quoted_prompt(Some("  "), "hi"), "hi");
    }

    #[test]
    fn compose_with_quote_matches_channel_framing() {
        let out = compose_quoted_prompt(Some("Alice: earlier"), "please revise");
        assert!(out.starts_with("[Quoted message]\nAlice: earlier\n[End quoted message]\n\n"));
        assert!(out.ends_with("please revise"));
    }

    #[test]
    fn truncates_long_quote_body() {
        let long = "x".repeat(MAX_QUOTE_CHARS + 50);
        let snip = format_quoted_snippet("Bob", &long);
        assert!(snip.chars().count() <= "Bob: ".chars().count() + MAX_QUOTE_CHARS);
        assert!(snip.ends_with('…'));
    }
}
