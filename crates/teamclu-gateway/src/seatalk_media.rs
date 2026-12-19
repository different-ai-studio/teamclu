//! Side-effect-free parse of one SeaTalk message object.
//!
//! Callers unwrap their own envelope. A private callback nests the message
//! under `event.message`, `get_message` returns the same fields at the top
//! level, and thread history repeats them inside `thread_messages`. Those
//! wrappers are not interchangeable.
//!
//! `media_text` is a caption plus an ordered `media_list`. Image bytes come
//! only from `type == "image"` and that item's `content` URL. Caption text
//! prefers a non-empty `plain_text`, then `content`. Mention stripping stays
//! with the caller: current input and history strip a leading `@`, quotes do
//! not.

use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ParsedImage {
    /// Index in `media_list`, not the index among images that survived parsing.
    pub index: usize,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OrderedPart {
    Image(ParsedImage),
    Note(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ParsedMessage {
    pub tag: String,
    /// Caption or text. Mentions are still in the string.
    pub text: String,
    parts: Vec<OrderedPart>,
}

impl ParsedMessage {
    pub(super) fn images(&self) -> impl Iterator<Item = &ParsedImage> {
        self.parts.iter().filter_map(|part| match part {
            OrderedPart::Image(image) => Some(image),
            OrderedPart::Note(_) => None,
        })
    }

    pub(super) fn image_count(&self) -> usize {
        self.parts
            .iter()
            .filter(|part| matches!(part, OrderedPart::Image(_)))
            .count()
    }

    pub(super) fn issue_count(&self) -> usize {
        self.parts
            .iter()
            .filter(|part| matches!(part, OrderedPart::Note(_)))
            .count()
    }
}

/// Filename for one image inside a `media_text` message.
///
/// The digest covers the full message id and the original media-list index, so
/// two images in one message do not collide and a long id is not truncated.
/// The extension matches the `.jpg` already used for SeaTalk image names;
/// downloads are deferred for the current input, before a content type exists.
pub(super) fn media_image_filename(message_id: &str, index: usize) -> String {
    let digest = md5::compute(format!("{message_id}\u{1f}{index}"));
    format!("image-{digest:x}.jpg")
}

/// Caption and ordered markers. `caption` is used as given: the caller decides
/// whether a leading `@` has already been removed.
pub(super) fn media_text_body(caption: &str, message_id: &str, parsed: &ParsedMessage) -> String {
    let mut lines = Vec::new();
    if !caption.is_empty() {
        lines.push(caption.to_string());
    }
    for part in &parsed.parts {
        match part {
            OrderedPart::Image(image) => lines.push(format!(
                "[image: {}]",
                media_image_filename(message_id, image.index)
            )),
            OrderedPart::Note(note) => lines.push(note.clone()),
        }
    }
    lines.join("\n")
}

pub(super) fn parse_message(message: &Value) -> ParsedMessage {
    let tag = message["tag"].as_str().unwrap_or("").to_string();
    if tag == "media_text" {
        let (text, parts) = parse_media_text(message.get("media_text"));
        return ParsedMessage { tag, text, parts };
    }
    ParsedMessage {
        tag,
        text: text_body(message),
        parts: Vec::new(),
    }
}

fn parse_media_text(media_text: Option<&Value>) -> (String, Vec<OrderedPart>) {
    let Some(media_text) = media_text.filter(|value| value.is_object()) else {
        return (String::new(), Vec::new());
    };
    let text = caption_body(&media_text["caption"]);
    let mut parts = Vec::new();
    match media_text.get("media_list") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                parts.push(parse_media_item(index, item));
            }
        }
        Some(_) => parts.push(OrderedPart::Note(
            "[image unavailable: malformed media list]".to_string(),
        )),
    }
    (text, parts)
}

fn parse_media_item(index: usize, item: &Value) -> OrderedPart {
    let Some(item) = item.as_object() else {
        return OrderedPart::Note("[image unavailable: malformed media item]".to_string());
    };
    let kind = item
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if kind.is_empty() {
        return OrderedPart::Note("[image unavailable: malformed media item]".to_string());
    }
    if kind != "image" {
        return OrderedPart::Note(format!(
            "[image unavailable: unsupported {}]",
            safe_media_kind(kind)
        ));
    }
    match http_url(item.get("content").and_then(Value::as_str)) {
        Some(url) => OrderedPart::Image(ParsedImage { index, url }),
        None => OrderedPart::Note("[image unavailable: no download url]".to_string()),
    }
}

fn caption_body(caption: &Value) -> String {
    let plain = caption["plain_text"].as_str();
    let content = caption["content"].as_str();
    match (plain, content) {
        (Some(plain), _) if !plain.trim().is_empty() => plain.to_string(),
        (_, Some(content)) => content.to_string(),
        (Some(plain), _) => plain.to_string(),
        _ => String::new(),
    }
}

/// `text` messages keep the historical choice: a present `plain_text` wins
/// even when it is empty. `media_text` captions do not use this function.
fn text_body(message: &Value) -> String {
    message["text"]["plain_text"]
        .as_str()
        .or_else(|| message["text"]["content"].as_str())
        .unwrap_or("")
        .to_string()
}

fn http_url(value: Option<&str>) -> Option<String> {
    let url = value.map(str::trim).filter(|url| !url.is_empty())?;
    if url.chars().any(char::is_whitespace) {
        return None;
    }
    if url.starts_with("https://") || url.starts_with("http://") {
        Some(url.to_string())
    } else {
        None
    }
}

fn safe_media_kind(kind: &str) -> String {
    let cleaned: String = kind
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(24)
        .collect();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}
