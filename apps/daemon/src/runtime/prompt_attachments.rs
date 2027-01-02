//! Resolve session attachment URLs into runtime-ready payloads.
//!
//! Cloud clients upload attachments to storage and pass HTTPS URLs in
//! `attachment_urls`. Images are inlined as data URLs for the pi `images`
//! field. Non-image files are downloaded to
//! `<amuxd home>/teams/<team>/state/attachments/<original name>`. A second
//! file with the same name gets a short suffix before the extension. The
//! agent prompt names that on-disk file and its path. The stored chat
//! message is left unchanged.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use tracing::warn;

static IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "ico", "heic", "heif",
];

/// Longest edge cap for images inlined into prompts.
const PROMPT_IMAGE_MAX_DIMENSION: u32 = 2048;
/// Images at or below this byte size are inlined as-is.
const PROMPT_IMAGE_SKIP_BELOW_BYTES: usize = 512 * 1024;

/// A storage URL resolved for prompt delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedAttachment {
    /// Image bytes encoded as `data:{mime};base64,...`.
    Image {
        source_url: String,
        data_url: String,
        mime: String,
        filename: Option<String>,
    },
    /// Non-image file saved under `<state>/attachments/`.
    LocalFile {
        source_url: String,
        path: String,
        filename: String,
        mime: String,
    },
    /// Non-image file referenced by its original HTTPS URL (download failed).
    Link {
        source_url: String,
        url: String,
        filename: String,
        mime: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEntry {
    pub source_url: String,
    pub attachment: ResolvedAttachment,
}

/// Non-image attachments above this size are rejected before caching.
const MAX_NON_IMAGE_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

/// Return the (path-without-query, extension) for a URL.
pub fn path_and_ext(url: &str) -> (&str, String) {
    let path = url.split('?').next().unwrap_or(url);
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    (path, ext)
}

pub fn mime_from_ext(ext: &str) -> &'static str {
    match ext {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "pdf" => "application/pdf",
        "txt" | "md" => "text/plain",
        _ => "application/octet-stream",
    }
}

fn filename_from_path(path: &str) -> String {
    path.rsplit('/').next().unwrap_or("attachment").to_string()
}

pub fn format_data_url(mime: &str, bytes: &[u8]) -> String {
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{mime};base64,{data}")
}

fn attachment_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("attachment reqwest client")
    })
}

const INDEX_FILE: &str = ".index.json";
const ATTACHMENT_INSTRUCTION: &str =
    "This message includes this file. See the path for its location.";

fn index_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn attachments_dir() -> PathBuf {
    if cfg!(test) {
        std::env::temp_dir().join("amuxd-test-attachments")
    } else {
        crate::config::layout::active_state_dir().join("attachments")
    }
}

/// Stable cache identity — ignores signed-URL query tokens and fragments.
fn attachment_cache_key(url: &str) -> String {
    let without_fragment = url.split('#').next().unwrap_or(url);
    without_fragment
        .split('?')
        .next()
        .unwrap_or(without_fragment)
        .to_string()
}

fn short_hash(value: &str) -> String {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    let hash = format!("{:x}", hasher.finish());
    hash[..8.min(hash.len())].to_string()
}

/// Last path segment, with characters Windows cannot store replaced.
fn safe_attachment_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    let mut out = String::new();
    for c in base.chars() {
        if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            if !out.ends_with('_') {
                out.push('_');
            }
        } else {
            out.push(c);
        }
    }
    let out = out.trim().trim_matches(['.', ' ']).trim().to_string();
    if out.is_empty() || out == INDEX_FILE {
        "file".to_string()
    } else {
        out
    }
}

fn with_disambiguator(filename: &str, suffix: &str) -> String {
    match filename.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            format!("{stem}-{suffix}.{ext}")
        }
        _ => format!("{filename}-{suffix}"),
    }
}

fn disk_name_taken(dir: &Path, index: &HashMap<String, String>, key: &str, name: &str) -> bool {
    if name.is_empty() || name == INDEX_FILE || name == "." || name == ".." {
        return true;
    }
    if index.iter().any(|(k, v)| k != key && v == name) {
        return true;
    }
    dir.join(name).is_file() && index.get(key).map(String::as_str) != Some(name)
}

fn allocate_disk_name(
    dir: &Path,
    index: &HashMap<String, String>,
    key: &str,
    preferred: &str,
) -> String {
    if let Some(existing) = index.get(key) {
        if !existing.is_empty() && existing != INDEX_FILE {
            return existing.clone();
        }
    }
    let preferred = safe_attachment_filename(preferred);
    let hash = short_hash(key);
    for n in 0..1000 {
        let candidate = if n == 0 {
            preferred.clone()
        } else if n == 1 {
            with_disambiguator(&preferred, &hash)
        } else {
            with_disambiguator(&preferred, &format!("{hash}-{n}"))
        };
        if !disk_name_taken(dir, index, key, &candidate) {
            return candidate;
        }
    }
    with_disambiguator(&preferred, &format!("{hash}-1000"))
}

async fn load_index(dir: &Path) -> HashMap<String, String> {
    let raw = match tokio::fs::read_to_string(dir.join(INDEX_FILE)).await {
        Ok(raw) => raw,
        Err(_) => return HashMap::new(),
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

async fn save_index(dir: &Path, index: &HashMap<String, String>) -> anyhow::Result<()> {
    let raw = serde_json::to_string(index)?;
    tokio::fs::write(dir.join(INDEX_FILE), raw).await?;
    Ok(())
}

async fn file_is_usable(path: &Path) -> bool {
    let Ok(meta) = tokio::fs::metadata(path).await else {
        return false;
    };
    meta.is_file() && meta.len() > 0 && meta.len() <= MAX_NON_IMAGE_ATTACHMENT_BYTES as u64
}

fn local_file(url: &str, path: &Path, filename: &str, ext: &str) -> ResolvedAttachment {
    ResolvedAttachment::LocalFile {
        source_url: url.to_string(),
        path: path.to_string_lossy().into_owned(),
        filename: filename.to_string(),
        mime: mime_from_ext(ext).to_string(),
    }
}

fn preferred_name<'a>(url: &str, names: &'a HashMap<String, String>) -> Option<&'a str> {
    if let Some(name) = names.get(url) {
        return Some(name.as_str());
    }
    let key = attachment_cache_key(url);
    names
        .iter()
        .find(|(candidate, _)| attachment_cache_key(candidate) == key)
        .map(|(_, name)| name.as_str())
}

/// True when the URL path looks like an image we must inline as a data URL.
pub fn is_image_attachment_url(url: &str) -> bool {
    IMAGE_EXTS.contains(&path_and_ext(url).1.as_str())
}

/// Download and resolve attachment URLs. On fetch/decode failure, falls back
/// to the original HTTPS link so text backends still see the reference.
/// `names` maps a source URL to the display name parsed from the prompt token.
pub async fn resolve_all(urls: &[String], names: &HashMap<String, String>) -> Vec<ResolvedEntry> {
    let mut out = Vec::with_capacity(urls.len());
    for url in urls {
        match resolve_one(url, preferred_name(url, names)).await {
            Ok(attachment) => out.push(ResolvedEntry {
                source_url: url.clone(),
                attachment,
            }),
            Err(err) => {
                warn!(url = %url, err = %err, "attachment fetch failed; using remote link fallback");
                let (path, ext) = path_and_ext(url);
                out.push(ResolvedEntry {
                    source_url: url.clone(),
                    attachment: ResolvedAttachment::Link {
                        source_url: url.clone(),
                        url: url.clone(),
                        filename: filename_from_path(path),
                        mime: mime_from_ext(&ext).to_string(),
                    },
                });
            }
        }
    }
    out
}

async fn resolve_one(
    url: &str,
    preferred_name: Option<&str>,
) -> anyhow::Result<ResolvedAttachment> {
    if url.starts_with("data:") {
        let mime = url
            .strip_prefix("data:")
            .and_then(|rest| rest.split(';').next())
            .unwrap_or("application/octet-stream")
            .to_string();
        return Ok(ResolvedAttachment::Image {
            source_url: url.to_string(),
            data_url: url.to_string(),
            mime,
            filename: None,
        });
    }

    let (path, ext) = path_and_ext(url);
    let filename = filename_from_path(path);

    if IMAGE_EXTS.contains(&ext.as_str()) {
        let bytes = attachment_client()
            .get(url)
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?
            .to_vec();
        let mime = mime_from_ext(&ext);
        let (bytes, mime) = compress_image_for_prompt(bytes, mime).await;
        let data_url = format_data_url(mime, &bytes);
        return Ok(ResolvedAttachment::Image {
            source_url: url.to_string(),
            data_url,
            mime: mime.to_string(),
            filename: Some(filename),
        });
    }

    store_non_image(url, preferred_name.unwrap_or(&filename), &ext).await
}

async fn download_non_image(url: &str) -> anyhow::Result<Vec<u8>> {
    let bytes = attachment_client()
        .get(url)
        .send()
        .await?
        .error_for_status()?;
    if let Some(len) = bytes.content_length() {
        if len as usize > MAX_NON_IMAGE_ATTACHMENT_BYTES {
            anyhow::bail!(
                "attachment exceeds {} byte limit (content-length {})",
                MAX_NON_IMAGE_ATTACHMENT_BYTES,
                len
            );
        }
    }
    let bytes = bytes.bytes().await?.to_vec();
    if bytes.len() > MAX_NON_IMAGE_ATTACHMENT_BYTES {
        anyhow::bail!(
            "attachment exceeds {} byte limit (got {} bytes)",
            MAX_NON_IMAGE_ATTACHMENT_BYTES,
            bytes.len()
        );
    }
    Ok(bytes)
}

async fn store_non_image(
    url: &str,
    preferred: &str,
    ext: &str,
) -> anyhow::Result<ResolvedAttachment> {
    let _guard = index_lock().lock().await;
    let dir = attachments_dir();
    tokio::fs::create_dir_all(&dir).await?;
    let mut index = load_index(&dir).await;
    let key = attachment_cache_key(url);
    let display = safe_attachment_filename(preferred);
    if let Some(name) = index.get(&key).cloned() {
        let path = dir.join(&name);
        if file_is_usable(&path).await {
            return Ok(local_file(url, &path, &name, ext));
        }
    }
    let bytes = download_non_image(url).await?;
    let disk_name = allocate_disk_name(&dir, &index, &key, &display);
    let path = dir.join(&disk_name);
    tokio::fs::write(&path, &bytes).await?;
    index.insert(key, disk_name.clone());
    save_index(&dir, &index).await?;
    Ok(local_file(url, &path, &disk_name, ext))
}

async fn compress_image_for_prompt(bytes: Vec<u8>, mime: &'static str) -> (Vec<u8>, &'static str) {
    if mime == "image/gif" || bytes.len() <= PROMPT_IMAGE_SKIP_BELOW_BYTES {
        return (bytes, mime);
    }
    let original_len = bytes.len();
    let input = bytes.clone();
    let compressed = tokio::task::spawn_blocking(move || -> Option<Vec<u8>> {
        let img = match image::load_from_memory(&input) {
            Ok(img) => img,
            Err(err) => {
                tracing::warn!("attachment image decode failed, inlining original: {err}");
                return None;
            }
        };
        let img = if img.width().max(img.height()) > PROMPT_IMAGE_MAX_DIMENSION {
            img.resize(
                PROMPT_IMAGE_MAX_DIMENSION,
                PROMPT_IMAGE_MAX_DIMENSION,
                image::imageops::FilterType::Triangle,
            )
        } else {
            img
        };
        let mut out = std::io::Cursor::new(Vec::new());
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
        if let Err(err) = img.to_rgb8().write_with_encoder(encoder) {
            tracing::warn!("attachment image re-encode failed, inlining original: {err}");
            return None;
        }
        let encoded = out.into_inner();
        (encoded.len() < original_len).then_some(encoded)
    })
    .await;
    match compressed {
        Ok(Some(encoded)) => (encoded, "image/jpeg"),
        Ok(None) => (bytes, mime),
        Err(err) => {
            tracing::warn!("attachment image compression task failed: {err}");
            (bytes, mime)
        }
    }
}

impl ResolvedAttachment {
    pub fn opencode_file_fields(&self) -> (String, String, Option<String>) {
        match self {
            ResolvedAttachment::Image {
                data_url,
                mime,
                filename,
                ..
            } => (mime.clone(), data_url.clone(), filename.clone()),
            ResolvedAttachment::Link {
                url,
                filename,
                mime,
                ..
            } => (mime.clone(), url.clone(), Some(filename.clone())),
            ResolvedAttachment::LocalFile { .. } => {
                // Non-image local files are injected into prompt text, not File parts.
                unreachable!("LocalFile must not be sent as opencode File part")
            }
        }
    }
}

struct AttachmentSpan {
    label: String,
    url: Option<String>,
    len: usize,
}

/// `url:` value only. Channel text appends `, size: …` in the same parentheses.
fn url_from_attachment_info(info: &str) -> Option<String> {
    let url = info
        .split(',')
        .map(str::trim)
        .find(|part| part.starts_with("url:"))?
        .trim_start_matches("url:")
        .trim();
    if url.is_empty() {
        None
    } else {
        Some(url.to_string())
    }
}

fn path_file_name(path: &str) -> &str {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(path)
}

fn attachment_label(raw: &str) -> String {
    raw.split("|instruction:")
        .next()
        .unwrap_or(raw)
        .trim()
        .to_string()
}

fn parse_attachment_span(text: &str) -> Option<AttachmentSpan> {
    if !text.starts_with("[Attachment:") {
        return None;
    }
    let name_end = text.find(']')?;
    let raw_name = text["[Attachment:".len()..name_end].trim();
    let label = attachment_label(raw_name);
    let after_name = name_end + 1;
    let paren_rel = text[after_name..].find('(')?;
    let open = after_name + paren_rel;
    let mut depth = 0usize;
    let mut end = None;
    for (idx, ch) in text[open..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(open + idx + ch.len_utf8());
                    break;
                }
            }
            _ => {}
        }
    }
    let end = end?;
    let info = text[open + 1..end - 1].trim();
    let url = url_from_attachment_info(info);
    Some(AttachmentSpan {
        label,
        url,
        len: end,
    })
}

/// Display names keyed by the exact `(url: …)` in `[Attachment: …]` tokens.
pub fn display_names_by_url(message: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut i = 0;
    while let Some(rel) = message[i..].find("[Attachment:") {
        let start = i + rel;
        if let Some(span) = parse_attachment_span(&message[start..]) {
            if let Some(url) = span.url {
                out.insert(url, span.label);
            }
            i = start + span.len;
        } else {
            i = start + "[Attachment:".len();
        }
    }
    out
}

fn local_attachment_token(name: &str, path: &str) -> String {
    format!("[Attachment: {name}|instruction:{ATTACHMENT_INSTRUCTION}] (path: {path})")
}

/// Rewrite downloaded files in the agent prompt only.
/// `[Attachment: name] (url: …)` becomes a path token with a short instruction.
pub fn substitute_in_message(message: &mut String, entries: &[ResolvedEntry]) {
    let paths: HashMap<&str, &str> = entries
        .iter()
        .filter_map(|entry| match &entry.attachment {
            ResolvedAttachment::LocalFile { path, .. } => {
                Some((entry.source_url.as_str(), path.as_str()))
            }
            _ => None,
        })
        .collect();
    if paths.is_empty() {
        return;
    }
    let mut out = String::with_capacity(message.len());
    let mut i = 0;
    while i < message.len() {
        if let Some(rel) = message[i..].find("[Attachment:") {
            out.push_str(&message[i..i + rel]);
            let start = i + rel;
            if let Some(span) = parse_attachment_span(&message[start..]) {
                if let Some(url) = span.url.as_deref() {
                    if let Some(path) = paths.get(url) {
                        out.push_str(&local_attachment_token(path_file_name(path), path));
                        i = start + span.len;
                        continue;
                    }
                }
                out.push_str(&message[start..start + span.len]);
                i = start + span.len;
                continue;
            }
            out.push_str("[Attachment:");
            i = start + "[Attachment:".len();
        } else {
            out.push_str(&message[i..]);
            break;
        }
    }
    *message = out;
    for (url, path) in &paths {
        let url_token = format!("(url: {url})");
        let path_token = format!("(path: {path})");
        if message.contains(&url_token) {
            *message = message.replace(&url_token, &path_token);
        }
    }
}

/// Strip the `data:{mime};base64,` prefix from an inline data URL.
pub fn decode_data_url(data_url: &str) -> Option<(String, String)> {
    let meta_and_data = data_url.strip_prefix("data:")?;
    let (meta, data) = meta_and_data.split_once(',')?;
    if !meta.split(';').any(|part| part == "base64") {
        return None;
    }
    let mime = meta.split(';').next()?.trim();
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    Some((mime.to_string(), data.to_string()))
}

/// Build pi RPC `images` entries from resolved image attachments.
/// pi expects raw base64 in `data`, not a full data URL (see pi rpc `prompt.images`).
pub fn pi_prompt_images(entries: &[ResolvedEntry]) -> Vec<serde_json::Value> {
    entries
        .iter()
        .filter_map(|entry| {
            let ResolvedAttachment::Image { data_url, mime, .. } = &entry.attachment else {
                return None;
            };
            let (decoded_mime, data) =
                decode_data_url(data_url).unwrap_or_else(|| (mime.clone(), data_url.clone()));
            Some(serde_json::json!({
                "type": "image",
                "data": data,
                "mimeType": decoded_mime,
            }))
        })
        .collect()
}

/// Append resolved attachments not already present in the message body.
/// When `include_images` is false, images are omitted here and delivered via
/// runtime-specific channels (pi `images`, opencode File parts).
pub fn append_unreferenced(message: &mut String, entries: &[ResolvedEntry], include_images: bool) {
    let mut extras: Vec<&ResolvedAttachment> = Vec::new();
    for entry in entries {
        match &entry.attachment {
            ResolvedAttachment::Image { .. } if include_images => {
                extras.push(&entry.attachment);
            }
            ResolvedAttachment::Image { .. } => {}
            ResolvedAttachment::LocalFile { path, .. } if message.contains(path.as_str()) => {
                continue;
            }
            _ if message.contains(&entry.source_url) => continue,
            _ => extras.push(&entry.attachment),
        }
    }
    if extras.is_empty() {
        return;
    }
    message.push_str("\n\nAttachments:\n");
    for att in extras {
        match att {
            ResolvedAttachment::Image {
                data_url, filename, ..
            } => {
                if let Some(name) = filename {
                    message.push_str(name);
                    message.push_str(": ");
                }
                message.push_str(data_url);
                message.push('\n');
            }
            ResolvedAttachment::LocalFile { path, filename, .. } => {
                message.push_str(&local_attachment_token(filename, path));
                message.push('\n');
            }
            ResolvedAttachment::Link { url, filename, .. } => {
                message.push_str(filename);
                message.push_str(": ");
                message.push_str(url);
                message.push('\n');
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_and_ext_strips_query_before_extension() {
        let url = "https://x.supabase.co/storage/v1/object/public/attachments/t/s/abc/photo.png?token=eyJ.foo.bar";
        let (path, ext) = path_and_ext(url);
        assert!(path.ends_with("photo.png"));
        assert_eq!(ext, "png");
    }

    #[test]
    fn format_data_url_prefix() {
        let url = format_data_url("image/png", b"\x89PNG");
        assert!(url.starts_with("data:image/png;base64,"));
    }

    #[test]
    fn mime_from_ext_maps_common_images() {
        assert_eq!(mime_from_ext("jpeg"), "image/jpeg");
        assert_eq!(mime_from_ext("webp"), "image/webp");
        assert_eq!(mime_from_ext("pdf"), "application/pdf");
    }

    #[test]
    fn is_image_attachment_url_strips_query() {
        let url = "https://x/y/photo.png?token=eyJ.foo.bar";
        assert!(is_image_attachment_url(url));
        assert!(!is_image_attachment_url("https://x/y/doc.pdf"));
        assert!(is_image_attachment_url("https://x/y/icon.svg"));
        assert!(is_image_attachment_url("https://x/y/photo.heic?token=abc"));
    }

    fn local_pdf(url: &str, path: &str) -> ResolvedEntry {
        ResolvedEntry {
            source_url: url.to_string(),
            attachment: ResolvedAttachment::LocalFile {
                source_url: url.to_string(),
                path: path.into(),
                filename: "doc.pdf".into(),
                mime: "application/pdf".into(),
            },
        }
    }

    #[test]
    fn display_names_keep_original_filename() {
        let url = "https://cdn.example.test/team/s/id/file.pdf";
        let message = format!("hello [Attachment: 笔记.pdf] (url: {url})");
        let names = display_names_by_url(&message);
        assert_eq!(names.get(url).map(String::as_str), Some("笔记.pdf"));
    }

    #[test]
    fn display_names_ignore_channel_size_suffix() {
        let url = "https://cdn.example.test/team/s/a.pdf";
        let message = format!("[Attachment: 笔记.pdf] (url: {url}, size: 2.0 KB)");
        let names = display_names_by_url(&message);
        assert_eq!(names.get(url).map(String::as_str), Some("笔记.pdf"));
    }

    #[test]
    fn substitute_in_message_rewrites_token_with_instruction() {
        let url = "https://cdn.example.test/team/s/id/doc.pdf";
        let path = r"C:\Users\me\.amuxd\teams\t\state\attachments\笔记.pdf";
        let mut message = format!("see [Attachment: 笔记.pdf] (url: {url}) thanks");
        substitute_in_message(&mut message, &[local_pdf(url, path)]);
        assert_eq!(
            message,
            format!(
                "see [Attachment: 笔记.pdf|instruction:{ATTACHMENT_INSTRUCTION}] (path: {path}) thanks"
            )
        );
        assert!(!message.contains("(url:"));
        assert!(!message.contains("read"));
    }

    #[test]
    fn substitute_uses_the_on_disk_filename() {
        let url = "https://cdn.example.test/team/s/id/doc.pdf";
        let path = r"C:\Users\me\.amuxd\teams\t\state\attachments\笔记-a1b2c3d4.pdf";
        let mut message = format!("see [Attachment: 笔记.pdf] (url: {url}, size: 2.0 KB)");
        substitute_in_message(&mut message, &[local_pdf(url, path)]);
        assert_eq!(
            message,
            format!(
                "see [Attachment: 笔记-a1b2c3d4.pdf|instruction:{ATTACHMENT_INSTRUCTION}] (path: {path})"
            )
        );
        assert!(!message.contains("size:"));
        assert!(!message.contains("https://"));
    }

    #[test]
    fn substitute_leaves_image_tokens() {
        let image = "https://cdn.example.test/a.png";
        let file = "https://cdn.example.test/doc.pdf";
        let mut message =
            format!("[Image: a.png] (url: {image})\n[Attachment: doc.pdf] (url: {file})");
        substitute_in_message(&mut message, &[local_pdf(file, r"C:\doc.pdf")]);
        assert!(message.contains(&format!("(url: {image})")));
        assert!(message.contains("instruction:"));
        assert!(!message.contains(&format!("(url: {file})")));
    }

    #[test]
    fn substitute_rewrites_bare_url_when_there_is_no_token() {
        let url = "https://cdn.example.test/doc.pdf";
        let path = r"C:\doc.pdf";
        let mut message = format!("file (url: {url})");
        substitute_in_message(&mut message, &[local_pdf(url, path)]);
        assert_eq!(message, format!("file (path: {path})"));
    }

    #[test]
    fn append_after_substitute_does_not_duplicate() {
        let url = "https://cdn.example.test/team/s/id/doc.pdf";
        let path = r"C:\Users\me\.amuxd\teams\t\state\attachments\doc.pdf";
        let entries = [local_pdf(url, path)];
        let mut message = format!("[Attachment: doc.pdf] (url: {url})");
        substitute_in_message(&mut message, &entries);
        append_unreferenced(&mut message, &entries, false);
        assert!(!message.contains("Attachments:"));
        assert_eq!(message.matches(path).count(), 1);
    }

    #[test]
    fn cache_key_ignores_query_and_fragment() {
        let base = attachment_cache_key("https://x/y/a.pdf");
        let with_query = attachment_cache_key("https://x/y/a.pdf?token=abc");
        let with_both = attachment_cache_key("https://x/y/a.pdf?token=def#frag");
        assert_eq!(base, with_query);
        assert_eq!(base, with_both);
        assert_eq!(short_hash(&base), short_hash(&with_both));
    }

    #[test]
    fn safe_filename_keeps_unicode_and_drops_directories() {
        assert_eq!(safe_attachment_filename(r"..\evil\笔记.pdf"), "笔记.pdf");
        assert_eq!(safe_attachment_filename("../evil/笔记.pdf"), "笔记.pdf");
        assert_eq!(safe_attachment_filename("a:b?.pdf"), "a_b_.pdf");
        assert_eq!(safe_attachment_filename(".index.json"), "index.json");
        assert_eq!(safe_attachment_filename("..."), "file");
    }

    #[test]
    fn allocate_disk_name_suffixes_only_on_collision() {
        let dir = std::env::temp_dir().join(format!(
            "amuxd-attach-name-{}-{}",
            std::process::id(),
            "notes"
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("notes.pdf"), b"other").unwrap();
        let index = HashMap::new();
        let name = allocate_disk_name(&dir, &index, "https://x/a.pdf", "notes.pdf");
        assert!(name.starts_with("notes-"), "{name}");
        assert!(name.ends_with(".pdf"), "{name}");
        assert_ne!(name, "notes.pdf");
        let mut owned = HashMap::new();
        owned.insert("https://x/a.pdf".into(), name.clone());
        assert_eq!(
            allocate_disk_name(&dir, &owned, "https://x/a.pdf", "notes.pdf"),
            name
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn allocate_disk_name_keeps_a_second_collision_before_the_extension() {
        let dir = std::env::temp_dir().join(format!(
            "amuxd-attach-name-{}-{}",
            std::process::id(),
            "notes2"
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let key = "https://x/b.pdf";
        let hash = short_hash(key);
        let first = format!("notes-{hash}.pdf");
        std::fs::write(dir.join("notes.pdf"), b"a").unwrap();
        std::fs::write(dir.join(&first), b"b").unwrap();
        let name = allocate_disk_name(&dir, &HashMap::new(), key, "notes.pdf");
        assert_eq!(name, format!("notes-{hash}-2.pdf"));
        assert!(!disk_name_taken(&dir, &HashMap::new(), key, &name));
        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn seed_cached(url: &str, filename: &str, bytes: &[u8]) -> std::path::PathBuf {
        let _guard = index_lock().lock().await;
        let dir = attachments_dir();
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let path = dir.join(filename);
        tokio::fs::write(&path, bytes).await.unwrap();
        let mut index = load_index(&dir).await;
        index.insert(attachment_cache_key(url), filename.to_string());
        save_index(&dir, &index).await.unwrap();
        path
    }

    #[tokio::test]
    async fn resolve_one_reuses_existing_non_image_cache() {
        let url = "https://cdn.example.test/team/s/p0-cache-hit.pdf?token=old";
        let local_path = seed_cached(url, "p0-cache-hit.pdf", b"cached-bytes").await;

        let resolved = resolve_one(url, Some("笔记.pdf")).await.unwrap();
        match resolved {
            ResolvedAttachment::LocalFile { path, filename, .. } => {
                assert_eq!(path, local_path.to_string_lossy());
                assert_eq!(filename, "p0-cache-hit.pdf");
            }
            other => panic!("expected LocalFile, got {other:?}"),
        }

        let url_new_token = "https://cdn.example.test/team/s/p0-cache-hit.pdf?token=new";
        let resolved2 = resolve_one(url_new_token, Some("笔记.pdf")).await.unwrap();
        match resolved2 {
            ResolvedAttachment::LocalFile { path, .. } => {
                assert_eq!(path, local_path.to_string_lossy());
            }
            other => panic!("expected cache hit for normalized url, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn resolve_one_redownloads_when_cached_file_is_empty() {
        let url = "https://cdn.example.test/p0-cache-empty.pdf";
        seed_cached(url, "p0-cache-empty.pdf", b"").await;

        let err = resolve_one(url, Some("p0-cache-empty.pdf")).await;
        assert!(
            err.is_err(),
            "empty cache file should trigger re-download attempt"
        );
    }

    #[test]
    fn append_unreferenced_inlines_image_when_include_images_true() {
        let url = "https://cdn.example.test/a.png";
        let mut message = format!("[Image: a.png] (url: {url})");
        append_unreferenced(
            &mut message,
            &[ResolvedEntry {
                source_url: url.to_string(),
                attachment: ResolvedAttachment::Image {
                    source_url: url.to_string(),
                    data_url: "data:image/png;base64,abc".into(),
                    mime: "image/png".into(),
                    filename: Some("a.png".into()),
                },
            }],
            true,
        );
        assert!(message.contains("Attachments:"));
        assert!(message.contains("data:image/png;base64,abc"));
    }

    #[test]
    fn append_unreferenced_skips_images_when_include_images_false() {
        let url = "https://cdn.example.test/a.png";
        let mut message = format!("[Image: a.png] (url: {url})");
        append_unreferenced(
            &mut message,
            &[ResolvedEntry {
                source_url: url.to_string(),
                attachment: ResolvedAttachment::Image {
                    source_url: url.to_string(),
                    data_url: "data:image/png;base64,abc".into(),
                    mime: "image/png".into(),
                    filename: Some("a.png".into()),
                },
            }],
            false,
        );
        assert!(!message.contains("Attachments:"));
        assert!(!message.contains("data:image/png;base64,abc"));
    }

    #[test]
    fn decode_data_url_strips_prefix() {
        let (mime, data) = decode_data_url("data:image/png;base64,iVBORw0KGgo=").expect("decode");
        assert_eq!(mime, "image/png");
        assert_eq!(data, "iVBORw0KGgo=");
    }

    #[test]
    fn pi_prompt_images_emits_pi_rpc_shape() {
        let images = pi_prompt_images(&[ResolvedEntry {
            source_url: "https://cdn.example.test/a.png".into(),
            attachment: ResolvedAttachment::Image {
                source_url: "https://cdn.example.test/a.png".into(),
                data_url: "data:image/jpeg;base64,abc123".into(),
                mime: "image/jpeg".into(),
                filename: Some("a.jpg".into()),
            },
        }]);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["type"], "image");
        assert_eq!(images[0]["data"], "abc123");
        assert_eq!(images[0]["mimeType"], "image/jpeg");
    }

    #[test]
    fn append_unreferenced_skips_non_image_urls_already_in_message() {
        let url = "https://cdn.example.test/doc.pdf";
        let mut message = format!("[Attachment: doc.pdf] (url: {url})");
        append_unreferenced(
            &mut message,
            &[ResolvedEntry {
                source_url: url.to_string(),
                attachment: ResolvedAttachment::Link {
                    source_url: url.to_string(),
                    url: url.to_string(),
                    filename: "doc.pdf".into(),
                    mime: "application/pdf".into(),
                },
            }],
            true,
        );
        assert!(!message.contains("Attachments:"));
    }

    #[test]
    fn attachments_dir_is_a_single_folder() {
        let path = attachments_dir().to_string_lossy().to_string();
        assert!(
            path.ends_with("attachments")
                || path.ends_with("attachments\\")
                || path.ends_with("amuxd-test-attachments")
        );
        assert!(!path.contains("pi_"));
    }
}
