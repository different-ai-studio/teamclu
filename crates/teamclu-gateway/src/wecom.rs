use crate::i18n;
use crate::wecom_config::{WeComConfig, WeComGatewayStatus, WeComGatewayStatusResponse};
use crate::wecom_delivery::{
    self, decide_finish, decide_progress, progress_rewrite_due, should_requeue,
    still_running_close_with_notice, FinishDecision, ProgressDecision, SendError, StreamPhase,
};
use crate::wecom_outbox::{PendingSend, WeComOutbox};
use base64::Engine as _;
use futures_util::stream::SplitSink;
#[allow(unused_imports)]
use futures_util::StreamExt;
use serde::Deserialize;
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, RwLock};

use crate::{driver, AgentHandle, ChannelStore};

/// Global reference to the active WeComGateway for proactive message sending.
static ACTIVE_GATEWAY: OnceLock<Arc<RwLock<Option<WeComGateway>>>> = OnceLock::new();

fn get_active_gateway_holder() -> &'static Arc<RwLock<Option<WeComGateway>>> {
    ACTIVE_GATEWAY.get_or_init(|| Arc::new(RwLock::new(None)))
}

/// Decrypt AES-256-CBC encrypted data from WeCom.
/// WeCom images/files are encrypted with a per-message aeskey.
/// Algorithm: AES-256-CBC, PKCS#7 padding (32-byte aligned), IV = first 16 bytes of key.
fn decrypt_wecom_media(encrypted: &[u8], aeskey_b64: &str) -> Result<Vec<u8>, String> {
    use aes::cipher::{block_padding::NoPadding, BlockDecryptMut, KeyIvInit};

    type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

    // Base64-decode the key (may need padding)
    let padded_key = if aeskey_b64.ends_with('=') {
        aeskey_b64.to_string()
    } else {
        format!("{}=", aeskey_b64)
    };
    let key = base64::engine::general_purpose::STANDARD
        .decode(&padded_key)
        .map_err(|e| format!("Failed to decode aeskey: {}", e))?;

    if key.len() != 32 {
        return Err(format!("AES key must be 32 bytes, got {}", key.len()));
    }

    // IV = first 16 bytes of the key
    let iv = &key[..16];

    // Decrypt
    let mut buf = encrypted.to_vec();
    let decryptor =
        Aes256CbcDec::new_from_slices(&key, iv).map_err(|e| format!("AES init failed: {}", e))?;
    let decrypted = decryptor
        .decrypt_padded_mut::<NoPadding>(&mut buf)
        .map_err(|e| format!("AES decryption failed: {:?}", e))?;

    // Manual PKCS#7 unpadding (32-byte aligned, values 1-32)
    if decrypted.is_empty() {
        return Err("Decrypted data is empty".into());
    }
    let pad_byte = *decrypted.last().unwrap() as usize;
    if pad_byte == 0 || pad_byte > 32 || pad_byte > decrypted.len() {
        // No valid padding — return as-is
        return Ok(decrypted.to_vec());
    }
    // Verify all padding bytes match
    let start = decrypted.len() - pad_byte;
    if decrypted[start..].iter().all(|&b| b as usize == pad_byte) {
        Ok(decrypted[..start].to_vec())
    } else {
        Ok(decrypted.to_vec())
    }
}

/// WeCom delivers files up to 100 MB; the encrypted body is slightly larger.
const INBOUND_MEDIA_MAX_BYTES: usize = 101 * 1024 * 1024;

/// Fetch an encrypted WeCom media URL, decrypt with the per-message aeskey,
/// and detect the MIME type. Returns `(plaintext_bytes, mime)`.
async fn download_and_decrypt_wecom_media(
    url: &str,
    aeskey_b64: &str,
    filename_hint: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    let client = crate::try_http_client_secs(30).map_err(|e| format!("client build: {e}"))?;
    let resp = client
        .get(url)
        .send()
        .await
        // The URL is a credential for the file; keep it out of errors, which
        // end up in logs and in the chat.
        .map_err(|e| format!("media GET: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("media GET failed: HTTP {}", resp.status()));
    }
    let too_big = || {
        format!(
            "media is larger than {} MB",
            INBOUND_MEDIA_MAX_BYTES / 1024 / 1024
        )
    };
    if resp
        .content_length()
        .is_some_and(|n| n > INBOUND_MEDIA_MAX_BYTES as u64)
    {
        return Err(too_big());
    }
    let mut resp = resp;
    let mut encrypted = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("media body: {}", e.without_url()))?
    {
        if encrypted.len() + chunk.len() > INBOUND_MEDIA_MAX_BYTES {
            return Err(too_big());
        }
        encrypted.extend_from_slice(&chunk);
    }
    let plaintext = if aeskey_b64.is_empty() {
        encrypted
    } else {
        decrypt_wecom_media(&encrypted, aeskey_b64)?
    };
    let mime = resolve_mime(&plaintext, filename_hint);
    Ok((plaintext, mime))
}

/// Detect MIME type from file magic bytes.
///
/// For ZIP-based files, attempts to distinguish OOXML subtypes (xlsx/docx/pptx)
/// by inspecting the ZIP directory entries. Falls back to `application/zip` if
/// the content cannot be identified as OOXML.
fn detect_mime_from_magic(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 4 {
        return None;
    }
    // Images
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg".into())
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        Some("image/png".into())
    } else if bytes.starts_with(b"GIF8") {
        Some("image/gif".into())
    } else if bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WEBP" {
        Some("image/webp".into())
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp".into())
    // Documents
    } else if bytes.starts_with(b"%PDF") {
        Some("application/pdf".into())
    // ZIP archive — local file header (\x03\x04), empty archive (\x05\x06),
    // or spanned archive (\x07\x08). All OOXML files (xlsx/docx/pptx) start
    // with the local file header form.
    } else if bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04])
        || bytes.starts_with(&[0x50, 0x4B, 0x05, 0x06])
        || bytes.starts_with(&[0x50, 0x4B, 0x07, 0x08])
    {
        // Try to identify OOXML subtypes by peeking at ZIP entry names.
        // OOXML packages always contain well-known directory prefixes.
        Some(detect_ooxml_from_zip(bytes).unwrap_or_else(|| "application/zip".into()))
    // Compound File Binary Format (legacy MS Office: .xls / .doc / .ppt)
    } else if bytes.len() >= 8 && bytes[..8] == [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1] {
        Some("application/x-cfb".into())
    } else {
        None
    }
}

/// Attempt to identify OOXML subtype by scanning ZIP local file header entries.
///
/// Instead of pulling in the full `zip` crate, we do a lightweight scan of the
/// ZIP local file headers (signature 0x50 0x4B 0x03 0x04) and inspect the
/// stored file names for well-known OOXML directory prefixes:
///   - `xl/`   → xlsx (Excel)
///   - `word/` → docx (Word)
///   - `ppt/`  → pptx (PowerPoint)
///   - `[Content_Types].xml` → confirms OOXML but subtype unknown
///
/// Returns `Some(mime)` if an OOXML subtype is identified, `None` otherwise
/// (caller should fall back to `application/zip`).
fn detect_ooxml_from_zip(bytes: &[u8]) -> Option<String> {
    // ZIP local file header structure:
    //   offset 0:  signature (4 bytes) = PK\x03\x04
    //   offset 26: filename length (2 bytes, little-endian)
    //   offset 28: extra field length (2 bytes, little-endian)
    //   offset 30: filename (variable length)
    //   followed by: extra field, then file data (or not, for stored entries)
    //
    // We scan up to 20 entries or 64KB (whichever comes first) to keep this fast.
    let limit = bytes.len().min(65536);
    let mut offset = 0;
    let mut entries_scanned = 0;
    let max_entries = 20;

    let mut has_content_types = false;

    while offset + 30 <= limit && entries_scanned < max_entries {
        // Check for local file header signature
        if bytes[offset..offset + 4] != [0x50, 0x4B, 0x03, 0x04] {
            break;
        }

        let fname_len = u16::from_le_bytes([bytes[offset + 26], bytes[offset + 27]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[offset + 28], bytes[offset + 29]]) as usize;
        let compressed_size = u32::from_le_bytes([
            bytes[offset + 18],
            bytes[offset + 19],
            bytes[offset + 20],
            bytes[offset + 21],
        ]) as usize;

        if offset + 30 + fname_len > limit {
            break;
        }

        let fname_bytes = &bytes[offset + 30..offset + 30 + fname_len];
        if let Ok(fname) = std::str::from_utf8(fname_bytes) {
            let fname_lower = fname.to_ascii_lowercase();
            if fname_lower.starts_with("xl/") || fname_lower == "xl" {
                return Some(
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into(),
                );
            }
            if fname_lower.starts_with("word/") || fname_lower == "word" {
                return Some(
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                        .into(),
                );
            }
            if fname_lower.starts_with("ppt/") || fname_lower == "ppt" {
                return Some(
                    "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                        .into(),
                );
            }
            if fname_lower == "[content_types].xml" {
                has_content_types = true;
            }
        }

        // Advance to next entry: header(30) + filename + extra + compressed data
        offset += 30 + fname_len + extra_len + compressed_size;
        entries_scanned += 1;
    }

    // If we found [Content_Types].xml but no specific prefix, it's still likely
    // OOXML — return xlsx as the most common case (better than zip).
    if has_content_types {
        return Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into());
    }

    None
}

/// Extract filename from a Content-Disposition header value.
///
/// Handles both `filename="name.ext"` and `filename*=UTF-8''encoded` forms.
/// Returns `None` if no filename can be extracted.
#[allow(dead_code)]
fn extract_filename_from_content_disposition(header: &str) -> Option<String> {
    let lower = header.to_ascii_lowercase();

    // Try filename*= (RFC 5987 / RFC 6266) first — it supports UTF-8
    if let Some(pos) = lower.find("filename*=") {
        let after = &header[pos + "filename*=".len()..];
        // Format: charset'language'value (e.g. UTF-8''%E6%8A%A5%E8%A1%A8.xlsx)
        if let Some(tick_pos) = after.find("''") {
            let encoded = after[tick_pos + 2..]
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"');
            if !encoded.is_empty() {
                // URL-decode the filename
                if let Ok(decoded) = urlencoding::decode(encoded) {
                    let name = decoded.into_owned();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
        }
    }

    // Fall back to plain filename= parameter.
    // Note: "filename*=" does NOT contain "filename=" as a substring
    // (the * comes before =), so a simple find is safe.
    if let Some(pos) = lower.find("filename=") {
        let after = &header[pos + "filename=".len()..];
        let name = if let Some(stripped) = after.strip_prefix('"') {
            // Quoted string
            stripped.split('"').next().unwrap_or("").to_string()
        } else {
            after.split(';').next().unwrap_or("").trim().to_string()
        };
        if !name.is_empty() {
            return Some(name);
        }
    }

    None
}

/// Best-effort MIME for a file: trust the extension, fall back to magic
/// bytes, then to a generic binary. Public because the daemon's outbound
/// send path records attachments too, and both directions must label the
/// same file the same way.
pub fn resolve_mime(bytes: &[u8], filename_hint: Option<&str>) -> String {
    filename_hint
        .and_then(detect_mime_from_filename)
        .or_else(|| detect_mime_from_magic(bytes))
        .unwrap_or_else(|| "application/octet-stream".into())
}

/// File extension (without dot) for a MIME type `resolve_mime` can produce.
/// `None` for anything else, so a name never ends in something like `.sheet`.
pub fn ext_for_mime(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "application/msword" => "doc",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.ms-excel" => "xls",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.ms-powerpoint" => "ppt",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "text/csv" => "csv",
        "text/plain" => "txt",
        "application/json" => "json",
        "application/xml" => "xml",
        "text/html" => "html",
        "text/markdown" => "md",
        "application/zip" => "zip",
        _ => return None,
    })
}

/// `filename`, given the extension `mime` implies when it has none.
///
/// WeCom sends pictures without a name. Downstream, whether the agent is shown
/// a picture or only handed a path is decided by the extension on the stored
/// file, so a bare `file` holding a PNG has to become `file.png`.
pub fn name_with_extension(filename: &str, mime: &str) -> String {
    match (ext_from_filename(filename), ext_for_mime(mime)) {
        (None, Some(ext)) => format!("{filename}.{ext}"),
        _ => filename.to_string(),
    }
}

/// Extract the lowercase extension from a filename, rejecting dotfiles
/// (`.hidden`), trailing dots (`name.`), and non-alphanumeric extensions.
#[allow(dead_code)]
fn ext_from_filename(filename: &str) -> Option<String> {
    let (stem, ext) = filename.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() {
        return None;
    }
    if !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

/// Infer MIME type from filename extension
fn detect_mime_from_filename(filename: &str) -> Option<String> {
    let ext = filename.rsplit('.').next()?.to_lowercase();
    match ext.as_str() {
        // Images
        "jpg" | "jpeg" => Some("image/jpeg".into()),
        "png" => Some("image/png".into()),
        "gif" => Some("image/gif".into()),
        "webp" => Some("image/webp".into()),
        "bmp" => Some("image/bmp".into()),
        "svg" => Some("image/svg+xml".into()),
        // Documents
        "pdf" => Some("application/pdf".into()),
        "doc" => Some("application/msword".into()),
        "docx" => {
            Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document".into())
        }
        "xls" => Some("application/vnd.ms-excel".into()),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into()),
        "ppt" => Some("application/vnd.ms-powerpoint".into()),
        "pptx" => {
            Some("application/vnd.openxmlformats-officedocument.presentationml.presentation".into())
        }
        "csv" => Some("text/csv".into()),
        "txt" => Some("text/plain".into()),
        "json" => Some("application/json".into()),
        "xml" => Some("application/xml".into()),
        "html" | "htm" => Some("text/html".into()),
        "md" => Some("text/markdown".into()),
        "zip" => Some("application/zip".into()),
        _ => None,
    }
}

/// Get platform code for WeCom QR auth API
fn get_plat_code() -> u8 {
    #[cfg(target_os = "macos")]
    {
        1
    }
    #[cfg(target_os = "windows")]
    {
        2
    }
    #[cfg(target_os = "linux")]
    {
        3
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        0
    }
}

const WECOM_QR_GENERATE_URL: &str = "https://work.weixin.qq.com/ai/qc/generate";
const WECOM_QR_POLL_URL: &str = "https://work.weixin.qq.com/ai/qc/query_result";

/// Category only. `reqwest`'s `Display` includes the request URL, and the poll
/// URL carries the scode.
fn qr_transport_class(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else if err.is_connect() {
        "connect"
    } else if err.is_decode() {
        "decode"
    } else {
        "transport"
    }
}

/// Fetch a QR code for WeCom bot authorization
pub async fn fetch_wecom_qr_code() -> Result<super::wecom_config::WeComQrAuthStart, String> {
    use crate::wecom_config::interpret_wecom_qr_generate;

    let plat = get_plat_code();
    let url = format!("{WECOM_QR_GENERATE_URL}?source=teamclu&plat={plat}");
    let client = crate::http_client_secs(30);
    let resp = client.get(&url).send().await.map_err(|err| {
        let class = qr_transport_class(&err);
        tracing::warn!(class, plat, "wecom qr generate request failed");
        format!("QR generate request failed: {class}")
    })?;

    let http_status = resp.status();
    if !http_status.is_success() {
        tracing::warn!(http_status = %http_status, plat, "wecom qr generate http error");
        return Err(format!("QR generate failed: HTTP {http_status}"));
    }

    let bytes = resp.bytes().await.map_err(|_| {
        tracing::warn!(class = "read", plat, "wecom qr generate read failed");
        "QR generate read failed".to_string()
    })?;
    interpret_wecom_qr_generate(&bytes).map_err(|class| {
        tracing::warn!(class, plat, "wecom qr generate parse failed");
        format!("QR generate parse failed: {class}")
    })
}

/// Poll WeCom QR code scan result
pub async fn poll_wecom_qr_result(
    scode: &str,
) -> Result<super::wecom_config::WeComQrAuthPollResult, String> {
    use crate::wecom_config::interpret_wecom_qr_poll;

    if scode.is_empty() {
        return Err("QR poll rejected: empty scode".to_string());
    }
    let url = format!("{WECOM_QR_POLL_URL}?scode={}", urlencoding::encode(scode));
    let client = crate::try_http_client_secs(10).map_err(|_| {
        tracing::warn!(class = "client", "wecom qr poll client unavailable");
        "QR poll client unavailable".to_string()
    })?;

    let resp = client.get(&url).send().await.map_err(|err| {
        let class = qr_transport_class(&err);
        tracing::warn!(class, "wecom qr poll request failed");
        format!("QR poll request failed: {class}")
    })?;

    let http_status = resp.status();
    if !http_status.is_success() {
        tracing::warn!(http_status = %http_status, "wecom qr poll http error");
        return Err(format!("QR poll failed: HTTP {http_status}"));
    }

    let bytes = resp.bytes().await.map_err(|_| {
        tracing::warn!(class = "read", "wecom qr poll read failed");
        "QR poll read failed".to_string()
    })?;
    let (result, trace) = interpret_wecom_qr_poll(&bytes).map_err(|class| {
        tracing::warn!(class, "wecom qr poll parse failed");
        format!("QR poll parse failed: {class}")
    })?;
    tracing::info!(
        phase = trace.phase,
        has_bot_info = trace.has_bot_info,
        has_bot_id = trace.has_bot_id,
        has_secret = trace.has_secret,
        "wecom qr poll"
    );
    Ok(result)
}

type WsSink = Arc<
    tokio::sync::Mutex<
        SplitSink<
            tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            tokio_tungstenite::tungstenite::Message,
        >,
    >,
>;

pub const WECOM_WS_ENDPOINT: &str = "wss://openws.work.weixin.qq.com";
const HEARTBEAT_INTERVAL_SECS: u64 = 30;
/// How long to wait for the ping ack (`errcode: 0` with the same `req_id`).
const HEARTBEAT_TIMEOUT_SECS: u64 = 6;
/// Consecutive missed ping acks before the socket is treated as dead.
const MAX_MISSED_HEARTBEAT_ACKS: u32 = 2;
/// Fallback when the read half stays blocked: reconnect if no inbound frame
/// arrives for three heartbeat intervals (~90s, inside the 1–2 min target).
const INBOUND_IDLE_TIMEOUT_SECS: u64 = HEARTBEAT_INTERVAL_SECS * 3;

/// Heartbeat and idle timings for one WeCom long connection.
///
/// Production uses the constants above. Tests inject shorter values so a
/// silent peer is detected in milliseconds rather than minutes.
#[derive(Clone, Copy, Debug)]
pub(crate) struct WeComLinkTimings {
    heartbeat_interval: Duration,
    heartbeat_timeout: Duration,
    inbound_idle_timeout: Duration,
    max_missed_acks: u32,
    /// First wait after a dropped link; doubles while links stay short.
    reconnect_wait: Duration,
    /// How long to wait for WeCom to acknowledge a message.
    send_ack_timeout: Duration,
    /// First wait before retrying unacknowledged sends on a live link.
    outbox_retry: Duration,
}

impl Default for WeComLinkTimings {
    fn default() -> Self {
        Self {
            heartbeat_interval: Duration::from_secs(HEARTBEAT_INTERVAL_SECS),
            heartbeat_timeout: Duration::from_secs(HEARTBEAT_TIMEOUT_SECS),
            inbound_idle_timeout: Duration::from_secs(INBOUND_IDLE_TIMEOUT_SECS),
            max_missed_acks: MAX_MISSED_HEARTBEAT_ACKS,
            reconnect_wait: Duration::from_secs(2),
            send_ack_timeout: wecom_delivery::PROACTIVE_ACK_TIMEOUT,
            outbox_retry: Duration::from_secs(3),
        }
    }
}

/// Why the heartbeat task asked the main loop to drop the socket.
#[derive(Debug, Clone)]
enum WeComLinkFault {
    HeartbeatSendFailed(String),
    HeartbeatAckTimeout { missed: u32 },
}

/// Pending WebSocket response channels, keyed by req_id.
/// Used for request–response patterns (e.g. media upload) over the multiplexed WS.
type PendingResponses =
    Arc<tokio::sync::Mutex<std::collections::HashMap<String, oneshot::Sender<serde_json::Value>>>>;

/// Default gap when config is missing or zero. 10s keeps a long turn at
/// ~6 frames/minute against WeCom's 30/minute conversation quota
/// (<https://developer.work.weixin.qq.com/document/path/101463>).
const STREAM_FRAME_MIN_GAP: Duration =
    Duration::from_secs(wecom_delivery::DEFAULT_PROGRESS_FRAME_GAP_SECS);

/// Paces the frames of one streamed reply.
///
/// Every frame of a turn rewrites the *same* bubble, and WeCom applies those
/// rewrites under optimistic concurrency: two landing close together come back
/// as errcode 6000 (数据版本冲突) and the losing rewrite is dropped. Progress
/// frames that arrive inside `min_gap` are **dropped**, not slept — sleeping
/// serialized leftover progress after the turn had already finished, so WeCom
/// kept ticking and desktop `write_reply` waited on it. Finish and wait-notice
/// frames send immediately; a 6000 is retried in `send_stream_chunk_acked`.
#[derive(Clone)]
struct StreamPacer {
    req_id: String,
    stream_id: String,
    ws_sink: WsSink,
    gateway: WeComGateway,
    min_gap: Duration,
    frames: Arc<tokio::sync::Mutex<PacedFrames>>,
}

#[derive(Default)]
struct PacedFrames {
    last_at: Option<Instant>,
    /// The terminal frame went out. A progress rewrite that was waiting for
    /// the lock at that moment must not land on top of the answer.
    finished: bool,
}

impl StreamPacer {
    fn new(
        req_id: &str,
        stream_id: &str,
        ws_sink: &WsSink,
        gateway: WeComGateway,
        min_gap: Duration,
    ) -> Self {
        Self {
            req_id: req_id.to_string(),
            stream_id: stream_id.to_string(),
            ws_sink: ws_sink.clone(),
            gateway,
            min_gap,
            frames: Default::default(),
        }
    }

    /// Send one frame. Progress inside `min_gap` is skipped; finish always
    /// sends. The lock serializes progress against the terminal frame.
    async fn send(&self, content: &str, finish: bool) -> Result<(), SendError> {
        self.send_impl(content, finish, finish).await
    }

    /// Wait-notice / queue rewrite: send now even inside the progress gap.
    async fn send_now(&self, content: &str) -> Result<(), SendError> {
        self.send_impl(content, false, true).await
    }

    async fn send_impl(
        &self,
        content: &str,
        finish: bool,
        must_send: bool,
    ) -> Result<(), SendError> {
        let mut frames = self.frames.lock().await;
        if !finish && frames.finished {
            return Ok(());
        }
        frames.finished |= finish;
        if !must_send {
            let since = frames.last_at.map(|prev| prev.elapsed());
            if !progress_rewrite_due(since, self.min_gap) {
                return Ok(());
            }
        }
        let timeout = if finish {
            wecom_delivery::PROACTIVE_ACK_TIMEOUT
        } else {
            wecom_delivery::STREAM_FRAME_ACK_TIMEOUT
        };
        let result = self
            .gateway
            .send_stream_chunk_acked(
                &self.req_id,
                &self.stream_id,
                content,
                finish,
                &self.ws_sink,
                timeout,
            )
            .await;
        frames.last_at = Some(Instant::now());
        result
    }
}

#[derive(Clone)]
pub struct WeComGateway {
    config: Arc<RwLock<WeComConfig>>,
    pub agent: Arc<dyn AgentHandle>,
    pub store: Arc<dyn ChannelStore>,
    pub team_id: String,
    pub primary_agent_actor_id: String,
    pub agent_owner_actor_ids: Vec<String>,
    workspace_path: String,
    shutdown_tx: Arc<RwLock<Option<oneshot::Sender<()>>>>,
    status: Arc<RwLock<WeComGatewayStatusResponse>>,
    is_running: Arc<RwLock<bool>>,
    pending_questions: Arc<super::PendingQuestionStore>,
    shared_ws_sink: Arc<RwLock<Option<WsSink>>>,
    card_metadata: Arc<RwLock<std::collections::HashMap<String, CardMetadata>>>,
    pending_responses: PendingResponses,
    /// When present, inbound messages are normalized and handed to the core
    /// pipeline instead of being handled inline
    /// (`docs/specs/2026-08-18-gateway-transport-architecture.md`).
    ///
    /// Absent means the pre-driver path, which is still here so a live bot can
    /// be switched back without a rebuild. It goes away once the new path has
    /// been through a real WeCom round trip.
    inbound_sink: Arc<RwLock<Option<Arc<dyn driver::InboundSink>>>>,
    /// Proactive sends that failed while the socket was down. Flushed after
    /// the next successful subscribe. When a persist path is set, the queue
    /// survives a daemon restart.
    outbox: WeComOutbox,
    /// When the link last left Connected. Used to report how long a bot has
    /// been down, past a transient reconnect.
    disconnected_since: Arc<RwLock<Option<Instant>>>,
    /// The core-pipeline driver that owns in-flight stream pacers. MCP
    /// `send_to_user` has no `reply_context`, so it cannot `deliver()`; it
    /// upgrades this weak ref to piggyback onto an open stream instead of
    /// firing `aibot_send_msg` that WeCom drops while the bubble is live.
    live_driver: Arc<RwLock<Weak<WeComDriver>>>,
    /// Long-connection URL. Production is [`WECOM_WS_ENDPOINT`]; tests point
    /// this at a local mock server.
    ws_endpoint: Arc<RwLock<String>>,
    link_timings: Arc<RwLock<WeComLinkTimings>>,
}

#[derive(Debug, Clone, Deserialize)]
struct WeComWsMessage {
    #[serde(default)]
    cmd: String,
    #[allow(dead_code)]
    headers: Option<serde_json::Value>,
    body: Option<serde_json::Value>,
}

/// WeCom uses flat lowercase field names (msgid, chatid, msgtype, etc.)
/// See: https://developer.work.weixin.qq.com/document/path/101463
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct WeComMsgCallback {
    #[serde(default)]
    msgid: String,
    #[serde(default)]
    chatid: String,
    #[serde(default)]
    chattype: String,
    #[serde(default)]
    from: Option<WeComFrom>,
    #[serde(default)]
    msgtype: String,
    // Content fields per msgtype
    #[serde(default)]
    text: Option<serde_json::Value>,
    #[serde(default)]
    voice: Option<serde_json::Value>,
    #[serde(default)]
    image: Option<serde_json::Value>,
    #[serde(default)]
    file: Option<serde_json::Value>,
    #[serde(default)]
    video: Option<serde_json::Value>,
    /// An attachment sent together with a caption arrives as one `mixed`
    /// message; the parts live in `mixed.msg_item[]`, each with its own
    /// `msgtype` and body.
    #[serde(default)]
    mixed: Option<serde_json::Value>,
    /// Quoted/referenced message when user replies to a message. Kept as a
    /// raw value so a quote of an unexpected shape costs only the quote, never
    /// the whole callback; `extract_quote_parts` reads it.
    #[serde(default)]
    quote: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct WeComFrom {
    #[serde(default)]
    userid: String,
}

/// One inbound media reference lifted off a callback, before it is downloaded
/// and decrypted.
#[derive(Debug, Clone, PartialEq)]
struct PendingMedia {
    url: String,
    aeskey: Option<String>,
    filename_hint: Option<String>,
}

fn json_str(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(|s| s.to_string())
}

/// Pull the media reference out of an `image` body. WeCom has shipped the URL
/// under three different names, so all three are accepted.
fn image_media(image: &serde_json::Value) -> Option<PendingMedia> {
    let url = json_str(image, "url")
        .or_else(|| json_str(image, "img_url"))
        .or_else(|| json_str(image, "pic_url"))?;
    Some(PendingMedia {
        url,
        aeskey: json_str(image, "aeskey"),
        filename_hint: None,
    })
}

/// Pull the media reference out of a `file` body. Files carry a filename,
/// which `resolve_mime` needs to tell e.g. xlsx from a bare ZIP.
fn file_media(file: &serde_json::Value) -> Option<PendingMedia> {
    Some(PendingMedia {
        url: json_str(file, "url")?,
        aeskey: json_str(file, "aeskey"),
        filename_hint: json_str(file, "filename"),
    })
}

/// A `video` body has the shape of a `file` one, usually without a name.
fn video_media(video: &serde_json::Value) -> Option<PendingMedia> {
    file_media(video).map(|m| PendingMedia {
        filename_hint: m.filename_hint.or_else(|| Some("video.mp4".to_string())),
        ..m
    })
}

/// Split a callback into its text and its media references.
///
/// An image or file sent *with* a caption arrives as a single `mixed` message
/// whose parts sit in `mixed.msg_item[]` in send order; sent alone it arrives
/// under its own top-level `msgtype`. Returns `None` for message types we
/// don't handle at all, which the caller drops.
fn extract_message_parts(msg: &WeComMsgCallback) -> Option<(String, Vec<PendingMedia>)> {
    let mut text = String::new();
    let mut media: Vec<PendingMedia> = Vec::new();

    match msg.msgtype.as_str() {
        "text" => {
            text = msg
                .text
                .as_ref()
                .and_then(|t| json_str(t, "content"))
                .unwrap_or_default();
        }
        "voice" => {
            text = msg
                .voice
                .as_ref()
                .and_then(|v| json_str(v, "content"))
                .unwrap_or_default();
        }
        "image" => match msg.image.as_ref().and_then(image_media) {
            Some(m) => media.push(m),
            None => println!("[WeCom] Image message has no URL field"),
        },
        "file" => match msg.file.as_ref().and_then(file_media) {
            Some(m) => media.push(m),
            None => println!("[WeCom] File message has no URL field"),
        },
        "video" => match msg.video.as_ref().and_then(video_media) {
            Some(m) => media.push(m),
            None => println!("[WeCom] Video message has no URL field"),
        },
        "mixed" => {
            let items = msg
                .mixed
                .as_ref()
                .and_then(|m| m.get("msg_item"))
                .and_then(|i| i.as_array());
            match items {
                Some(items) => {
                    for item in items {
                        match item.get("msgtype").and_then(|v| v.as_str()).unwrap_or("") {
                            "text" => {
                                let part = item
                                    .get("text")
                                    .and_then(|t| json_str(t, "content"))
                                    .unwrap_or_default();
                                if !part.is_empty() {
                                    if !text.is_empty() {
                                        text.push('\n');
                                    }
                                    text.push_str(&part);
                                }
                            }
                            "image" => match item.get("image").and_then(image_media) {
                                Some(m) => media.push(m),
                                None => println!("[WeCom] Mixed image item has no URL field"),
                            },
                            "file" => match item.get("file").and_then(file_media) {
                                Some(m) => media.push(m),
                                None => println!("[WeCom] Mixed file item has no URL field"),
                            },
                            "video" => match item.get("video").and_then(video_media) {
                                Some(m) => media.push(m),
                                None => println!("[WeCom] Mixed video item has no URL field"),
                            },
                            other => println!("[WeCom] Ignoring mixed item of type: {}", other),
                        }
                    }
                }
                None => println!("[WeCom] Mixed message has no msg_item array"),
            }
        }
        _ => return None,
    }

    Some((text, media))
}

/// Split a quoted message into the text it adds to the prompt and the media it
/// adds as attachments.
///
/// A quote has the same body shape as a callback, only without the ids, so it
/// goes through the same demux: a quoted `mixed` message, a voice transcript,
/// or a legacy image URL name is read exactly as a sent one is. Each media item
/// leaves an `[attachment]` line in the text, so the quoted block still says
/// what was quoted when the quote was nothing but a picture.
fn extract_quote_parts(quote: &serde_json::Value) -> (Option<String>, Vec<PendingMedia>) {
    let Some((text, media)) = serde_json::from_value::<WeComMsgCallback>(quote.clone())
        .ok()
        .and_then(|q| extract_message_parts(&q))
    else {
        return (None, Vec::new());
    };
    let mut lines = Vec::new();
    if !text.is_empty() {
        lines.push(text);
    }
    lines.extend(media.iter().map(|m| match &m.filename_hint {
        Some(name) => format!("[attachment: {name}]"),
        None => "[attachment]".to_string(),
    }));
    let quoted = lines.join("\n");
    ((!quoted.is_empty()).then_some(quoted), media)
}

/// Metadata stored when a template card is sent for a question,
/// needed to update the card when the user clicks a button.
#[derive(Debug, Clone)]
#[allow(dead_code)]
struct CardMetadata {
    question_text: String,
    options: Vec<super::pending_question::QuestionOption>,
}

enum WsExitReason {
    Shutdown,
    Disconnected,
    /// Another connection subscribed with the same bot, and WeCom closed ours.
    Kicked,
}

/// Connect, TLS, websocket upgrade and subscribe, together.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const RECONNECT_WAIT_MAX: Duration = Duration::from_secs(60);
/// A link that lasted this long was healthy, so the next wait starts over.
/// Shorter ones keep doubling: WeCom limits how often a bot may subscribe.
const STABLE_LINK: Duration = Duration::from_secs(60);
/// After being kicked. Longer than the daemon's 45s lease check, so when
/// another device took this bot over on purpose the check stops us before we
/// would kick it back.
const KICKED_WAIT_MIN: Duration = Duration::from_secs(60);
const KICKED_WAIT_MAX: Duration = Duration::from_secs(300);
const OUTBOX_RETRY_MAX: Duration = Duration::from_secs(60);
/// A write that cannot leave the socket for this long never will.
const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(30);

// ─── Prototype: WeCom → InboundMessage ───────────────────────────────────────
//
// The normalizer for the transport-driver design
// (`docs/specs/2026-08-18-gateway-transport-architecture.md`). Pure: no
// network, no config, no clock — which is what lets it be tested against real
// callback shapes instead of only against a live bot.
//
// What it deliberately does NOT do, because the core owns it: dedup, matching a
// quoted reply back to a pending question, slash-command dispatch, session
// resolve, identity, recording, driving the turn.
//
// What stays here, because it IS the wire protocol: msgtype demultiplexing, the
// `@bot ` prefix WeCom prepends in group chats, and media references (url +
// per-message aeskey) left undownloaded.

/// Bytes for one WeCom media reference, fetched and decrypted on demand.
///
/// Deferred rather than eager so a text-only message still starts its turn
/// without waiting on a download. That property exists today only as an
/// ordering accident inside `handle_message_callback`; the type is what keeps
/// it once the ordering moves into the core.
///
/// The link is only good for five minutes and a message can wait ten in the
/// session queue, so the download starts at receipt (`prefetch`) and the bytes
/// wait here instead.
struct WeComAttachmentFetch {
    url: String,
    aeskey: Option<String>,
    filename_hint: Option<String>,
    early: tokio::sync::Mutex<EarlyMedia>,
}

#[derive(Default)]
enum EarlyMedia {
    #[default]
    NotFetched,
    Ready(Vec<u8>),
    /// Handed out. A late `prefetch` must not download the file again.
    Taken,
}

/// Waits before the second and third try at a download.
const MEDIA_RETRY_WAITS: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];

impl WeComAttachmentFetch {
    fn new(media: PendingMedia) -> Self {
        Self {
            url: media.url,
            aeskey: media.aeskey,
            filename_hint: media.filename_hint,
            early: Default::default(),
        }
    }

    async fn download(&self) -> Result<Vec<u8>, String> {
        let mut waits = MEDIA_RETRY_WAITS.iter();
        loop {
            // The mime the download resolves is dropped here on purpose: it is
            // sniffed again from the bytes on the core side, so a driver cannot
            // be the only thing that knows a file's type.
            let error = match download_and_decrypt_wecom_media(
                &self.url,
                self.aeskey.as_deref().unwrap_or(""),
                self.filename_hint.as_deref(),
            )
            .await
            {
                Ok((bytes, _mime)) => return Ok(bytes),
                Err(e) => e,
            };
            let Some(wait) = waits.next() else {
                return Err(error);
            };
            eprintln!("[WeCom] attachment download failed ({error}); retrying");
            tokio::time::sleep(*wait).await;
        }
    }
}

#[async_trait::async_trait]
impl driver::FetchAttachment for WeComAttachmentFetch {
    async fn fetch(&self) -> Result<Vec<u8>, driver::DriverError> {
        // Held across the download, so a `prefetch` in progress is waited for
        // rather than repeated.
        let mut early = self.early.lock().await;
        if let EarlyMedia::Ready(bytes) = std::mem::replace(&mut *early, EarlyMedia::Taken) {
            return Ok(bytes);
        }
        self.download()
            .await
            .map_err(driver::DriverError::Transport)
    }

    async fn prefetch(&self) {
        let mut early = self.early.lock().await;
        if !matches!(*early, EarlyMedia::NotFetched) {
            return;
        }
        match self.download().await {
            Ok(bytes) => *early = EarlyMedia::Ready(bytes),
            Err(e) => eprintln!("[WeCom] early attachment download failed: {e}"),
        }
    }
}

/// What a WeCom bot can do, for the core's downgrade rules.
pub fn wecom_caps() -> driver::ChannelCaps {
    driver::ChannelCaps {
        // Stream chunks land as template-card updates.
        streaming_edit: true,
        media_upload: true,
        interactive: true,
        threading: driver::Threading::Inline,
        max_chars: 2048,
        // Ten minutes of *silence* (idle, not wall-clock from the prompt).
        // A scrape that ran nine minutes then queried used to expire a
        // start-to-finish 600s cap and close the WeCom stream on the last
        // progress line, while the runtime wrote the real answer seconds
        // later — desktop saw it, WeCom did not. Each ACP event resets this.
        turn_timeout_secs: 600,
    }
}

/// Normalize a decrypted callback into the canonical inbound shape.
///
/// `None` means a msgtype carrying nothing actionable — the caller logs and
/// drops it, exactly as today.
pub(crate) fn normalize_callback(
    msg: &WeComMsgCallback,
    bot_id: &str,
    req_id: &str,
    bot_name: Option<&str>,
) -> Option<driver::InboundMessage> {
    let (text, pending_media) = extract_message_parts(msg)?;

    let kind = if msg.chattype == "group" {
        driver::ConversationKind::Group
    } else {
        driver::ConversationKind::Direct
    };
    // A group keys on the chat; a DM keys on the user, because a DM has no
    // chat id to key on.
    let userid = msg
        .from
        .as_ref()
        .map(|f| f.userid.clone())
        .unwrap_or_default();
    let conversation_id = if kind == driver::ConversationKind::Group {
        msg.chatid.clone()
    } else {
        userid.clone()
    };

    let text = strip_group_mention_prefix(&text, kind, bot_name);

    let (quoted_text, quoted_media) = msg
        .quote
        .as_ref()
        .map(extract_quote_parts)
        .unwrap_or_default();

    // The message's own media first, then what it quoted.
    let attachments = pending_media
        .into_iter()
        .chain(quoted_media)
        .map(|m| driver::InboundAttachment {
            filename: m
                .filename_hint
                .clone()
                .unwrap_or_else(|| "file".to_string()),
            // WeCom does not declare a mime type; it is sniffed after decrypt.
            mime: String::new(),
            size_hint: None,
            source: driver::AttachmentSource::Deferred(Arc::new(WeComAttachmentFetch::new(m))),
        })
        .collect();

    Some(driver::InboundMessage {
        conversation: driver::Conversation {
            channel: "wecom",
            bot_id: (!bot_id.is_empty()).then(|| bot_id.to_string()),
            kind,
            id: conversation_id,
        },
        sender: driver::ExternalSender {
            external_id: userid,
            // WeCom callbacks carry no display name; the core resolves it when
            // it maps the external user to an actor.
            display_name: String::new(),
            email: None,
        },
        external_message_id: msg.msgid.clone(),
        text,
        attachments,
        // WeCom only delivers a group message when the bot is addressed, so
        // reaching here already means it was. Stated rather than assumed: the
        // core must not have to know that rule per channel.
        addressed_to_bot: true,
        quoted_text: quoted_text.map(driver::QuotedText::Ready),
        context_prefix: None,
        after_persisted: None,
        // The websocket request this arrived on. Replies and streaming card
        // updates go back through it, not through a send-to-chat API.
        reply_context: (!req_id.is_empty()).then(|| req_id.to_string()),
    })
}

/// WeCom as a transport driver.
///
/// Holds a clone of the gateway this driver was built from (shared sink,
/// upload, pending-response map) plus the pacers for in-flight streaming
/// replies. Media and proactive sends go through that clone — not the
/// process-global `ACTIVE_GATEWAY` holder, which a channel-reload can
/// clear while this driver is still connected.
///
/// The pacer map is why `update` cannot be stateless: WeCom throttles card
/// updates, and the gap is measured from the previous frame of *that* reply.
/// Rebuilding a pacer per update would reset the clock and burst straight
/// through the limit.
pub struct WeComDriver {
    gateway: WeComGateway,
    pacers: Pacers,
}

/// A streaming reply being written.
///
/// Short turns still finish inside the stream bubble (that content is what
/// WeCom keeps). Turns that outlive [`WeComConfig::stream_max_secs`] close the
/// stream with a "still running" frame and push the answer afterwards via
/// `aibot_send_msg` on a new req_id.
struct InFlightReply {
    /// `None` when the bubble could not be opened. The turn still runs, and
    /// its answer goes out as a message of its own.
    pacer: Option<StreamPacer>,
    chatid: String,
    chat_type: u32,
    opened_at: Instant,
    deadline: Instant,
    stream_closed: bool,
    /// Status line for this turn only, dropped when it ends.
    pending_notice: Option<String>,
    /// What the agent told this chat while its own turn ran. Kept above the
    /// answer in the finished bubble, in the order it was said.
    notes: Vec<String>,
    /// Messages for this chat from elsewhere (a cron report, a command's
    /// answer). WeCom may drop an `aibot_send_msg` while the bubble is open,
    /// so they go out as messages of their own once it closes.
    held: Vec<String>,
    /// The newest of the three above, shown in the bubble meanwhile.
    latest: Option<String>,
    /// Steps the agent started, oldest first, as the bubble shows them.
    steps: Vec<String>,
    /// What the turn is waiting on from the chat (an approval card).
    waiting: Option<String>,
}

/// Why text is being put on an open bubble, which decides what becomes of it
/// when the bubble closes.
enum BubbleText {
    /// Dropped: it was about the running turn.
    Status,
    /// Kept above the answer.
    Note,
    /// Sent as its own message.
    Push,
}

impl WeComDriver {
    pub fn new(gateway: WeComGateway) -> Self {
        Self {
            gateway,
            pacers: Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new())),
        }
    }

    async fn sink(&self) -> Result<WsSink, driver::DriverError> {
        self.gateway
            .shared_ws_sink
            .read()
            .await
            .clone()
            .ok_or_else(|| driver::DriverError::Transport("WeCom is not connected".into()))
    }

    async fn send_media(
        &self,
        chatid: &str,
        chat_type: u32,
        data: &[u8],
        filename: &str,
        media_type: &str,
    ) -> Result<(), driver::DriverError> {
        let sink = self.sink().await?;
        let media_id = self
            .gateway
            .upload_media(data, filename, media_type, &sink)
            .await
            .map_err(driver::DriverError::Transport)?;
        self.gateway
            .send_media_to_chat(chatid, chat_type, &media_id, media_type)
            .await
            .map_err(driver::DriverError::Transport)
    }

    /// `(chatid, chat_type)` for the media APIs, which address chats by number
    /// rather than by the binding's words.
    fn chat_target(conversation: &driver::Conversation) -> (&str, u32) {
        match conversation.kind {
            driver::ConversationKind::Group => (conversation.id.as_str(), 2),
            _ => (conversation.id.as_str(), 1),
        }
    }
}

#[async_trait::async_trait]
impl driver::ChannelDriver for WeComDriver {
    fn id(&self) -> driver::ChannelId {
        "wecom"
    }

    fn caps(&self) -> driver::ChannelCaps {
        wecom_caps()
    }

    /// A bot left in the fleet with `enabled = false` stays connected so it
    /// can say so. Storing the message and then not starting a turn is what
    /// left the old session full of unanswered DMs.
    async fn decline_inbound(&self, _conversation: &driver::Conversation) -> Option<String> {
        let enabled = self.gateway.config.read().await.enabled;
        if enabled {
            None
        } else {
            Some(i18n::t(i18n::MsgKey::BotDisabled, i18n::locale()))
        }
    }

    fn binding(&self, conversation: &driver::Conversation) -> String {
        // WSS smart-bot only exposes bot_id, so it fills both the corp and the
        // agent slot — the same shape the pre-driver code built.
        let bot = conversation.bot_id.clone().unwrap_or_default();
        match conversation.kind {
            driver::ConversationKind::Group => {
                crate::binding::wecom_group(&bot, &bot, &conversation.id)
            }
            _ => crate::binding::wecom_dm(&bot, &bot, &conversation.id),
        }
    }

    fn sender_urn(
        &self,
        conversation: &driver::Conversation,
        sender: &driver::ExternalSender,
    ) -> String {
        let bot = conversation.bot_id.clone().unwrap_or_default();
        crate::binding::urn_wecom_user(&bot, &sender.external_id)
    }

    fn session_title(
        &self,
        conversation: &driver::Conversation,
        sender: &driver::ExternalSender,
    ) -> String {
        match conversation.kind {
            driver::ConversationKind::Group => format!("WeCom group: {}", conversation.id),
            _ => format!("WeCom DM: {}", sender.external_id),
        }
    }

    /// An empty text opens a streaming bubble — the core does that before a
    /// streaming turn and then edits it. A non-empty one is a complete message
    /// and goes out finished.
    async fn deliver(
        &self,
        to: &driver::Conversation,
        reply_context: Option<&str>,
        msg: &driver::OutboundMessage,
    ) -> Result<driver::DeliveryId, driver::DriverError> {
        let (target_chat, target_type) = Self::chat_target(to);

        // The answer to a card press rewrites that card — into one with no
        // buttons, since a button_interaction card stays pressable after any
        // update WeCom accepts (an empty button list is rejected, 40016).
        if let Some((event_req_id, task_id)) = reply_context.and_then(parse_card_reply_context) {
            self.set_waiting(target_chat, None).await;
            self.gateway
                .update_template_card(event_req_id, settled_card(task_id, &msg.text))
                .await
                .map_err(|e| driver::DriverError::Transport(e.to_string()))?;
            return Ok(driver::DeliveryId(format!("card:{task_id}")));
        }

        // Something the chat has to choose: buttons, when there are few enough
        // to be buttons. The text below is the fallback, and what every other
        // channel shows.
        if reply_context.is_none() {
            if let Some(question) = msg
                .question
                .as_ref()
                .filter(|q| (1..=MAX_CARD_BUTTONS).contains(&q.choices.len()))
            {
                match self
                    .gateway
                    .send_template_card(target_chat, target_type, choice_card(question))
                    .await
                {
                    Ok(()) => {
                        self.set_waiting(target_chat, Some(waiting_line(question)))
                            .await;
                        return Ok(driver::DeliveryId(format!("card:{}", question.question_id)));
                    }
                    Err(e) => eprintln!("[WeCom] choice card failed ({e}); falling back to text"),
                }
            }
        }

        let (chatid, chat_type) = (target_chat, target_type);

        // Attachments first: the caption reads as a label for them, and WeCom
        // renders each file as its own bubble regardless of order. One file
        // WeCom refuses must not take the others with it.
        let mut failed = Vec::new();
        for att in &msg.attachments {
            if let Err(e) = self.send_attachment(chatid, chat_type, att).await {
                eprintln!("[WeCom] file {} not delivered: {e}", att.filename);
                failed.push(att.filename.clone());
            }
        }
        if !failed.is_empty() {
            return Err(driver::DriverError::Transport(failed.join(", ")));
        }

        // Files with no text of their own: the caption already went out with
        // the reply. Opening a streaming bubble here is what left a "thinking…"
        // placeholder stranded in the chat after the answer had arrived —
        // empty text means "nothing more to say", not "start a reply".
        if msg.text.trim().is_empty() && !msg.attachments.is_empty() {
            return Ok(driver::DeliveryId(format!("files:{}", to.id)));
        }

        // A complete message: a notice, a command answer, an error. Sent as
        // markdown so a list or a code block renders as one. With no socket it
        // waits in the outbox — the reconnect is seconds away and nothing else
        // will tell the sender.
        if !msg.text.trim().is_empty() {
            let kind = if msg.transient {
                BubbleText::Status
            } else {
                BubbleText::Push
            };
            if self.put_on_bubble(chatid, &msg.text, kind).await {
                return Ok(driver::DeliveryId(format!("notice-on-stream:{chatid}")));
            }
            self.gateway
                .send_or_queue(chatid, chat_type, &msg.text)
                .await
                .map_err(driver::DriverError::Transport)?;
            return Ok(driver::DeliveryId(format!("message:{chatid}")));
        }

        let Some(req_id) = reply_context else {
            // Nothing to say and nothing to answer.
            return Ok(driver::DeliveryId(format!("proactive:{chatid}")));
        };

        let cfg = self.gateway.config.read().await.clone();
        let min_gap = if cfg.progress_frame_gap_secs == 0 {
            STREAM_FRAME_MIN_GAP
        } else {
            Duration::from_secs(cfg.progress_frame_gap_secs)
        };
        let opened_at = Instant::now();
        let deadline = if cfg.stream_max_secs == 0 {
            opened_at + Duration::from_secs(365 * 24 * 3600)
        } else {
            opened_at + Duration::from_secs(cfg.stream_max_secs)
        };

        let stream_id = uuid::Uuid::new_v4().to_string();
        let pacer = self.open_bubble(req_id, &stream_id, min_gap).await;
        let opened = pacer.is_some();
        self.pacers.lock().await.insert(
            stream_id.clone(),
            InFlightReply {
                pacer,
                chatid: chatid.to_string(),
                chat_type,
                opened_at,
                deadline,
                stream_closed: !opened,
                pending_notice: None,
                notes: Vec::new(),
                held: Vec::new(),
                latest: None,
                steps: Vec::new(),
                waiting: None,
            },
        );
        if opened {
            spawn_progress_ticker(self.pacers.clone(), stream_id.clone());
        }
        Ok(driver::DeliveryId(stream_id))
    }

    /// Progress while the turn runs; the answer itself at the end.
    ///
    /// While the turn runs the bubble is an open `<think>` block — the steps
    /// the agent started, a timer, and whatever the chat is waiting on — which
    /// WeCom shows as 「思考中」 with the newest lines in view. Reply text is not
    /// written into it mid-turn (an open block would swallow it); the finish
    /// frame closes the block and carries the answer as markdown, which WeCom
    /// renders both mid-stream and at the end (verified on a real bot on
    /// 2026-09-18 — the note that used to be here said `stream` was plain
    /// text). A ticker refreshes the timer on its own, so the bubble no longer
    /// sits on 「0秒」 while a tool runs.
    ///
    /// Past `stream_max_secs` this driver closes the bubble itself and later
    /// `update(..., Some(end))` pushes markdown on a new req_id. Core keeps
    /// calling; closed progress is swallowed so a long turn is not a render
    /// error.
    async fn update(
        &self,
        id: &driver::DeliveryId,
        text: &str,
        end: Option<driver::TurnEnd>,
    ) -> Result<(), driver::DriverError> {
        let Some(end) = end else {
            if self.pacers.lock().await.contains_key(&id.0) {
                refresh_progress(&self.pacers, &id.0, false).await;
                return Ok(());
            }
            return Err(driver::DriverError::Transport(format!(
                "no streaming reply {} to update — it was already finished",
                id.0
            )));
        };
        // Taken out first: from here on nothing may rewrite the bubble, and a
        // push arriving now goes out by itself.
        let Some(reply) = self.pacers.lock().await.remove(&id.0) else {
            return Err(driver::DriverError::Transport(format!(
                "no streaming reply {} to update — it was already finished",
                id.0
            )));
        };
        let result = self.finish_reply(&reply, text, end).await;
        self.gateway
            .spawn_sends(reply.chatid, reply.chat_type, reply.held);
        result
    }

    async fn add_step(
        &self,
        id: &driver::DeliveryId,
        step: &str,
    ) -> Result<(), driver::DriverError> {
        let Some(line) = wecom_delivery::progress_step_line(step) else {
            return Ok(());
        };
        {
            let mut pacers = self.pacers.lock().await;
            let Some(r) = pacers.get_mut(&id.0) else {
                return Ok(());
            };
            if r.stream_closed || r.steps.last() == Some(&line) {
                return Ok(());
            }
            r.steps.push(line);
            // Work moved on, so whatever the chat was asked has been settled
            // (here, on the desktop, or by a timeout).
            r.waiting = None;
        }
        refresh_progress(&self.pacers, &id.0, false).await;
        Ok(())
    }
}

type Pacers = Arc<tokio::sync::Mutex<std::collections::HashMap<String, InFlightReply>>>;

impl InFlightReply {
    fn phase(&self) -> StreamPhase {
        if self.stream_closed {
            StreamPhase::ClosedForFollowup
        } else {
            StreamPhase::Open
        }
    }
}

/// How often the ticker looks at an open bubble. The pacer still spaces the
/// frames `min_gap` apart; checking often just means a frame goes out as soon
/// as the gap allows, rather than a whole gap later (a tick landing a hair
/// early is dropped by the pacer).
const PROGRESS_TICK: Duration = Duration::from_secs(1);

/// Keep an open bubble's timer moving on its own. Frames used to go out only
/// when reply text changed, so a turn spent in tools showed 「0秒」 and then
/// jumped.
fn spawn_progress_ticker(pacers: Pacers, id: String) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(PROGRESS_TICK).await;
            if !refresh_progress(&pacers, &id, false).await {
                break;
            }
        }
    });
}

/// Re-render an open bubble: the progress frame, or — past the stream
/// window — the closing frame that hands the answer to a follow-up message.
/// Returns false once there is nothing left to refresh.
async fn refresh_progress(pacers: &Pacers, id: &str, must_send: bool) -> bool {
    let mut guard = pacers.lock().await;
    let Some(r) = guard.get_mut(id) else {
        return false;
    };
    let Some(pacer) = r.pacer.clone() else {
        return false;
    };
    let elapsed = r.opened_at.elapsed();
    match decide_progress(r.phase(), Instant::now() >= r.deadline) {
        ProgressDecision::Swallow => false,
        ProgressDecision::SendProgress => {
            let frame = wecom_delivery::progress_think_frame(&wecom_delivery::Progress {
                steps: &r.steps,
                elapsed,
                notice: r.latest.as_deref(),
                waiting: r.waiting.as_deref(),
            });
            drop(guard);
            let sent = if must_send {
                pacer.send_now(&frame).await
            } else {
                pacer.send(&frame, false).await
            };
            if let Err(e) = sent {
                // A missed progress ack must not abort the turn.
                eprintln!("[WeCom] progress frame failed: {e}");
            }
            true
        }
        ProgressDecision::CloseEarly => {
            // Marked closed before the frame goes out, so a push arriving
            // meanwhile is sent by itself instead of landing on this bubble.
            r.stream_closed = true;
            let notes = std::mem::take(&mut r.notes);
            let mut held = std::mem::take(&mut r.held);
            let closing = wecom_delivery::think_closed_with(
                &r.steps,
                &format!("⏳ 已用时 {}", wecom_delivery::format_elapsed(elapsed)),
                &body_with_notes(
                    &notes,
                    &still_running_close_with_notice(elapsed, r.pending_notice.as_deref()),
                ),
            );
            let (chatid, chat_type) = (r.chatid.clone(), r.chat_type);
            drop(guard);
            let fits = closing.len() <= wecom_delivery::WECOM_CONTENT_MAX_BYTES;
            let sent = if fits {
                pacer.send(&closing, true).await
            } else {
                let short = wecom_delivery::still_running_close_text(elapsed);
                pacer.send(&short, true).await
            };
            if let Err(e) = &sent {
                eprintln!("[WeCom] early stream close failed: {e}");
            }
            if !fits || sent.is_err() {
                held.splice(0..0, notes);
            }
            pacer.gateway.spawn_sends(chatid, chat_type, held);
            false
        }
    }
}

/// What the agent said during the turn, then `body`.
fn body_with_notes(notes: &[String], body: &str) -> String {
    let mut parts: Vec<&str> = notes.iter().map(String::as_str).collect();
    parts.push(body);
    parts.join("\n\n")
}

impl WeComDriver {
    /// The opening frame of a progress bubble, or `None` when there can be no
    /// bubble: no socket, or WeCom refused this callback. An unclear answer
    /// (a lost ack, a rate limit) still counts as open — the bubble may be on
    /// screen, and a finish frame that fails falls back to a message.
    async fn open_bubble(
        &self,
        req_id: &str,
        stream_id: &str,
        min_gap: Duration,
    ) -> Option<StreamPacer> {
        let sink = self.sink().await.ok()?;
        let pacer = StreamPacer::new(req_id, stream_id, &sink, self.gateway.clone(), min_gap);
        let frame = wecom_delivery::progress_think_frame(&wecom_delivery::Progress {
            steps: &[],
            elapsed: Duration::ZERO,
            notice: None,
            waiting: None,
        });
        match pacer.send(&frame, false).await {
            Ok(()) => Some(pacer),
            Err(e @ (SendError::Rejected(_) | SendError::Transport(_))) => {
                eprintln!("[WeCom] no progress bubble ({e}); the answer will be its own message");
                None
            }
            Err(e) => {
                eprintln!("[WeCom] progress bubble opened without an ack: {e}");
                Some(pacer)
            }
        }
    }

    /// The end of a streaming reply: into its bubble while that is open,
    /// otherwise as messages of its own.
    async fn finish_reply(
        &self,
        reply: &InFlightReply,
        text: &str,
        end: driver::TurnEnd,
    ) -> Result<(), driver::DriverError> {
        let bubble = match decide_finish(reply.phase()) {
            FinishDecision::Swallow => return Ok(()),
            FinishDecision::FollowupMarkdown => None,
            FinishDecision::FinishInStream => reply.pacer.as_ref(),
        };
        let answer = wecom_delivery::escape_think_tags(text.trim());

        let Some(pacer) = bubble else {
            let body = match end {
                driver::TurnEnd::NoAnswer => PROGRESS_CANCELLED.to_string(),
                driver::TurnEnd::Empty => empty_reply_text(),
                driver::TurnEnd::Answered => answer,
            };
            if !body.trim().is_empty() {
                self.send_answer_followup(&reply.chatid, reply.chat_type, &body)
                    .await;
            }
            return Ok(());
        };

        // WeCom has no delete/recall API, so this bubble is permanent once
        // opened. For a short turn the finish=true content *is* what the user
        // keeps. A turn that ended with nothing to show closes on "cancelled".
        let (closing, rest) = stream_finish_parts(
            end,
            text,
            &reply.steps,
            &reply.notes,
            reply.opened_at.elapsed(),
        );
        match pacer.send(&closing, true).await {
            Ok(()) => {
                if !rest.is_empty() {
                    tokio::time::sleep(wecom_delivery::QUOTA_SAFE_GAP).await;
                    self.send_answer_segments(&reply.chatid, reply.chat_type, &rest)
                        .await;
                }
                Ok(())
            }
            Err(e) if answer.is_empty() && reply.notes.is_empty() => {
                Err(driver::DriverError::Transport(e.to_string()))
            }
            Err(e) => {
                eprintln!("[WeCom] stream finish failed ({e}); falling back to markdown send");
                self.send_answer_followup(
                    &reply.chatid,
                    reply.chat_type,
                    &body_with_notes(&reply.notes, &answer),
                )
                .await;
                Ok(())
            }
        }
    }

    async fn send_attachment(
        &self,
        chatid: &str,
        chat_type: u32,
        att: &driver::SessionAttachment,
    ) -> Result<(), driver::DriverError> {
        let path = att.local_path.as_deref().unwrap_or_default();
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|e| driver::DriverError::Transport(format!("read {path}: {e}")))?;
        let filename = name_with_extension(&att.filename, &att.mime);
        let media_type = outbound_media_type(&filename, bytes.len());
        self.send_media(chatid, chat_type, &bytes, &filename, media_type)
            .await
    }

    /// Put text on this chat's open bubble. False when there is none, and the
    /// caller sends it as a message.
    async fn put_on_bubble(&self, chatid: &str, text: &str, kind: BubbleText) -> bool {
        let id = {
            let mut pacers = self.pacers.lock().await;
            let Some((id, inflight)) = pacers
                .iter_mut()
                .find(|(_, r)| r.chatid == chatid && !r.stream_closed)
            else {
                return false;
            };
            let shown = wecom_delivery::escape_think_tags(text);
            // A frame over WeCom's limit is refused, and the timer with it.
            inflight.latest = wecom_delivery::split_markdown_segments(
                &shown,
                wecom_delivery::MARKDOWN_SEGMENT_MAX_BYTES,
            )
            .into_iter()
            .next();
            match kind {
                BubbleText::Status => inflight.pending_notice = Some(shown),
                BubbleText::Note => inflight.notes.push(shown),
                BubbleText::Push => inflight.held.push(text.to_string()),
            }
            id.clone()
        };
        refresh_progress(&self.pacers, &id, true).await;
        true
    }

    /// Show (or clear) what this chat's open bubble is waiting on.
    async fn set_waiting(&self, chatid: &str, waiting: Option<String>) {
        let id = {
            let mut pacers = self.pacers.lock().await;
            let Some((id, inflight)) = pacers
                .iter_mut()
                .find(|(_, r)| r.chatid == chatid && !r.stream_closed)
            else {
                return;
            };
            inflight.waiting = waiting;
            id.clone()
        };
        refresh_progress(&self.pacers, &id, true).await;
    }

    async fn send_answer_followup(&self, chatid: &str, chat_type: u32, text: &str) {
        let segments = wecom_delivery::split_markdown_segments(
            text,
            wecom_delivery::MARKDOWN_SEGMENT_MAX_BYTES,
        );
        self.send_answer_segments(chatid, chat_type, &segments)
            .await
    }

    /// Never an error: the session already has the reply, so a chat that
    /// cannot be reached must not fail the turn.
    async fn send_answer_segments(&self, chatid: &str, chat_type: u32, segments: &[String]) {
        let Err(e) = self.gateway.send_spaced(chatid, chat_type, segments).await else {
            return;
        };
        eprintln!("[WeCom] follow-up markdown failed ({e}); sending fallback");
        if let Err(e) = self
            .gateway
            .send_or_queue(chatid, chat_type, wecom_delivery::FALLBACK_SEE_SESSION)
            .await
        {
            eprintln!("[WeCom] fallback notice also failed: {e}");
        }
    }
}

/// Fallback when an answered turn produced nothing showable.
const PROGRESS_DONE: &str = "✅ 已完成";
/// …or once it was stopped, which is a different thing from finishing.
const PROGRESS_CANCELLED: &str = "⏹️ 已取消";

fn empty_reply_text() -> String {
    i18n::t(i18n::MsgKey::ReplyFinishedNoText, i18n::locale())
}

/// `button_interaction` takes at most six buttons.
const MAX_CARD_BUTTONS: usize = 6;
/// Marks a `reply_context` as the event of a card press (`tcard|req|task`).
const CARD_REPLY_PREFIX: &str = "tcard|";
/// Marks a button key as one of ours; the rest is the hex of its reply.
const CHOICE_KEY_PREFIX: &str = "tc:";

fn chars_at_most(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(max.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

/// A button key that carries the command it stands for. Hex, because the
/// key's charset is not documented and a reply holds `/`, `#` and spaces.
fn encode_choice_key(reply: &str) -> String {
    let mut key = String::from(CHOICE_KEY_PREFIX);
    for b in reply.as_bytes() {
        key.push_str(&format!("{b:02x}"));
    }
    key
}

fn decode_choice_key(key: &str) -> Option<String> {
    let hex = key.strip_prefix(CHOICE_KEY_PREFIX)?;
    if hex.len() % 2 != 0 {
        return None;
    }
    let bytes = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect::<Option<Vec<u8>>>()?;
    String::from_utf8(bytes).ok()
}

fn card_reply_context(event_req_id: &str, task_id: &str) -> String {
    format!("{CARD_REPLY_PREFIX}{event_req_id}|{task_id}")
}

fn parse_card_reply_context(ctx: &str) -> Option<(&str, &str)> {
    ctx.strip_prefix(CARD_REPLY_PREFIX)?.split_once('|')
}

/// `task_id` allows letters, digits and `_-@`, up to 128 bytes, and must not
/// repeat — so the question id is cleaned up and made unique.
fn card_task_id(question_id: &str) -> String {
    let cleaned: String = question_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '@'))
        .take(64)
        .collect();
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    format!("tc_{cleaned}_{suffix}")
}

fn choice_card(question: &driver::InteractiveQuestion) -> serde_json::Value {
    let buttons: Vec<serde_json::Value> = question
        .choices
        .iter()
        .enumerate()
        .map(|(i, choice)| {
            serde_json::json!({
                "text": chars_at_most(&choice.label, 10),
                "style": if i == 0 { 1 } else { 2 },
                "key": encode_choice_key(&choice.reply),
            })
        })
        .collect();
    serde_json::json!({
        "card_type": "button_interaction",
        "main_title": { "title": chars_at_most(&question.title, 26) },
        "sub_title_text": chars_at_most(&question.prompt, 112),
        "button_list": buttons,
        "task_id": card_task_id(&question.question_id),
    })
}

/// What a pressed card becomes: the outcome, with no buttons left to press.
/// `text` is the chat reply (「✅ 张三 允许了本次：bash: date」); its lead
/// becomes the title and the whole of it the body.
fn settled_card(task_id: &str, text: &str) -> serde_json::Value {
    let text = text.trim();
    let title = text
        .split_once('：')
        .or_else(|| text.split_once(": "))
        .map(|(lead, _)| lead)
        .unwrap_or(text);
    serde_json::json!({
        "card_type": "text_notice",
        "main_title": { "title": chars_at_most(title, 26) },
        "sub_title_text": chars_at_most(text, 112),
        "card_action": { "type": 1, "url": "https://work.weixin.qq.com" },
        "task_id": task_id,
    })
}

/// The bubble line while a card waits for someone to press it.
fn waiting_line(question: &driver::InteractiveQuestion) -> String {
    let what = question.prompt.lines().next().unwrap_or("");
    wecom_delivery::escape_think_tags(&format!(
        "⏸ {}：{}（见下方卡片）",
        question.title,
        chars_at_most(what, 60)
    ))
}

/// The `finish=true` stream body, and whatever did not fit in it. The body is
/// the bubble WeCom keeps: the closed progress block (the steps, and how long
/// it took in place of the timer), what the agent said along the way, then the
/// answer. An answer over WeCom's limit starts there and goes on in messages.
fn stream_finish_parts(
    end: driver::TurnEnd,
    text: &str,
    steps: &[String],
    notes: &[String],
    elapsed: Duration,
) -> (String, Vec<String>) {
    let (closing_line, body) = match end {
        driver::TurnEnd::NoAnswer => (
            format!("⏹️ 已停止 · {}", wecom_delivery::format_elapsed(elapsed)),
            PROGRESS_CANCELLED.to_string(),
        ),
        driver::TurnEnd::Empty => (
            wecom_delivery::elapsed_closing_line(elapsed),
            empty_reply_text(),
        ),
        driver::TurnEnd::Answered => {
            let body = text.trim();
            let body = if body.is_empty() {
                PROGRESS_DONE.to_string()
            } else {
                wecom_delivery::escape_think_tags(body)
            };
            (wecom_delivery::elapsed_closing_line(elapsed), body)
        }
    };
    let body = body_with_notes(notes, &body);
    let whole = wecom_delivery::think_closed_with(steps, &closing_line, &body);
    if whole.len() <= wecom_delivery::WECOM_CONTENT_MAX_BYTES {
        return (whole, Vec::new());
    }
    let mut segments =
        wecom_delivery::split_markdown_segments(&body, wecom_delivery::MARKDOWN_SEGMENT_MAX_BYTES);
    let first = segments.remove(0);
    (
        wecom_delivery::think_closed_with(steps, &closing_line, &first),
        segments,
    )
}

const MB: usize = 1024 * 1024;
/// The largest file WeCom takes, whatever it is sent as.
const OUTBOUND_FILE_MAX_BYTES: usize = 20 * MB;

/// WeCom's media API takes its own type word, not a mime, and each word takes
/// only a few formats up to its own size
/// (<https://developer.work.weixin.qq.com/document/path/101463>). Anything
/// else goes out as a plain file, which takes any format.
fn outbound_media_type(filename: &str, size: usize) -> &'static str {
    match ext_from_filename(filename).as_deref() {
        Some("jpg" | "jpeg" | "png" | "gif") if size <= 10 * MB => "image",
        Some("amr") if size <= 2 * MB => "voice",
        Some("mp4") if size <= 10 * MB => "video",
        _ => "file",
    }
}

/// `filename` within WeCom's 256-byte limit, extension kept.
fn clip_filename(filename: &str) -> String {
    const MAX: usize = 256;
    if filename.len() <= MAX {
        return filename.to_string();
    }
    let ext = ext_from_filename(filename)
        .filter(|e| e.len() < 16)
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    let mut end = MAX - ext.len();
    while !filename.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{ext}", &filename[..end])
}

/// `"@蕉你一手 /help"` → `"/help"`.
///
/// WeCom puts the mention in the text itself; nothing downstream should have to
/// know that. A message that is *only* the mention normalizes to empty, which
/// the core reads as "addressed, said nothing".
///
/// The callback has no structured mention field — `@<display name> 正文` in
/// `text.content` is all there is — so where the name ends is a guess unless
/// `bot_name` says. Cutting at the first space was that guess, and it is wrong
/// for every bot whose name contains one: `@Matt chow的机器人 1 /help` came
/// through as `chow的机器人 1 /help`, which no longer starts with a slash, so
/// every slash command in every group was quietly handled as a chat message.
///
/// Order matters: the configured name is exact, so it wins. Failing that, a
/// slash token is a strong signal — a message that mentions the bot and then
/// says `/stop` means the command, and the words in between are the name.
/// Failing both, the name ends at the first whitespace. With no whitespace
/// either, `@小助手查库存` and a bare `@小助手` look the same, so the text is
/// passed on whole: answering a bare mention costs little, dropping a question
/// costs the question.
fn strip_group_mention_prefix(
    text: &str,
    kind: driver::ConversationKind,
    bot_name: Option<&str>,
) -> String {
    if kind != driver::ConversationKind::Group {
        return text.to_string();
    }
    let trimmed = text.trim();
    let Some(rest) = trimmed.strip_prefix('@') else {
        return text.to_string();
    };

    if let Some(name) = bot_name.map(str::trim).filter(|n| !n.is_empty()) {
        if let Some(body) = rest.strip_prefix(name) {
            return body.trim().to_string();
        }
    }

    // No name configured (or it did not match — the bot was renamed in WeCom).
    // A slash token still pins where the mention stops.
    if let Some(slash) = slash_token_start(rest) {
        return rest[slash..].trim().to_string();
    }

    match rest.find(char::is_whitespace) {
        Some(space) => rest[space..].trim().to_string(),
        None => trimmed.to_string(),
    }
}

/// Byte offset of the first token that is actually one of *our* commands.
///
/// Matching any `/word` would take `看看 /tmp/x` apart and send `/tmp/x` as a
/// command; only the command list can tell a command from a path.
fn slash_token_start(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    for (i, _) in text.char_indices().filter(|(_, c)| *c == '/') {
        if i != 0 && bytes.get(i - 1) != Some(&b' ') {
            continue;
        }
        let word = text[i + 1..].split([' ', '/']).next().unwrap_or_default();
        if !word.is_empty() && crate::commands::is_meta_command_name(word) {
            return Some(i);
        }
    }
    None
}

/// Keep a sender id out of the log. The first two characters stay so two
/// people can still be told apart in a trace; the rest is not written.
pub(crate) fn redact_userid(userid: &str) -> String {
    let userid = userid.trim();
    if userid.is_empty() {
        return "-".into();
    }
    let prefix: String = userid.chars().take(2).collect();
    format!("{prefix}…")
}

fn listed(allow: &[String], id: &str) -> bool {
    allow.iter().any(|entry| {
        let entry = entry.trim();
        entry == "*" || entry == id
    })
}

/// Whether a proactive WeCom send reached the long connection.
///
/// `Queued` is an accepted outbox item, not an acknowledgement. Callers that
/// only check `Ok` will report a message as delivered while it is still
/// waiting for reconnect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProactiveDelivery {
    Sent,
    Queued,
}

impl ProactiveDelivery {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::Queued => "queued",
        }
    }
}

/// Transport, timeout, and conflict go to the outbox. A rejection or a rate
/// limit that already exhausted its in-attempt retry does not: those are
/// answers from WeCom, not a dead socket.
fn is_outbox_failure(err: &SendError) -> bool {
    matches!(
        err,
        SendError::Transport(_) | SendError::Timeout | SendError::Conflict
    )
}

#[cfg(test)]
fn proactive_delivery_after(result: Result<(), SendError>) -> Result<ProactiveDelivery, SendError> {
    match result {
        Ok(()) => Ok(ProactiveDelivery::Sent),
        Err(e) if is_outbox_failure(&e) => Ok(ProactiveDelivery::Queued),
        Err(e) => Err(e),
    }
}

impl WeComGateway {
    pub fn new(
        agent: Arc<dyn AgentHandle>,
        store: Arc<dyn ChannelStore>,
        team_id: String,
        primary_agent_actor_id: String,
        agent_owner_actor_ids: Vec<String>,
        workspace_path: String,
    ) -> Self {
        Self {
            config: Arc::new(RwLock::new(WeComConfig::default())),
            agent,
            store,
            team_id,
            primary_agent_actor_id,
            agent_owner_actor_ids,
            workspace_path,
            shutdown_tx: Arc::new(RwLock::new(None)),
            status: Arc::new(RwLock::new(WeComGatewayStatusResponse::default())),
            is_running: Arc::new(RwLock::new(false)),
            pending_questions: Arc::new(super::PendingQuestionStore::new()),
            shared_ws_sink: Arc::new(RwLock::new(None)),
            card_metadata: Arc::new(RwLock::new(std::collections::HashMap::new())),
            inbound_sink: Arc::new(RwLock::new(None)),
            pending_responses: Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new())),
            outbox: WeComOutbox::new(),
            disconnected_since: Arc::new(RwLock::new(None)),
            live_driver: Arc::new(RwLock::new(Weak::new())),
            ws_endpoint: Arc::new(RwLock::new(WECOM_WS_ENDPOINT.to_string())),
            link_timings: Arc::new(RwLock::new(WeComLinkTimings::default())),
        }
    }

    async fn note_inbound_frame(&self) {
        let mut status = self.status.write().await;
        status.last_frame_at = Some(chrono::Utc::now().to_rfc3339());
    }

    #[cfg(test)]
    pub(crate) async fn configure_test_link(&self, endpoint: String, timings: WeComLinkTimings) {
        *self.ws_endpoint.write().await = endpoint;
        *self.link_timings.write().await = timings;
    }

    /// Run the reconnect loop without touching the process-wide active gateway
    /// slot, so link tests can run without `start()`.
    #[cfg(test)]
    pub(crate) async fn run_loop_for_test(
        &self,
        bot_id: String,
        secret: String,
        shutdown_rx: oneshot::Receiver<()>,
    ) {
        *self.is_running.write().await = true;
        self.run_gateway_loop(bot_id, secret, shutdown_rx).await;
    }

    /// Remember the driver the core pipeline is using so proactive MCP sends
    /// can piggyback on its open stream. Pass a downgrade of the same `Arc`
    /// handed to `use_core_pipeline`.
    pub async fn bind_live_driver(&self, driver: Weak<WeComDriver>) {
        *self.live_driver.write().await = driver;
    }

    pub async fn set_config(&self, config: WeComConfig) {
        *self.config.write().await = config;
    }

    /// Persist the outbox under this path so a daemon restart does not drop
    /// queued proactive sends.
    pub fn set_outbox_path(&self, path: std::path::PathBuf) {
        self.outbox.set_persist_path(path);
    }

    pub fn outbox_stats(&self) -> crate::wecom_outbox::OutboxStats {
        self.outbox.stats()
    }

    /// The configured bot id for this gateway. Used by the channel manager to
    /// route bot-pinned sends and report per-bot status across a multi-bot fleet.
    pub async fn bot_id(&self) -> String {
        self.config.read().await.bot_id.clone()
    }

    /// Route inbound messages through the core pipeline instead of the inline
    /// handler. Set by the daemon at boot; unset leaves the pre-driver path.
    pub async fn use_core_pipeline(&self, sink: Arc<dyn driver::InboundSink>) {
        *self.inbound_sink.write().await = Some(sink);
    }

    /// A driver over this gateway's live connection, for the core to render
    /// replies through. Shares the config and websocket sink rather than
    /// copying them, so a reconnect is visible to both.
    pub fn as_driver(&self) -> WeComDriver {
        WeComDriver::new(self.clone())
    }

    pub fn workspace_path(&self) -> &str {
        &self.workspace_path
    }

    pub async fn get_status(&self) -> WeComGatewayStatusResponse {
        let mut status = self.status.read().await.clone();
        let stats = self.outbox.stats();
        status.outbox_pending = stats.pending as u64;
        status.outbox_dropped_full = stats.dropped_full;
        status.outbox_dropped_retries = stats.dropped_retries;
        if status.status != WeComGatewayStatus::Connected {
            if let Some(since) = *self.disconnected_since.read().await {
                status.disconnected_secs = Some(since.elapsed().as_secs());
            }
        }
        status
    }

    async fn set_status(&self, status: WeComGatewayStatus, error: Option<String>) {
        {
            let mut s = self.status.write().await;
            s.status = status.clone();
            s.error_message = error;
        }
        let mut since = self.disconnected_since.write().await;
        match status {
            WeComGatewayStatus::Connected => *since = None,
            WeComGatewayStatus::Disconnected | WeComGatewayStatus::Error => {
                if since.is_none() {
                    *since = Some(Instant::now());
                }
            }
            WeComGatewayStatus::Connecting => {}
        }
    }

    pub async fn start(&self) -> Result<(), String> {
        let is_running = *self.is_running.read().await;
        if is_running {
            return Err("WeCom gateway is already running".to_string());
        }

        let config = self.config.read().await.clone();
        if config.bot_id.is_empty() || config.secret.is_empty() {
            return Err("WeCom bot_id and secret are required".to_string());
        }

        *self.is_running.write().await = true;
        *get_active_gateway_holder().write().await = Some(self.clone());
        self.set_status(WeComGatewayStatus::Connecting, None).await;

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        *self.shutdown_tx.write().await = Some(shutdown_tx);

        let gateway = self.clone();
        let bot_id = config.bot_id.clone();
        let secret = config.secret.clone();

        tokio::spawn(async move {
            gateway.run_gateway_loop(bot_id, secret, shutdown_rx).await;
        });

        Ok(())
    }

    pub async fn stop(&self) -> Result<(), String> {
        let shutdown_tx = self.shutdown_tx.write().await.take();
        if let Some(tx) = shutdown_tx {
            let _ = tx.send(());
        }
        *get_active_gateway_holder().write().await = None;
        *self.shared_ws_sink.write().await = None;
        *self.is_running.write().await = false;
        self.set_status(WeComGatewayStatus::Disconnected, None)
            .await;
        Ok(())
    }

    /// Consuming shutdown used by the amuxd channel manager.
    pub async fn shutdown(self) {
        if let Err(e) = self.stop().await {
            eprintln!("[WeCom] shutdown: {e}");
        }
    }

    async fn run_gateway_loop(
        &self,
        bot_id: String,
        secret: String,
        mut shutdown_rx: oneshot::Receiver<()>,
    ) {
        let reconnect_wait = self.link_timings.read().await.reconnect_wait;
        let mut backoff = reconnect_wait;
        let mut kicked_backoff = KICKED_WAIT_MIN;

        loop {
            let began = Instant::now();
            let ended = self
                .connect_and_run(&bot_id, &secret, &mut shutdown_rx)
                .await;
            if began.elapsed() >= STABLE_LINK {
                backoff = reconnect_wait;
            }
            if began.elapsed() >= KICKED_WAIT_MAX {
                kicked_backoff = KICKED_WAIT_MIN;
            }
            let wait = match ended {
                Ok(WsExitReason::Shutdown) => {
                    println!("[WeCom] Gateway shut down gracefully");
                    break;
                }
                Ok(WsExitReason::Kicked) => {
                    let wait = kicked_backoff;
                    kicked_backoff = (kicked_backoff * 2).min(KICKED_WAIT_MAX);
                    let message = format!(
                        "Another program connected with this bot, so WeCom closed this connection. Trying again in {}s.",
                        wait.as_secs()
                    );
                    eprintln!("[WeCom] {message}");
                    self.set_status(WeComGatewayStatus::Error, Some(message))
                        .await;
                    wait
                }
                Ok(WsExitReason::Disconnected) => {
                    let wait = backoff;
                    backoff = (backoff * 2).min(RECONNECT_WAIT_MAX);
                    eprintln!("[WeCom] Disconnected, reconnecting in {}s", wait.as_secs());
                    self.set_status(WeComGatewayStatus::Connecting, None).await;
                    wait
                }
                Err(e) => {
                    eprintln!("[WeCom] Gateway error: {}", e);
                    self.set_status(WeComGatewayStatus::Error, Some(e)).await;
                    let wait = backoff;
                    backoff = (backoff * 2).min(RECONNECT_WAIT_MAX);
                    wait
                }
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = &mut shutdown_rx => {
                    println!("[WeCom] Shutdown while waiting to reconnect");
                    break;
                }
            }
        }

        *self.is_running.write().await = false;
        *get_active_gateway_holder().write().await = None;
        self.set_status(WeComGatewayStatus::Disconnected, None)
            .await;
    }

    async fn connect_and_run(
        &self,
        bot_id: &str,
        secret: &str,
        shutdown_rx: &mut oneshot::Receiver<()>,
    ) -> Result<WsExitReason, String> {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{connect_async, tungstenite::Message};

        let endpoint = self.ws_endpoint.read().await.clone();
        let timings = *self.link_timings.read().await;
        println!("[WeCom] Connecting to {}", endpoint);

        let subscribe = async {
            let (ws_stream, _) = connect_async(&endpoint)
                .await
                .map_err(|e| format!("WebSocket connect failed: {}", e))?;
            let (mut ws_sink, mut ws_stream) = ws_stream.split();

            let subscribe_msg = serde_json::json!({
                "cmd": "aibot_subscribe",
                "headers": { "req_id": uuid::Uuid::new_v4().to_string() },
                "body": { "bot_id": bot_id, "secret": secret }
            });
            ws_sink
                .send(Message::Text(subscribe_msg.to_string().into()))
                .await
                .map_err(|e| format!("Failed to send subscribe: {}", e))?;

            // Only the answer to the subscribe says we are connected; a ping
            // may come first, and a close is a refusal.
            let answer = loop {
                match ws_stream.next().await {
                    Some(Ok(Message::Text(text))) => break text,
                    Some(Ok(Message::Close(_))) | None => {
                        return Err("WebSocket closed before subscribe response".to_string())
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => return Err(format!("Subscribe response error: {}", e)),
                }
            };
            let resp: serde_json::Value = serde_json::from_str(&answer)
                .map_err(|e| format!("Invalid subscribe response: {}", e))?;
            // WeCom API uses "errcode"/"errmsg" fields (not "code"/"msg")
            let code = resp.get("errcode").and_then(|c| c.as_i64()).unwrap_or(-1);
            if code != 0 {
                let msg = resp
                    .get("errmsg")
                    .and_then(|m| m.as_str())
                    .unwrap_or("Unknown error");
                return Err(format!("Subscribe failed (code {}): {}", code, msg));
            }
            Ok((ws_sink, ws_stream))
        };
        // Bounded, and interruptible: a stop that waits out a stalled connect
        // would leave this loop to subscribe later and kick its replacement.
        let (ws_sink, mut ws_stream) = tokio::select! {
            linked = tokio::time::timeout(CONNECT_TIMEOUT, subscribe) => {
                linked.map_err(|_| "Connecting to WeCom timed out".to_string())??
            }
            _ = &mut *shutdown_rx => return Ok(WsExitReason::Shutdown),
        };
        println!("[WeCom] Subscribed successfully");

        self.set_status(WeComGatewayStatus::Connected, None).await;
        {
            let mut s = self.status.write().await;
            s.bot_id = Some(bot_id.to_string());
        }
        self.note_inbound_frame().await;
        let mut last_inbound = Instant::now();

        // Heartbeat task
        let ws_sink = Arc::new(tokio::sync::Mutex::new(ws_sink));
        *self.shared_ws_sink.write().await = Some(Arc::clone(&ws_sink));
        let flusher = self.clone();
        tokio::spawn(async move {
            flusher.flush_outbox().await;
            flusher.schedule_outbox_retry();
        });
        let ws_sink_hb = Arc::clone(&ws_sink);
        let (hb_shutdown_tx, mut hb_shutdown_rx) = mpsc::channel::<()>(1);
        let (hb_fault_tx, mut hb_fault_rx) = mpsc::channel::<WeComLinkFault>(1);
        let heartbeat_gateway = self.clone();

        let heartbeat_handle = tokio::spawn(async move {
            let mut missed_acks = 0u32;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(timings.heartbeat_interval) => {
                        use futures_util::SinkExt;
                        let req_id = uuid::Uuid::new_v4().to_string();
                        let ping_json = serde_json::json!({
                            "cmd": "ping",
                            "headers": { "req_id": req_id }
                        });
                        let ping = tokio_tungstenite::tungstenite::Message::Text(
                            ping_json.to_string().into(),
                        );
                        let (ack_tx, ack_rx) = oneshot::channel();
                        heartbeat_gateway
                            .pending_responses
                            .lock()
                            .await
                            .insert(req_id.clone(), ack_tx);

                        let send_result = tokio::time::timeout(timings.heartbeat_timeout, async {
                            ws_sink_hb.lock().await.send(ping).await
                        })
                        .await;
                        match send_result {
                            Ok(Ok(())) => {}
                            Ok(Err(e)) => {
                                heartbeat_gateway
                                    .pending_responses
                                    .lock()
                                    .await
                                    .remove(&req_id);
                                let message = format!("Heartbeat ping failed: {e}");
                                eprintln!("[WeCom] {message}; closing connection so the gateway can reconnect");
                                let _ = hb_fault_tx
                                    .send(WeComLinkFault::HeartbeatSendFailed(message))
                                    .await;
                                break;
                            }
                            Err(_) => {
                                heartbeat_gateway
                                    .pending_responses
                                    .lock()
                                    .await
                                    .remove(&req_id);
                                let message = "Heartbeat ping send timed out".to_string();
                                eprintln!("[WeCom] {message}; closing connection so the gateway can reconnect");
                                let _ = hb_fault_tx
                                    .send(WeComLinkFault::HeartbeatSendFailed(message))
                                    .await;
                                break;
                            }
                        }

                        match tokio::time::timeout(timings.heartbeat_timeout, ack_rx).await {
                            Ok(Ok(_)) => {
                                missed_acks = 0;
                            }
                            _ => {
                                heartbeat_gateway
                                    .pending_responses
                                    .lock()
                                    .await
                                    .remove(&req_id);
                                missed_acks = missed_acks.saturating_add(1);
                                eprintln!(
                                    "[WeCom] Heartbeat ack timeout ({missed_acks}/{})",
                                    timings.max_missed_acks
                                );
                                if missed_acks >= timings.max_missed_acks {
                                    eprintln!(
                                        "[WeCom] Heartbeat ack missed {missed_acks} times; closing connection so the gateway can reconnect"
                                    );
                                    let _ = hb_fault_tx
                                        .send(WeComLinkFault::HeartbeatAckTimeout {
                                            missed: missed_acks,
                                        })
                                        .await;
                                    break;
                                }
                            }
                        }
                    }
                    _ = hb_shutdown_rx.recv() => {
                        break;
                    }
                }
            }
        });

        // Main event loop. A half-open socket can leave `ws_stream.next()`
        // pending forever, so idle and heartbeat faults are selected alongside
        // the read instead of waiting for Close / Err / None.
        let exit_reason = loop {
            let idle_wait = timings
                .inbound_idle_timeout
                .saturating_sub(last_inbound.elapsed());
            tokio::select! {
                msg = ws_stream.next() => {
                    match msg {
                        Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
                            last_inbound = Instant::now();
                            self.note_inbound_frame().await;
                            if is_disconnected_event(&text) {
                                break WsExitReason::Kicked;
                            }
                            let ws_sink_clone = Arc::clone(&ws_sink);
                            // Spawn message handling as a separate task so we don't block the WS loop
                            // (same pattern as Feishu gateway)
                            let gateway = self.clone();
                            tokio::spawn(async move {
                                gateway.handle_ws_message(&text, ws_sink_clone).await;
                            });
                        }
                        Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(_)))
                        | Some(Ok(tokio_tungstenite::tungstenite::Message::Pong(_)))
                        | Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(_))) => {
                            last_inbound = Instant::now();
                            self.note_inbound_frame().await;
                        }
                        Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) => {
                            println!("[WeCom] WebSocket closed by server");
                            break WsExitReason::Disconnected;
                        }
                        Some(Err(e)) => {
                            eprintln!("[WeCom] WebSocket error: {}", e);
                            break WsExitReason::Disconnected;
                        }
                        None => {
                            println!("[WeCom] WebSocket stream ended");
                            break WsExitReason::Disconnected;
                        }
                        _ => {} // Ignore Frame, etc.
                    }
                }
                fault = hb_fault_rx.recv() => {
                    match fault {
                        Some(WeComLinkFault::HeartbeatSendFailed(message)) => {
                            eprintln!("[WeCom] Main loop exiting after heartbeat send failure: {message}");
                        }
                        Some(WeComLinkFault::HeartbeatAckTimeout { missed }) => {
                            eprintln!("[WeCom] Main loop exiting after {missed} missed heartbeat acks");
                        }
                        None => {
                            eprintln!("[WeCom] Heartbeat task ended without a shutdown signal");
                        }
                    }
                    break WsExitReason::Disconnected;
                }
                _ = tokio::time::sleep(idle_wait) => {
                    eprintln!(
                        "[WeCom] No inbound frame for {}s; closing connection so the gateway can reconnect",
                        timings.inbound_idle_timeout.as_secs()
                    );
                    break WsExitReason::Disconnected;
                }
                _ = &mut *shutdown_rx => {
                    println!("[WeCom] Shutdown signal received");
                    break WsExitReason::Shutdown;
                }
            }
        };

        *self.shared_ws_sink.write().await = None;
        let _ = hb_shutdown_tx.send(()).await;
        heartbeat_handle.abort();
        Ok(exit_reason)
    }

    async fn handle_ws_message(&self, text: &str, ws_sink: WsSink) {
        let msg: WeComWsMessage = match serde_json::from_str(text) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("[WeCom] Failed to parse message: {}", e);
                return;
            }
        };

        match msg.cmd.as_str() {
            "aibot_msg_callback" => {
                if let Some(body) = msg.body {
                    let callback: WeComMsgCallback = match serde_json::from_value(body) {
                        Ok(c) => c,
                        Err(e) => {
                            eprintln!("[WeCom] Failed to parse callback: {}", e);
                            return;
                        }
                    };
                    // Extract original req_id for reply
                    let req_id = msg
                        .headers
                        .as_ref()
                        .and_then(|h| h.get("req_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    self.handle_message_callback(callback, req_id, ws_sink)
                        .await;
                }
            }
            "aibot_event_callback" => {
                if let Some(body) = msg.body {
                    let eventtype = body
                        .get("event")
                        .and_then(|e| e.get("eventtype"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    println!("[WeCom] Received event callback: {eventtype}");
                    let req_id = msg
                        .headers
                        .as_ref()
                        .and_then(|h| h.get("req_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    match eventtype {
                        "enter_chat" => {
                            self.handle_enter_chat(&req_id, &ws_sink).await;
                        }
                        "template_card_event" => {
                            if !self.route_card_choice(&body, &req_id).await {
                                self.handle_template_card_event(&body, &req_id, &ws_sink)
                                    .await;
                            }
                        }
                        "feedback_event" => {
                            let feedback = body
                                .get("event")
                                .and_then(|e| e.get("feedback"))
                                .and_then(|f| f.as_str())
                                .unwrap_or("unknown");
                            println!("[WeCom] User feedback received: {}", feedback);
                        }
                        _ => {
                            println!("[WeCom] Unhandled event type: {}", eventtype);
                        }
                    }
                }
            }
            "" => {
                // WeCom acknowledgment/response — route to pending waiters or log errors
                let raw: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
                let req_id = raw
                    .get("headers")
                    .and_then(|h| h.get("req_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");

                // If someone is waiting for this req_id, deliver the response
                if !req_id.is_empty() {
                    let mut pending = self.pending_responses.lock().await;
                    if let Some(tx) = pending.remove(req_id) {
                        let _ = tx.send(raw.clone());
                        return;
                    }
                }

                // Otherwise log errors as before
                if let Some(body) = &msg.body {
                    let errcode = body.get("errcode").and_then(|c| c.as_i64()).unwrap_or(0);
                    if errcode != 0 {
                        let errmsg = body.get("errmsg").and_then(|m| m.as_str()).unwrap_or("");
                        eprintln!("[WeCom] Response error: code={}, msg={}", errcode, errmsg);
                    }
                }
                let errcode = raw.get("errcode").and_then(|c| c.as_i64()).unwrap_or(0);
                if errcode != 0 {
                    let errmsg = raw.get("errmsg").and_then(|m| m.as_str()).unwrap_or("");
                    eprintln!("[WeCom] Response error: code={}, msg={}", errcode, errmsg);
                }
            }
            "pong" => {
                // Application-level pong, if the server sends one. The usual
                // ping ack is an empty-cmd frame keyed by req_id.
            }
            _ => {
                println!("[WeCom] Unhandled command: {}", msg.cmd);
            }
        }
    }

    async fn handle_message_callback(
        &self,
        msg: WeComMsgCallback,
        req_id: String,
        // The core renders the reply now; the socket is no longer the
        // callback's business.
        _ws_sink: WsSink,
    ) {
        let userid = msg.from.as_ref().map(|f| f.userid.as_str()).unwrap_or("");
        println!(
            "[WeCom] Callback: msgid={}, msgtype={}, chattype={}, userid={}",
            msg.msgid,
            msg.msgtype,
            msg.chattype,
            redact_userid(userid)
        );
        // The core pipeline, when the daemon has wired it. Dedup lives inside
        // it (one store for every channel), so this branch sits ABOVE the
        // inline tracker rather than after it — claiming here too would make
        // the core's own claim always lose.
        let core_sink = self.inbound_sink.read().await.clone();
        if let Some(sink) = core_sink {
            let (bot_id, bot_name, enabled) = {
                let cfg = self.config.read().await;
                (cfg.bot_id.clone(), cfg.bot_name.clone(), cfg.enabled)
            };
            match normalize_callback(&msg, &bot_id, &req_id, bot_name.as_deref()) {
                Some(inbound) => {
                    if enabled && !self.sender_allowed(&inbound).await {
                        println!(
                            "[WeCom] inbound refused by allow_from (chattype={}, userid={})",
                            msg.chattype,
                            redact_userid(userid)
                        );
                        return;
                    }
                    if enabled {
                        for att in &inbound.attachments {
                            if let driver::AttachmentSource::Deferred(fetch) = &att.source {
                                let fetch = fetch.clone();
                                tokio::spawn(async move { fetch.prefetch().await });
                            }
                        }
                    }
                    sink.accept(inbound).await
                }
                None => {
                    println!("[WeCom] Unsupported message type: {}", msg.msgtype);
                    if enabled {
                        self.say_unsupported(&msg).await;
                    }
                }
            }
        }
    }

    /// Silence reads as a bot that is down, so say what it cannot read.
    async fn say_unsupported(&self, msg: &WeComMsgCallback) {
        let (chatid, chat_type) = if msg.chattype == "group" {
            (msg.chatid.as_str(), 2)
        } else {
            (msg.from.as_ref().map_or("", |f| f.userid.as_str()), 1)
        };
        if chatid.is_empty() {
            return;
        }
        let text = i18n::t(i18n::MsgKey::UnsupportedMessageType, i18n::locale());
        if let Err(e) = self.send_or_queue(chatid, chat_type, &text).await {
            eprintln!("[WeCom] could not say the message is unsupported: {e}");
        }
    }

    /// Handle enter_chat event — send welcome message
    async fn handle_enter_chat(&self, req_id: &str, ws_sink: &WsSink) {
        use futures_util::SinkExt;

        let locale = i18n::locale();
        let welcome = serde_json::json!({
            "cmd": "aibot_respond_welcome_msg",
            "headers": { "req_id": req_id },
            "body": {
                "msgtype": "text",
                "text": {
                    "content": i18n::t(i18n::MsgKey::WecomWelcome, locale)
                }
            }
        });

        match ws_sink
            .lock()
            .await
            .send(tokio_tungstenite::tungstenite::Message::Text(
                welcome.to_string().into(),
            ))
            .await
        {
            Ok(_) => println!("[WeCom] Welcome message sent"),
            Err(e) => eprintln!("[WeCom] Failed to send welcome message: {}", e),
        }
    }

    /// Handle template_card_event — user clicked a button on a template card
    async fn handle_template_card_event(
        &self,
        body: &serde_json::Value,
        req_id: &str,
        ws_sink: &WsSink,
    ) {
        use futures_util::SinkExt;

        // Extract the clicked button key from the event
        let event = match body.get("event") {
            Some(e) => e,
            None => {
                eprintln!("[WeCom] Template card event missing 'event' field");
                return;
            }
        };

        // A button press arrives as `event.template_card_event.event_key`
        // (seen on a real bot, 2026-09-18); the other two shapes are kept for
        // the selection cards this path was written for.
        let selected_key = event
            .get("template_card_event")
            .and_then(|t| t.get("event_key"))
            .and_then(|k| k.as_str())
            .or_else(|| {
                event
                    .get("selected_items")
                    .and_then(|items| items.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|item| item.get("key"))
                    .and_then(|k| k.as_str())
            })
            .or_else(|| event.get("key").and_then(|k| k.as_str()))
            .unwrap_or("");

        if selected_key.is_empty() {
            println!("[WeCom] Template card event with no selected key");
            return;
        }

        println!("[WeCom] Template card button clicked: key={}", selected_key);

        // Parse key format: "q:{question_id}:{option_index}:{option_value}"
        let parts: Vec<&str> = selected_key.splitn(4, ':').collect();
        if parts.len() < 4 || parts[0] != "q" {
            println!("[WeCom] Unexpected button key format: {}", selected_key);
            return;
        }
        let question_id = parts[1];
        let option_index: usize = parts[2].parse().unwrap_or(0);
        let option_value = parts[3];

        // Answer the pending question
        if let Some(entry) = self
            .pending_questions
            .take_by_question_id(question_id)
            .await
        {
            let _ = entry.answer_tx.send(option_value.to_string());
            println!(
                "[WeCom] Question {} answered via card: {}",
                question_id, option_value
            );
        } else {
            println!("[WeCom] No pending question found for id={}", question_id);
        }

        // Update the card — highlight selected button, grey out others
        let metadata = self.card_metadata.write().await.remove(question_id);
        if let Some(meta) = metadata {
            let button_list: Vec<serde_json::Value> = meta
                .options
                .iter()
                .enumerate()
                .map(|(i, opt)| {
                    let value = opt.value.as_deref().unwrap_or(&opt.label);
                    let (text, style) = if i == option_index {
                        (format!("✓ {}", opt.label), 1) // highlighted
                    } else {
                        (opt.label.clone(), 2) // grey
                    };
                    serde_json::json!({
                        "text": text,
                        "style": style,
                        "key": format!("q:{}:{}:{}", question_id, i, value)
                    })
                })
                .collect();

            let task_id = format!("q:{}", question_id);

            let update_msg = serde_json::json!({
                "cmd": "aibot_respond_update_msg",
                "headers": { "req_id": req_id },
                "body": {
                    "response_type": "update_template_card",
                    "template_card": {
                        "card_type": "button_interaction",
                        "main_title": { "title": "AI Question" },
                        "sub_title_text": meta.question_text,
                        "button_list": button_list,
                        "task_id": task_id
                    }
                }
            });

            match ws_sink
                .lock()
                .await
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    update_msg.to_string().into(),
                ))
                .await
            {
                Ok(_) => println!("[WeCom] Card updated: task_id={}", task_id),
                Err(e) => eprintln!("[WeCom] Failed to update card: {}", e),
            }
        }
    }

    /// Send one stream frame and wait for the WS ack (same callback req_id,
    /// serialized by the pacer so waiters do not collide).
    async fn send_stream_chunk_acked(
        &self,
        req_id: &str,
        stream_id: &str,
        content: &str,
        finish: bool,
        ws_sink: &WsSink,
        timeout: Duration,
    ) -> Result<(), SendError> {
        let reply = serde_json::json!({
            "cmd": "aibot_respond_msg",
            "headers": { "req_id": req_id },
            "body": {
                "msgtype": "stream",
                "stream": {
                    "id": stream_id,
                    "finish": finish,
                    "content": content,
                },
            }
        });
        self.send_json_acked_retry(reply, req_id, ws_sink, timeout)
            .await
    }

    async fn sender_allowed(&self, msg: &driver::InboundMessage) -> bool {
        let cfg = self.config.read().await;
        if !cfg.allow_from.is_empty() && !listed(&cfg.allow_from, &msg.sender.external_id) {
            return false;
        }
        if msg.conversation.kind == driver::ConversationKind::Group
            && !cfg.group_allow_from.is_empty()
            && !listed(&cfg.group_allow_from, &msg.conversation.id)
        {
            return false;
        }
        true
    }

    /// Send a proactive message to a WeCom conversation via aibot_send_msg.
    /// Requires the gateway to be connected and the target user to have
    /// previously messaged the bot in that conversation.
    ///
    /// While the chat's reply bubble is open the text is shown there and held
    /// until the bubble closes, because WeCom may drop a message sent
    /// meanwhile. [`ProactiveDelivery::Queued`] covers that and the outbox;
    /// [`ProactiveDelivery::Sent`] means WeCom acked it. A rejection is `Err`.
    pub async fn send_chat_message(
        &self,
        chatid: &str,
        chat_type: u32,
        text: &str,
    ) -> Result<ProactiveDelivery, String> {
        if chat_type == 1 && wecom_delivery::is_open_userid(chatid) {
            return Err(wecom_delivery::open_userid_diagnostic(Some(chatid)));
        }
        if !text.trim().is_empty() {
            let driver = self.live_driver.read().await.upgrade();
            if let Some(driver) = driver {
                if driver.put_on_bubble(chatid, text, BubbleText::Push).await {
                    return Ok(ProactiveDelivery::Queued);
                }
            }
        }
        let chunks = if text.len() > wecom_delivery::PROACTIVE_CHUNK_BYTES {
            wecom_delivery::split_proactive_text(text, wecom_delivery::PROACTIVE_CHUNK_BYTES)
        } else {
            vec![text.to_string()]
        };
        let mut delivery = ProactiveDelivery::Sent;
        for (i, chunk) in chunks.iter().enumerate() {
            if i > 0 {
                tokio::time::sleep(wecom_delivery::QUOTA_SAFE_GAP).await;
            }
            match self.send_or_queue(chatid, chat_type, chunk).await? {
                ProactiveDelivery::Queued => delivery = ProactiveDelivery::Queued,
                ProactiveDelivery::Sent => {}
            }
        }
        Ok(delivery)
    }

    /// Something the agent says to the chat whose turn it is running: shown in
    /// the reply bubble now and kept above the answer. False when no bubble is
    /// open there.
    pub async fn note_on_open_reply(&self, chatid: &str, text: &str) -> bool {
        let driver = self.live_driver.read().await.upgrade();
        match driver {
            Some(driver) => driver.put_on_bubble(chatid, text, BubbleText::Note).await,
            None => false,
        }
    }

    /// Send now. A send WeCom did not answer goes to the outbox, which is
    /// flushed after a reconnect and retried while the link is up.
    async fn send_or_queue(
        &self,
        chatid: &str,
        chat_type: u32,
        text: &str,
    ) -> Result<ProactiveDelivery, String> {
        match self
            .send_chat_message_attempt(chatid, chat_type, text)
            .await
        {
            Ok(()) => Ok(ProactiveDelivery::Sent),
            Err(e) if is_outbox_failure(&e) => {
                if let Some(dropped) = self.outbox.enqueue(PendingSend::text(
                    chatid.to_string(),
                    chat_type,
                    text.to_string(),
                )) {
                    eprintln!(
                        "[WeCom] outbox full; dropped a pending send (dropped_full={})",
                        self.outbox.stats().dropped_full
                    );
                    let _ = dropped;
                }
                eprintln!("[WeCom] queued proactive send (chat_type={chat_type}) after {e}");
                self.schedule_outbox_retry();
                Ok(ProactiveDelivery::Queued)
            }
            Err(e) => Err(e.to_string()),
        }
    }

    /// Several messages to one chat, in order, spaced for WeCom's quota.
    async fn send_spaced(
        &self,
        chatid: &str,
        chat_type: u32,
        texts: &[String],
    ) -> Result<(), String> {
        for (i, text) in texts.iter().enumerate() {
            if i > 0 {
                tokio::time::sleep(wecom_delivery::QUOTA_SAFE_GAP).await;
            }
            self.send_or_queue(chatid, chat_type, text).await?;
        }
        Ok(())
    }

    /// Send what a closed bubble was holding, without making the turn wait.
    /// Each is independent, so one refusal does not stop the rest.
    fn spawn_sends(&self, chatid: String, chat_type: u32, texts: Vec<String>) {
        if texts.is_empty() {
            return;
        }
        let gateway = self.clone();
        tokio::spawn(async move {
            for text in texts {
                tokio::time::sleep(wecom_delivery::QUOTA_SAFE_GAP).await;
                if let Err(e) = gateway.send_or_queue(&chatid, chat_type, &text).await {
                    eprintln!("[WeCom] held message to {chatid} refused: {e}");
                }
            }
        });
    }

    /// Retry the outbox on a timer until it is empty. With the socket down it
    /// stops, since the next subscribe flushes; a timeout on a link that stays
    /// up has nothing else to trigger it.
    fn schedule_outbox_retry(&self) {
        if self.outbox.is_empty() || !self.outbox.begin_retry() {
            return;
        }
        let gateway = self.clone();
        tokio::spawn(async move {
            let mut wait = gateway.link_timings.read().await.outbox_retry;
            loop {
                tokio::time::sleep(wait).await;
                if gateway.shared_ws_sink.read().await.is_none() {
                    gateway.outbox.end_retry();
                    return;
                }
                gateway.flush_outbox().await;
                if gateway.outbox.is_empty() {
                    break;
                }
                wait = (wait * 2).min(OUTBOX_RETRY_MAX);
            }
            gateway.outbox.end_retry();
            // Something may have been queued between the check and the release.
            gateway.schedule_outbox_retry();
        });
    }

    async fn send_chat_message_attempt(
        &self,
        chatid: &str,
        chat_type: u32,
        text: &str,
    ) -> Result<(), SendError> {
        let ws_sink = self.shared_ws_sink.read().await.clone().ok_or_else(|| {
            SendError::Transport(
                "WeCom gateway is not connected. Cannot send proactive message.".into(),
            )
        })?;

        let req_id = uuid::Uuid::new_v4().to_string();
        let msg = serde_json::json!({
            "cmd": "aibot_send_msg",
            "headers": { "req_id": req_id },
            "body": {
                "chatid": chatid,
                "chat_type": chat_type,
                "msgtype": "markdown",
                "markdown": { "content": text }
            }
        });

        let ack_timeout = self.link_timings.read().await.send_ack_timeout;
        match self
            .send_json_acked_retry(msg, &req_id, &ws_sink, ack_timeout)
            .await
        {
            Ok(()) => {}
            Err(SendError::Rejected(reason))
                if reason.contains("93006") || wecom_delivery::is_open_userid(chatid) =>
            {
                return Err(SendError::Rejected(wecom_delivery::open_userid_diagnostic(
                    Some(chatid),
                )));
            }
            Err(e) => return Err(e),
        }

        println!("[WeCom] Proactive message sent (chat_type={chat_type})");
        Ok(())
    }

    /// Put a button card into a chat with `aibot_send_msg`.
    ///
    /// Proactive, and delivered even while the chat's stream bubble is open
    /// (verified 2026-09-18). The combined `stream_with_template_card` reply is
    /// not an option on the long connection: it is acked, and the card never
    /// shows.
    async fn send_template_card(
        &self,
        chatid: &str,
        chat_type: u32,
        card: serde_json::Value,
    ) -> Result<(), SendError> {
        let ws_sink = self.shared_ws_sink.read().await.clone().ok_or_else(|| {
            SendError::Transport("WeCom gateway is not connected. Cannot send a card.".into())
        })?;
        let req_id = uuid::Uuid::new_v4().to_string();
        let msg = serde_json::json!({
            "cmd": "aibot_send_msg",
            "headers": { "req_id": req_id },
            "body": {
                "chatid": chatid,
                "chat_type": chat_type,
                "msgtype": "template_card",
                "template_card": card,
            }
        });
        self.send_json_acked_retry(
            msg,
            &req_id,
            &ws_sink,
            wecom_delivery::PROACTIVE_ACK_TIMEOUT,
        )
        .await
    }

    /// Rewrite the card a press came from. Only possible with that press's
    /// event `req_id`, and only within 5 seconds of it.
    async fn update_template_card(
        &self,
        event_req_id: &str,
        card: serde_json::Value,
    ) -> Result<(), SendError> {
        let ws_sink = self.shared_ws_sink.read().await.clone().ok_or_else(|| {
            SendError::Transport("WeCom gateway is not connected. Cannot update a card.".into())
        })?;
        let msg = serde_json::json!({
            "cmd": "aibot_respond_update_msg",
            "headers": { "req_id": event_req_id },
            "body": {
                "response_type": "update_template_card",
                "template_card": card,
            }
        });
        self.send_json_acked_retry(
            msg,
            event_req_id,
            &ws_sink,
            wecom_delivery::STREAM_FRAME_ACK_TIMEOUT,
        )
        .await
    }

    /// A press on one of our choice cards becomes the command it stands for,
    /// from the person who pressed it, through the same pipeline as a typed
    /// message. Returns false for a card this is not about.
    async fn route_card_choice(&self, body: &serde_json::Value, req_id: &str) -> bool {
        let press = body.get("event").and_then(|e| e.get("template_card_event"));
        let Some(reply) = press
            .and_then(|p| p.get("event_key"))
            .and_then(|k| k.as_str())
            .and_then(decode_choice_key)
        else {
            return false;
        };
        let Some(sink) = self.inbound_sink.read().await.clone() else {
            return false;
        };
        let task_id = press
            .and_then(|p| p.get("task_id"))
            .and_then(|t| t.as_str())
            .unwrap_or("");
        let str_field = |k: &str| {
            body.get(k)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        let userid = body
            .get("from")
            .and_then(|f| f.get("userid"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let kind = if str_field("chattype") == "group" {
            driver::ConversationKind::Group
        } else {
            driver::ConversationKind::Direct
        };
        let conversation_id = if kind == driver::ConversationKind::Group {
            str_field("chatid")
        } else {
            userid.clone()
        };
        let bot_id = self.config.read().await.bot_id.clone();
        let inbound = driver::InboundMessage {
            conversation: driver::Conversation {
                channel: "wecom",
                bot_id: (!bot_id.is_empty()).then_some(bot_id),
                kind,
                id: conversation_id,
            },
            sender: driver::ExternalSender {
                external_id: userid,
                display_name: String::new(),
                email: None,
            },
            external_message_id: str_field("msgid"),
            text: reply,
            attachments: Vec::new(),
            addressed_to_bot: true,
            quoted_text: None,
            context_prefix: None,
            after_persisted: None,
            reply_context: Some(card_reply_context(req_id, task_id)),
        };
        if !self.sender_allowed(&inbound).await {
            println!(
                "[WeCom] card press refused by allow_from (userid={})",
                redact_userid(&inbound.sender.external_id)
            );
            return true;
        }
        sink.accept(inbound).await;
        true
    }

    async fn flush_outbox(&self) {
        let items = self.outbox.drain();
        if items.is_empty() {
            return;
        }
        println!("[WeCom] flushing {} pending send(s)", items.len());
        let max_retries = self.config.read().await.final_max_retries.max(1);
        for (i, mut item) in items.into_iter().enumerate() {
            if i > 0 {
                tokio::time::sleep(wecom_delivery::QUOTA_SAFE_GAP).await;
            }
            let send_result = self.flush_one_pending(&item).await;
            match send_result {
                Ok(()) => {}
                Err(e) => {
                    if should_requeue(item.retry_count, max_retries, &e) {
                        item.retry_count += 1;
                        self.outbox.enqueue(item);
                    } else {
                        self.outbox.note_retry_drop();
                        eprintln!(
                            "[WeCom] dropping pending send after {max_retries} retries (dropped_retries={}): {e}",
                            self.outbox.stats().dropped_retries
                        );
                    }
                }
            }
        }
    }

    async fn flush_one_pending(&self, item: &PendingSend) -> Result<(), SendError> {
        if let (Some(filename), Some(encoded)) = (&item.media_filename, &item.media_base64) {
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| SendError::Rejected(format!("queued file unreadable: {e}")))?;
            let ws_sink =
                self.shared_ws_sink.read().await.clone().ok_or_else(|| {
                    SendError::Transport("WeCom gateway is not connected.".into())
                })?;
            let media_type = outbound_media_type(filename, bytes.len());
            let media_id = self
                .upload_media(&bytes, filename, media_type, &ws_sink)
                .await
                .map_err(SendError::Transport)?;
            self.send_media_to_chat(&item.chatid, item.chat_type, &media_id, media_type)
                .await
                .map_err(SendError::Transport)?;
        }
        if item.text.trim().is_empty() {
            return Ok(());
        }
        self.send_chat_message_attempt(&item.chatid, item.chat_type, &item.text)
            .await
    }

    /// Send a WS command and wait for the response (matched by req_id).
    async fn ws_request(
        &self,
        msg: serde_json::Value,
        req_id: &str,
        ws_sink: &WsSink,
    ) -> Result<serde_json::Value, String> {
        self.ws_request_timeout(msg, req_id, ws_sink, Duration::from_secs(30))
            .await
            .map_err(|e| e.to_string())
    }

    async fn ws_request_timeout(
        &self,
        msg: serde_json::Value,
        req_id: &str,
        ws_sink: &WsSink,
        timeout: Duration,
    ) -> Result<serde_json::Value, SendError> {
        use futures_util::SinkExt;

        let (tx, rx) = oneshot::channel();
        self.pending_responses
            .lock()
            .await
            .insert(req_id.to_string(), tx);

        let written = tokio::time::timeout(WS_WRITE_TIMEOUT, async {
            ws_sink
                .lock()
                .await
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    msg.to_string().into(),
                ))
                .await
        })
        .await;
        let write_error = match written {
            Ok(Ok(())) => None,
            Ok(Err(e)) => Some(e.to_string()),
            Err(_) => Some("write timed out".to_string()),
        };
        if let Some(e) = write_error {
            self.pending_responses.lock().await.remove(req_id);
            return Err(SendError::Transport(format!(
                "Failed to send WS request: {e}"
            )));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => {
                self.pending_responses.lock().await.remove(req_id);
                Err(SendError::Transport(
                    "WS response channel closed".to_string(),
                ))
            }
            Err(_) => {
                self.pending_responses.lock().await.remove(req_id);
                Err(SendError::Timeout)
            }
        }
    }

    async fn send_json_acked(
        &self,
        msg: serde_json::Value,
        req_id: &str,
        ws_sink: &WsSink,
        timeout: Duration,
    ) -> Result<(), SendError> {
        let resp = self
            .ws_request_timeout(msg, req_id, ws_sink, timeout)
            .await?;
        wecom_delivery::classify_response(&resp)
    }

    async fn send_json_acked_retry(
        &self,
        msg: serde_json::Value,
        req_id: &str,
        ws_sink: &WsSink,
        timeout: Duration,
    ) -> Result<(), SendError> {
        match self
            .send_json_acked(msg.clone(), req_id, ws_sink, timeout)
            .await
        {
            Ok(()) => Ok(()),
            Err(SendError::Conflict) => {
                for backoff_ms in wecom_delivery::CONFLICT_BACKOFF_MS {
                    tokio::time::sleep(Duration::from_millis(*backoff_ms)).await;
                    match self
                        .send_json_acked(msg.clone(), req_id, ws_sink, timeout)
                        .await
                    {
                        Ok(()) => return Ok(()),
                        Err(SendError::Conflict) => continue,
                        Err(e) => return Err(e),
                    }
                }
                Err(SendError::Conflict)
            }
            Err(SendError::RateLimited { retry_after_ms }) => {
                tokio::time::sleep(Duration::from_millis(
                    retry_after_ms.unwrap_or(wecom_delivery::RATE_LIMIT_RETRY_MS),
                ))
                .await;
                self.send_json_acked(msg, req_id, ws_sink, timeout).await
            }
            Err(SendError::Timeout) => self.send_json_acked(msg, req_id, ws_sink, timeout).await,
            Err(e) => Err(e),
        }
    }

    /// Upload media data to WeCom via the 3-step WebSocket upload protocol.
    /// `media_type` is one of: "image", "voice", "video", "file".
    /// Returns the media_id on success.
    async fn upload_media(
        &self,
        data: &[u8],
        filename: &str,
        media_type: &str,
        ws_sink: &WsSink,
    ) -> Result<String, String> {
        let total_size = data.len();
        if total_size == 0 {
            return Err(format!("{filename} is empty"));
        }
        if total_size > OUTBOUND_FILE_MAX_BYTES {
            return Err(format!(
                "{filename} is {:.1} MB; WeCom takes files up to {} MB",
                total_size as f64 / MB as f64,
                OUTBOUND_FILE_MAX_BYTES / MB
            ));
        }
        let filename = clip_filename(filename);
        let md5_hash = format!("{:x}", md5::compute(data));
        const CHUNK_SIZE: usize = 512 * 1024; // Max 512KB per chunk
        let total_chunks = total_size.div_ceil(CHUNK_SIZE);

        // Step 1: Init
        let init_req_id = uuid::Uuid::new_v4().to_string();
        let init_msg = serde_json::json!({
            "cmd": "aibot_upload_media_init",
            "headers": { "req_id": &init_req_id },
            "body": {
                "type": media_type,
                "filename": filename,
                "total_size": total_size,
                "total_chunks": total_chunks,
                "md5": &md5_hash,
            }
        });
        let init_resp = self.ws_request(init_msg, &init_req_id, ws_sink).await?;
        wecom_delivery::classify_response(&init_resp).map_err(|e| format!("upload init: {e}"))?;
        let upload_id = init_resp
            .get("body")
            .and_then(|b| b.get("upload_id"))
            .and_then(|u| u.as_str())
            .ok_or_else(|| {
                format!(
                    "No upload_id in init response: {}",
                    serde_json::to_string(&init_resp).unwrap_or_default()
                )
            })?
            .to_string();

        println!(
            "[WeCom] Media upload init: type={}, upload_id={}, chunks={}",
            media_type, upload_id, total_chunks
        );

        // Step 2: Upload chunks
        for i in 0..total_chunks {
            let start = i * CHUNK_SIZE;
            let end = (start + CHUNK_SIZE).min(total_size);
            let chunk_data = base64::engine::general_purpose::STANDARD.encode(&data[start..end]);

            let chunk_req_id = uuid::Uuid::new_v4().to_string();
            let chunk_msg = serde_json::json!({
                "cmd": "aibot_upload_media_chunk",
                "headers": { "req_id": &chunk_req_id },
                "body": {
                    "upload_id": &upload_id,
                    "chunk_index": i,
                    "base64_data": &chunk_data,
                }
            });
            let chunk_resp = self.ws_request(chunk_msg, &chunk_req_id, ws_sink).await?;
            wecom_delivery::classify_response(&chunk_resp)
                .map_err(|e| format!("upload chunk {i}: {e}"))?;
        }

        // Step 3: Finish
        let finish_req_id = uuid::Uuid::new_v4().to_string();
        let finish_msg = serde_json::json!({
            "cmd": "aibot_upload_media_finish",
            "headers": { "req_id": &finish_req_id },
            "body": {
                "upload_id": &upload_id,
            }
        });
        let finish_resp = self.ws_request(finish_msg, &finish_req_id, ws_sink).await?;
        wecom_delivery::classify_response(&finish_resp)
            .map_err(|e| format!("upload finish: {e}"))?;
        let media_id = finish_resp
            .get("body")
            .and_then(|b| b.get("media_id"))
            .and_then(|m| m.as_str())
            .ok_or_else(|| {
                format!(
                    "No media_id in finish response: {}",
                    serde_json::to_string(&finish_resp).unwrap_or_default()
                )
            })?
            .to_string();

        println!(
            "[WeCom] Media upload complete: type={}, media_id={}",
            media_type,
            &media_id[..media_id.len().min(20)]
        );
        Ok(media_id)
    }

    /// Send a media message as a reply (image/voice/video/file).
    #[allow(dead_code)]
    async fn send_media_reply(
        &self,
        req_id: &str,
        media_id: &str,
        media_type: &str,
        ws_sink: &WsSink,
    ) -> Result<(), String> {
        use futures_util::SinkExt;

        let reply = serde_json::json!({
            "cmd": "aibot_respond_msg",
            "headers": { "req_id": req_id },
            "body": {
                "msgtype": media_type,
                media_type: { "media_id": media_id },
            }
        });

        ws_sink
            .lock()
            .await
            .send(tokio_tungstenite::tungstenite::Message::Text(
                reply.to_string().into(),
            ))
            .await
            .map_err(|e| format!("Failed to send {} reply: {}", media_type, e))
    }

    /// Proactive send wrapper for the `amuxd mcp-server` MCP `send` tool.
    /// `user_id` is a WeCom internal/external userid; chat_type is fixed at
    /// 1 (single chat). Optionally uploads + sends a file before the text.
    pub async fn send_to_user_with_optional_media(
        &self,
        user_id: &str,
        text: &str,
        media: Option<(Vec<u8>, String)>,
    ) -> Result<ProactiveDelivery, String> {
        self.send_with_optional_media(user_id, 1, text, media).await
    }

    /// Proactive send wrapper for the `amuxd mcp-server` MCP `send` tool.
    /// `chat_id` is a WeCom group chat id; chat_type is fixed at 2 (group).
    /// Optionally uploads + sends a file before the text.
    pub async fn send_to_chat_with_optional_media(
        &self,
        chat_id: &str,
        text: &str,
        media: Option<(Vec<u8>, String)>,
    ) -> Result<ProactiveDelivery, String> {
        self.send_with_optional_media(chat_id, 2, text, media).await
    }

    async fn send_with_optional_media(
        &self,
        chatid: &str,
        chat_type: u32,
        text: &str,
        media: Option<(Vec<u8>, String)>,
    ) -> Result<ProactiveDelivery, String> {
        if chat_type == 1 && wecom_delivery::is_open_userid(chatid) {
            return Err(wecom_delivery::open_userid_diagnostic(Some(chatid)));
        }
        if let Some((bytes, filename)) = media {
            if self.shared_ws_sink.read().await.is_none() {
                use base64::Engine as _;
                let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
                if let Some(dropped) = self.outbox.enqueue(PendingSend {
                    chatid: chatid.to_string(),
                    chat_type,
                    text: text.to_string(),
                    retry_count: 0,
                    media_filename: Some(filename),
                    media_base64: Some(encoded),
                }) {
                    eprintln!(
                        "[WeCom] outbox full; dropped a pending file send (dropped_full={})",
                        self.outbox.stats().dropped_full
                    );
                    let _ = dropped;
                }
                eprintln!(
                    "[WeCom] queued file send (chat_type={chat_type}); socket is down, will retry after reconnect"
                );
                self.schedule_outbox_retry();
                return Ok(ProactiveDelivery::Queued);
            }
            let ws_sink = self.shared_ws_sink.read().await.clone().ok_or_else(|| {
                "WeCom gateway is not connected. File send is retryable after reconnect."
                    .to_string()
            })?;
            let media_type = outbound_media_type(&filename, bytes.len());
            let media_id = self
                .upload_media(&bytes, &filename, media_type, &ws_sink)
                .await?;
            self.send_media_to_chat(chatid, chat_type, &media_id, media_type)
                .await?;
        }
        if !text.is_empty() {
            return self.send_chat_message(chatid, chat_type, text).await;
        }
        Ok(ProactiveDelivery::Sent)
    }

    /// Send a media message proactively to a chat (image/voice/video/file).
    /// `Ok` means WeCom accepted it.
    pub async fn send_media_to_chat(
        &self,
        chatid: &str,
        chat_type: u32,
        media_id: &str,
        media_type: &str,
    ) -> Result<(), String> {
        let ws_sink = self
            .shared_ws_sink
            .read()
            .await
            .clone()
            .ok_or_else(|| "WeCom gateway is not connected.".to_string())?;

        let req_id = uuid::Uuid::new_v4().to_string();
        let msg = serde_json::json!({
            "cmd": "aibot_send_msg",
            "headers": { "req_id": &req_id },
            "body": {
                "chatid": chatid,
                "chat_type": chat_type,
                "msgtype": media_type,
                media_type: { "media_id": media_id },
            }
        });
        self.send_json_acked_retry(
            msg,
            &req_id,
            &ws_sink,
            wecom_delivery::PROACTIVE_ACK_TIMEOUT,
        )
        .await
        .map_err(|e| format!("Failed to send {media_type}: {e}"))
    }
}

/// WeCom's word that another connection took this bot over. It precedes the
/// close, and reconnecting at once would only take the bot back.
fn is_disconnected_event(frame: &str) -> bool {
    // Cheap test first: this runs on every frame.
    frame.contains("disconnected_event")
        && serde_json::from_str::<WeComWsMessage>(frame).is_ok_and(|msg| {
            msg.cmd == "aibot_event_callback"
                && msg
                    .body
                    .as_ref()
                    .and_then(|b| b.pointer("/event/eventtype"))
                    .and_then(|t| t.as_str())
                    == Some("disconnected_event")
        })
}

#[cfg(test)]
mod mime_tests {
    use super::*;

    const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

    #[test]
    fn magic_detects_png() {
        let bytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        assert_eq!(detect_mime_from_magic(&bytes).as_deref(), Some("image/png"));
    }

    #[test]
    fn magic_detects_zip_for_ooxml_local_file_header() {
        // Every xlsx/docx/pptx file starts with the ZIP local file header.
        let bytes = [0x50, 0x4B, 0x03, 0x04, 0x14, 0x00];
        assert_eq!(
            detect_mime_from_magic(&bytes).as_deref(),
            Some("application/zip")
        );
    }

    #[test]
    fn magic_detects_legacy_office_compound_doc() {
        let bytes = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0x00, 0x00];
        assert_eq!(
            detect_mime_from_magic(&bytes).as_deref(),
            Some("application/x-cfb")
        );
    }

    #[test]
    fn filename_detects_xlsx() {
        assert_eq!(
            detect_mime_from_filename("report.xlsx").as_deref(),
            Some(XLSX_MIME)
        );
    }

    #[test]
    fn resolve_mime_xlsx_with_filename_returns_ooxml_subtype() {
        // PK header + filename → filename wins so we get the precise OOXML mime.
        let bytes = [0x50, 0x4B, 0x03, 0x04];
        assert_eq!(resolve_mime(&bytes, Some("quarterly.xlsx")), XLSX_MIME);
    }

    #[test]
    fn resolve_mime_plain_zip_without_filename_returns_zip() {
        // A minimal ZIP header with no recognizable OOXML entries → application/zip.
        let bytes = [0x50, 0x4B, 0x03, 0x04];
        let mime = resolve_mime(&bytes, None);
        assert_eq!(mime, "application/zip");
        assert_ne!(mime, "image/png");
    }

    #[test]
    fn detect_ooxml_xlsx_from_zip_entries() {
        // Simulate a minimal xlsx ZIP with an entry named "xl/workbook.xml"
        let entry_name = b"xl/workbook.xml";
        let mut bytes = Vec::new();
        // Local file header
        bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]); // signature
        bytes.extend_from_slice(&[0x14, 0x00]); // version needed
        bytes.extend_from_slice(&[0x00, 0x00]); // flags
        bytes.extend_from_slice(&[0x00, 0x00]); // compression method (stored)
        bytes.extend_from_slice(&[0x00, 0x00]); // last mod time
        bytes.extend_from_slice(&[0x00, 0x00]); // last mod date
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // crc32
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // compressed size
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // uncompressed size
        bytes.extend_from_slice(&(entry_name.len() as u16).to_le_bytes()); // filename length
        bytes.extend_from_slice(&[0x00, 0x00]); // extra field length
        bytes.extend_from_slice(entry_name); // filename
        let mime = resolve_mime(&bytes, None);
        assert_eq!(mime, XLSX_MIME);
    }

    #[test]
    fn detect_ooxml_docx_from_zip_entries() {
        // Simulate a minimal docx ZIP with an entry named "word/document.xml"
        let entry_name = b"word/document.xml";
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
        bytes.extend_from_slice(&[0x14, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        bytes.extend_from_slice(&(entry_name.len() as u16).to_le_bytes());
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(entry_name);
        let mime = resolve_mime(&bytes, None);
        assert_eq!(
            mime,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
    }

    #[test]
    fn detect_ooxml_pptx_from_zip_entries() {
        // Simulate a minimal pptx ZIP with an entry named "ppt/presentation.xml"
        let entry_name = b"ppt/presentation.xml";
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
        bytes.extend_from_slice(&[0x14, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        bytes.extend_from_slice(&(entry_name.len() as u16).to_le_bytes());
        bytes.extend_from_slice(&[0x00, 0x00]);
        bytes.extend_from_slice(entry_name);
        let mime = resolve_mime(&bytes, None);
        assert_eq!(
            mime,
            "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        );
    }

    #[test]
    fn content_disposition_extracts_filename() {
        assert_eq!(
            extract_filename_from_content_disposition(r#"attachment; filename="report.xlsx""#),
            Some("report.xlsx".to_string())
        );
    }

    #[test]
    fn content_disposition_extracts_utf8_filename() {
        assert_eq!(
            extract_filename_from_content_disposition(
                "attachment; filename*=UTF-8''%E6%8A%A5%E8%A1%A8.xlsx"
            ),
            Some("\u{62a5}\u{8868}.xlsx".to_string())
        );
    }

    #[test]
    fn content_disposition_returns_none_for_missing() {
        assert_eq!(
            extract_filename_from_content_disposition("attachment"),
            None
        );
    }

    #[test]
    fn resolve_mime_unknown_bytes_no_filename_returns_octet_stream() {
        // Regression: previously defaulted to image/png.
        let bytes = [0x00, 0x01, 0x02, 0x03];
        assert_eq!(resolve_mime(&bytes, None), "application/octet-stream");
    }

    #[test]
    fn resolve_mime_filename_without_extension_falls_through_to_magic() {
        let bytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        assert_eq!(resolve_mime(&bytes, Some("noext")), "image/png");
    }

    #[test]
    fn ext_from_filename_xlsx_with_chinese_stem() {
        assert_eq!(ext_from_filename("Q3 报表.xlsx"), Some("xlsx".to_string()));
    }

    #[test]
    fn ext_from_filename_uppercase_normalized() {
        assert_eq!(ext_from_filename("DOC.PDF"), Some("pdf".to_string()));
    }

    #[test]
    fn ext_from_filename_no_dot_returns_none() {
        assert_eq!(ext_from_filename("noext"), None);
    }

    #[test]
    fn ext_from_filename_dotfile_returns_none() {
        assert_eq!(ext_from_filename(".hidden"), None);
    }

    #[test]
    fn ext_from_filename_trailing_dot_returns_none() {
        assert_eq!(ext_from_filename("name."), None);
    }

    #[test]
    fn ext_from_filename_non_alphanumeric_extension_returns_none() {
        // Defends against weird extensions that could break filename construction.
        assert_eq!(ext_from_filename("foo.tar/gz"), None);
    }
}

#[cfg(test)]
mod message_parts_tests {
    use super::*;
    use serde_json::json;

    fn callback(body: serde_json::Value) -> WeComMsgCallback {
        serde_json::from_value(body).expect("callback deserializes")
    }

    #[test]
    fn mixed_carries_both_the_image_and_its_caption() {
        // Verbatim shape of a real callback: sending a picture with a caption
        // produces one `mixed` message, not an image message plus a text one.
        let msg = callback(json!({
            "msgid": "886f61f00519e05f33d53a7558b1e1d5",
            "chattype": "single",
            "msgtype": "mixed",
            "mixed": { "msg_item": [
                { "msgtype": "image", "image": {
                    "url": "https://ww-aibot-img.example/7674552250407683094?sign=x",
                    "aeskey": "Bu9DZx23TKmJ5h3ypCH0vYTMHWcIOU40rm0RyZxb4Lc"
                }},
                { "msgtype": "text", "text": { "content": "你能收到图片吗？" }}
            ]}
        }));

        let (text, media) = extract_message_parts(&msg).expect("mixed is handled");
        assert_eq!(text, "你能收到图片吗？");
        assert_eq!(
            media,
            vec![PendingMedia {
                url: "https://ww-aibot-img.example/7674552250407683094?sign=x".into(),
                aeskey: Some("Bu9DZx23TKmJ5h3ypCH0vYTMHWcIOU40rm0RyZxb4Lc".into()),
                filename_hint: None,
            }]
        );
    }

    #[test]
    fn mixed_keeps_every_attachment_and_joins_the_text() {
        let msg = callback(json!({
            "msgtype": "mixed",
            "mixed": { "msg_item": [
                { "msgtype": "text", "text": { "content": "first" }},
                { "msgtype": "image", "image": { "url": "https://x/1", "aeskey": "k1" }},
                { "msgtype": "file", "file": {
                    "url": "https://x/2", "aeskey": "k2", "filename": "report.xlsx"
                }},
                { "msgtype": "text", "text": { "content": "second" }}
            ]}
        }));

        let (text, media) = extract_message_parts(&msg).expect("mixed is handled");
        assert_eq!(text, "first\nsecond");
        assert_eq!(media.len(), 2);
        assert_eq!(media[1].filename_hint.as_deref(), Some("report.xlsx"));
    }

    #[test]
    fn mixed_of_unknown_items_only_yields_nothing_but_is_still_handled() {
        // Handled (not `None`) so the caller's empty-message drop applies rather
        // than the "unsupported type" path.
        let msg = callback(json!({
            "msgtype": "mixed",
            "mixed": { "msg_item": [{ "msgtype": "voice", "voice": { "content": "hi" }}] }
        }));

        let (text, media) = extract_message_parts(&msg).expect("mixed is handled");
        assert!(text.is_empty());
        assert!(media.is_empty());
    }

    #[test]
    fn bare_image_still_yields_one_media_item() {
        let msg = callback(json!({
            "msgtype": "image",
            "image": { "url": "https://x/1", "aeskey": "k1" }
        }));

        let (text, media) = extract_message_parts(&msg).expect("image is handled");
        assert!(text.is_empty());
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].aeskey.as_deref(), Some("k1"));
    }

    #[test]
    fn image_url_falls_back_to_legacy_field_names() {
        let msg = callback(json!({ "msgtype": "image", "image": { "pic_url": "https://x/1" }}));
        let (_, media) = extract_message_parts(&msg).expect("image is handled");
        assert_eq!(media[0].url, "https://x/1");
        assert_eq!(media[0].aeskey, None);
    }

    #[test]
    fn image_without_any_url_yields_no_media() {
        let msg = callback(json!({ "msgtype": "image", "image": { "aeskey": "k1" }}));
        let (_, media) = extract_message_parts(&msg).expect("image is handled");
        assert!(media.is_empty());
    }

    #[test]
    fn text_and_voice_map_to_their_content() {
        let text_msg = callback(json!({ "msgtype": "text", "text": { "content": "hello" }}));
        assert_eq!(extract_message_parts(&text_msg).unwrap().0, "hello");

        let voice_msg = callback(json!({ "msgtype": "voice", "voice": { "content": "spoken" }}));
        assert_eq!(extract_message_parts(&voice_msg).unwrap().0, "spoken");
    }

    #[test]
    fn genuinely_unknown_msgtype_is_rejected() {
        let msg = callback(json!({ "msgtype": "location", "location": { "latitude": 1 }}));
        assert!(extract_message_parts(&msg).is_none());
    }

    #[test]
    fn a_quoted_image_becomes_media_and_a_marker() {
        let (text, media) = extract_quote_parts(&json!({
            "msgtype": "image",
            "image": { "url": "https://x/q", "aeskey": "kq" }
        }));
        assert_eq!(text.as_deref(), Some("[attachment]"));
        assert_eq!(
            media,
            vec![PendingMedia {
                url: "https://x/q".into(),
                aeskey: Some("kq".into()),
                filename_hint: None,
            }]
        );
    }

    #[test]
    fn a_quoted_file_names_itself_in_the_marker() {
        let (text, media) = extract_quote_parts(&json!({
            "msgtype": "file",
            "file": { "url": "https://x/f", "aeskey": "kf", "filename": "report.xlsx" }
        }));
        assert_eq!(text.as_deref(), Some("[attachment: report.xlsx]"));
        assert_eq!(media[0].filename_hint.as_deref(), Some("report.xlsx"));
    }

    #[test]
    fn a_quoted_voice_message_carries_its_transcript() {
        let (text, media) = extract_quote_parts(&json!({
            "msgtype": "voice",
            "voice": { "content": "明天下午三点开会" }
        }));
        assert_eq!(text.as_deref(), Some("明天下午三点开会"));
        assert!(media.is_empty());
    }

    #[test]
    fn a_quoted_mixed_message_keeps_its_caption_and_its_picture() {
        let (text, media) = extract_quote_parts(&json!({
            "msgtype": "mixed",
            "mixed": { "msg_item": [
                { "msgtype": "text", "text": { "content": "看这张" }},
                { "msgtype": "image", "image": { "url": "https://x/m", "aeskey": "km" }}
            ]}
        }));
        assert_eq!(text.as_deref(), Some("看这张\n[attachment]"));
        assert_eq!(media.len(), 1);
    }

    #[test]
    fn a_bare_name_takes_the_extension_its_type_implies() {
        assert_eq!(name_with_extension("file", "image/png"), "file.png");
        assert_eq!(name_with_extension("file", "image/jpeg"), "file.jpg");
        // A name that already says what it is keeps it, even if the sniffed
        // type disagrees.
        assert_eq!(
            name_with_extension("report.xlsx", "application/zip"),
            "report.xlsx"
        );
        // An unknown type adds nothing rather than a made-up extension.
        assert_eq!(
            name_with_extension("file", "application/octet-stream"),
            "file"
        );
    }

    #[test]
    fn a_quote_we_cannot_read_contributes_nothing() {
        // A location is not handled for sent messages either.
        let location = json!({ "msgtype": "location", "location": { "latitude": 1 }});
        assert_eq!(extract_quote_parts(&location), (None, Vec::new()));
        // A malformed quote costs the quote, not the message.
        assert_eq!(
            extract_quote_parts(&json!("not an object")),
            (None, Vec::new())
        );
    }
}

#[cfg(test)]
mod stream_frame_tests {
    use super::*;

    #[test]
    fn progress_frames_are_spaced_ten_seconds_apart() {
        assert_eq!(STREAM_FRAME_MIN_GAP, Duration::from_secs(10));
    }
}

#[cfg(test)]
mod progress_line_tests {
    use super::*;

    /// The finished bubble of an answer that fits in it.
    fn finish(end: driver::TurnEnd, text: &str, steps: &[String], took: Duration) -> String {
        let (closing, rest) = stream_finish_parts(end, text, steps, &[], took);
        assert!(rest.is_empty());
        closing
    }

    #[test]
    fn a_stopped_turn_and_a_finished_one_close_differently() {
        // WeCom cannot delete this bubble, so whatever it says is what the
        // chat keeps. "Done" above a turn the user cancelled is a lie it keeps
        // telling.
        assert_ne!(PROGRESS_DONE, PROGRESS_CANCELLED);
        assert!(PROGRESS_CANCELLED.contains("已取消"));
    }

    #[test]
    fn an_answered_turn_closes_the_stream_on_the_reply_not_a_done_marker() {
        // WeCom's finish=true content *is* the bubble the user keeps. Closing
        // on "✅ 已完成" and sending the answer via aibot_send_msg left only
        // the marker — the follow-up markdown often never arrives (same class
        // of miss as template_card after a stream). Official docs put the
        // answer in the finish frame.
        let reply = "广州今日多云，建议带伞。";
        let closing = finish(driver::TurnEnd::Answered, reply, &[], Duration::ZERO);
        assert!(
            closing.contains(reply),
            "finish frame must carry the answer: {closing}"
        );
        assert!(
            !closing.eq(PROGRESS_DONE),
            "a done marker with no body is what the user saw"
        );
    }

    #[test]
    fn an_empty_answered_turn_still_closes_on_done() {
        let closing = finish(driver::TurnEnd::Answered, "  \n", &[], Duration::ZERO);
        assert!(
            closing.ends_with(&format!("</think>\n\n{PROGRESS_DONE}")),
            "{closing}"
        );
    }

    #[test]
    fn a_cancelled_turn_closes_on_cancelled_even_if_text_lingers() {
        let closing = finish(
            driver::TurnEnd::NoAnswer,
            "half an answer",
            &[],
            Duration::ZERO,
        );
        assert!(closing.ends_with(PROGRESS_CANCELLED), "{closing}");
        assert!(!closing.contains("half an answer"));
    }

    #[test]
    fn an_empty_finished_turn_does_not_look_like_a_stop() {
        let closing = finish(driver::TurnEnd::Empty, "", &[], Duration::ZERO);
        assert!(
            !closing.contains("已停止") && !closing.contains(PROGRESS_CANCELLED),
            "{closing}"
        );
        assert!(
            closing.contains("未生成文本回复") || closing.contains("without a text reply"),
            "{closing}"
        );
    }

    #[test]
    fn the_kept_bubble_closes_the_progress_block_above_the_answer() {
        let steps = vec!["bash: date".to_string()];
        let closing = finish(
            driver::TurnEnd::Answered,
            "答案里提到 <think> 标签",
            &steps,
            Duration::from_secs(21),
        );
        assert!(closing.starts_with("<think>bash: date\n✅ 用时 21秒</think>\n\n"));
        // Only the block we wrote may open; the answer's tag is defused.
        assert_eq!(closing.matches("<think>").count(), 1, "{closing}");
    }

    #[test]
    fn an_oversized_reply_continues_in_messages_with_nothing_lost() {
        // WeCom rejects stream.content over 20480 bytes.
        let steps = vec!["s".repeat(100); 30];
        let reply = "中".repeat(wecom_delivery::WECOM_CONTENT_MAX_BYTES);
        let (closing, rest) = stream_finish_parts(
            driver::TurnEnd::Answered,
            &reply,
            &steps,
            &[],
            Duration::ZERO,
        );
        assert!(!rest.is_empty());
        let mut kept = closing.matches('中').count();
        assert!(closing.len() <= wecom_delivery::WECOM_CONTENT_MAX_BYTES);
        for part in &rest {
            assert!(part.len() <= wecom_delivery::WECOM_CONTENT_MAX_BYTES);
            kept += part.matches('中').count();
        }
        assert_eq!(kept, wecom_delivery::WECOM_CONTENT_MAX_BYTES);
    }

    #[test]
    fn what_the_agent_said_meanwhile_stays_above_the_answer() {
        let (closing, _) = stream_finish_parts(
            driver::TurnEnd::Answered,
            "答案",
            &[],
            &["先查一下".to_string()],
            Duration::ZERO,
        );
        assert!(
            closing.ends_with("</think>\n\n先查一下\n\n答案"),
            "{closing}"
        );
    }
}

#[cfg(test)]
mod choice_card_tests {
    use super::*;

    fn question(n: usize) -> driver::InteractiveQuestion {
        driver::InteractiveQuestion {
            question_id: "req-1f/xyz".into(),
            title: "需要审批".into(),
            prompt: "bash: date; cd ~/.agents/skills/route-plan-poster".into(),
            choices: (0..n)
                .map(|i| driver::InteractiveChoice {
                    label: format!("选项{i}"),
                    reply: format!("/answer #req-1f/xyz {}", i + 1),
                })
                .collect(),
        }
    }

    #[test]
    fn a_choice_key_carries_its_reply_both_ways() {
        let reply = "/allow #3b1c-uuid";
        let key = encode_choice_key(reply);
        assert!(key.starts_with(CHOICE_KEY_PREFIX));
        assert!(key[CHOICE_KEY_PREFIX.len()..]
            .chars()
            .all(|c| c.is_ascii_hexdigit()));
        assert_eq!(decode_choice_key(&key).as_deref(), Some(reply));
        assert_eq!(decode_choice_key("allow_probe_1"), None, "not one of ours");
        assert_eq!(decode_choice_key("tc:zz"), None);
    }

    #[test]
    fn a_press_context_round_trips() {
        let ctx = card_reply_context("ev-req", "tc_abc_1234");
        assert_eq!(
            parse_card_reply_context(&ctx),
            Some(("ev-req", "tc_abc_1234"))
        );
        assert_eq!(parse_card_reply_context("plain-req-id"), None);
    }

    #[test]
    fn the_card_has_one_button_per_choice_and_a_valid_task_id() {
        let card = choice_card(&question(3));
        let buttons = card["button_list"].as_array().unwrap();
        assert_eq!(buttons.len(), 3);
        assert_eq!(buttons[0]["style"], 1);
        assert_eq!(
            decode_choice_key(buttons[2]["key"].as_str().unwrap()).as_deref(),
            Some("/answer #req-1f/xyz 3")
        );
        let task_id = card["task_id"].as_str().unwrap();
        assert!(task_id.len() <= 128);
        assert!(task_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '@')));
        assert_ne!(
            task_id,
            choice_card(&question(3))["task_id"].as_str().unwrap()
        );
    }

    #[test]
    fn a_settled_card_has_no_buttons_and_leads_with_the_outcome() {
        let card = settled_card("tc_1", "✅ 张三 允许了本次：bash: date");
        assert_eq!(card["card_type"], "text_notice");
        assert!(card.get("button_list").is_none());
        assert_eq!(card["main_title"]["title"], "✅ 张三 允许了本次");
        assert_eq!(card["task_id"], "tc_1");
    }

    #[test]
    fn the_waiting_line_names_the_card() {
        let line = waiting_line(&question(2));
        assert!(line.starts_with("⏸ 需要审批：bash: date"));
        assert!(line.ends_with("（见下方卡片）"));
    }
}

#[cfg(test)]
mod normalize_tests {
    use super::*;
    use serde_json::json;

    fn callback(v: serde_json::Value) -> WeComMsgCallback {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn a_dm_keys_on_the_user_because_there_is_no_chat_id() {
        let msg = callback(json!({
            "msgid": "m-1",
            "chattype": "single",
            "msgtype": "text",
            "from": { "userid": "u-42" },
            "text": { "content": "hello" },
        }));
        let inbound = normalize_callback(&msg, "bot-a", "req-1", None).unwrap();
        assert_eq!(inbound.conversation.kind, driver::ConversationKind::Direct);
        assert_eq!(inbound.conversation.id, "u-42");
        assert_eq!(inbound.conversation.bot_id.as_deref(), Some("bot-a"));
        assert_eq!(inbound.sender.external_id, "u-42");
        assert_eq!(inbound.text, "hello");
        assert_eq!(inbound.external_message_id, "m-1");
    }

    #[test]
    fn a_group_keys_on_the_chat_and_loses_the_mention_prefix() {
        // WeCom puts the mention in the text. Leaving it in means every group
        // turn starts with a bot name the agent has to learn to ignore, and a
        // slash command in a group would not parse as one.
        let msg = callback(json!({
            "msgid": "m-2",
            "chatid": "chat-9",
            "chattype": "group",
            "msgtype": "text",
            "from": { "userid": "u-7" },
            "text": { "content": "@蕉你一手 /help" },
        }));
        let inbound = normalize_callback(&msg, "bot-a", "req-1", None).unwrap();
        assert_eq!(inbound.conversation.kind, driver::ConversationKind::Group);
        assert_eq!(inbound.conversation.id, "chat-9");
        assert_eq!(inbound.text, "/help");
        assert!(inbound.addressed_to_bot);
    }

    #[test]
    fn a_multi_word_bot_name_does_not_eat_the_command() {
        // Real payload from a live group: the bot is called "Matt chow的机器人 1".
        // Cutting at the first space left "chow的机器人 1 /help", which does not
        // start with a slash — so every command in every group was answered by
        // the model as if it were chat.
        let text = "@Matt chow的机器人 1 /help";
        let group = driver::ConversationKind::Group;
        assert_eq!(
            strip_group_mention_prefix(text, group, Some("Matt chow的机器人 1")),
            "/help"
        );
        // Same result with no name configured: the slash token pins it.
        assert_eq!(strip_group_mention_prefix(text, group, None), "/help");
    }

    #[test]
    fn a_path_in_the_body_is_not_mistaken_for_a_command() {
        // The slash fallback must not fire on "看看 /tmp/x" — a name-shaped
        // prefix followed by a path is still a chat message.
        let group = driver::ConversationKind::Group;
        assert_eq!(
            strip_group_mention_prefix("@Bot 看看 /tmp/x", group, Some("Bot")),
            "看看 /tmp/x"
        );
        // Without the name we fall back to the first space, as before.
        assert_eq!(
            strip_group_mention_prefix("@Bot 看看 /tmp/x", group, None),
            "看看 /tmp/x"
        );
    }

    #[test]
    fn a_renamed_bot_still_gets_its_commands() {
        // The configured name no longer matches what WeCom sends; the slash
        // token is what keeps `/stop` working until someone fixes the config.
        let group = driver::ConversationKind::Group;
        assert_eq!(
            strip_group_mention_prefix("@New Name Here /stop", group, Some("Old Name")),
            "/stop"
        );
    }

    #[test]
    fn a_bare_mention_normalizes_to_empty_rather_than_to_the_bot_name() {
        let msg = group_message("@bot");
        let inbound = normalize_callback(&msg, "bot-a", "req-1", Some("bot")).unwrap();
        assert_eq!(inbound.text, "");
    }

    fn group_message(content: &str) -> WeComMsgCallback {
        callback(json!({
            "msgid": "m-3",
            "chatid": "chat-9",
            "chattype": "group",
            "msgtype": "text",
            "from": { "userid": "u-7" },
            "text": { "content": content },
        }))
    }

    #[test]
    fn a_question_typed_right_after_the_mention_is_not_lost() {
        let text = |content: &str, name: Option<&str>| {
            normalize_callback(&group_message(content), "bot-a", "req-1", name)
                .unwrap()
                .text
        };
        assert_eq!(text("@小助手查一下库存", Some("小助手")), "查一下库存");
        // Without a name there is no telling where it ends, so nothing is cut.
        assert_eq!(text("@小助手查一下库存", None), "@小助手查一下库存");
        assert_eq!(text("@小助手\n查一下库存", None), "查一下库存");
        assert_eq!(text("@小助手\u{2005}查一下库存", None), "查一下库存");
    }

    #[test]
    fn a_video_arrives_as_an_attachment() {
        let msg = callback(json!({
            "msgid": "m-v",
            "chattype": "single",
            "msgtype": "video",
            "from": { "userid": "u-7" },
            "video": { "url": "https://x/v", "aeskey": "k" },
        }));
        let inbound = normalize_callback(&msg, "bot-a", "req-1", None).unwrap();
        assert_eq!(inbound.attachments.len(), 1);
        assert_eq!(inbound.attachments[0].filename, "video.mp4");
    }

    #[test]
    fn only_formats_wecom_takes_go_out_as_media() {
        for (name, size, want) in [
            ("a.PNG", 10, "image"),
            ("a.webp", 10, "file"),
            ("a.png", 11 * MB, "file"),
            ("a.amr", 10, "voice"),
            ("a.mp3", 10, "file"),
            ("a.mp4", 10, "video"),
            ("a.mov", 10, "file"),
            ("a.pdf", 10, "file"),
            ("noext", 10, "file"),
        ] {
            assert_eq!(outbound_media_type(name, size), want, "{name} {size}");
        }
    }

    #[test]
    fn a_long_filename_keeps_its_extension() {
        let clipped = clip_filename(&format!("{}.xlsx", "报".repeat(200)));
        assert!(clipped.len() <= 256);
        assert!(clipped.ends_with("报.xlsx"));
        assert_eq!(clip_filename("报表.xlsx"), "报表.xlsx");
    }

    #[test]
    fn quoted_text_is_carried_but_not_interpreted() {
        // The core decides what a quote means (context, or an answer to a
        // pending question). The driver only reports that there was one.
        let msg = callback(json!({
            "msgid": "m-4",
            "chattype": "single",
            "msgtype": "text",
            "from": { "userid": "u-7" },
            "text": { "content": "yes" },
            "quote": { "msgtype": "text", "text": { "content": "pick one: a or b" } },
        }));
        let inbound = normalize_callback(&msg, "bot-a", "req-1", None).unwrap();
        assert!(matches!(
            inbound.quoted_text,
            Some(driver::QuotedText::Ready(ref text)) if text == "pick one: a or b"
        ));
        assert_eq!(inbound.text, "yes");
    }

    #[test]
    fn an_empty_quote_is_absent_not_empty_string() {
        let msg = callback(json!({
            "msgid": "m-5",
            "chattype": "single",
            "msgtype": "text",
            "from": { "userid": "u-7" },
            "text": { "content": "hi" },
            "quote": { "msgtype": "text", "text": { "content": "" } },
        }));
        assert!(normalize_callback(&msg, "bot-a", "req-1", None)
            .unwrap()
            .quoted_text
            .is_none());
    }

    #[test]
    fn a_quoted_file_is_attached_after_the_message_own_media() {
        // Quoting a file and asking about it used to hand the agent the
        // question without the file.
        let msg = callback(json!({
            "msgid": "m-9",
            "chattype": "single",
            "msgtype": "mixed",
            "from": { "userid": "u-7" },
            "mixed": { "msg_item": [
                { "msgtype": "image", "image": { "url": "https://x/own", "aeskey": "k1" }},
                { "msgtype": "text", "text": { "content": "对比一下这两个" }}
            ]},
            "quote": { "msgtype": "file", "file": {
                "url": "https://x/quoted", "aeskey": "k2", "filename": "report.xlsx"
            }},
        }));
        let inbound = normalize_callback(&msg, "bot-a", "req-1", None).unwrap();
        assert_eq!(inbound.text, "对比一下这两个");
        assert!(matches!(
            inbound.quoted_text,
            Some(driver::QuotedText::Ready(ref text)) if text == "[attachment: report.xlsx]"
        ));
        let names: Vec<_> = inbound
            .attachments
            .iter()
            .map(|a| a.filename.as_str())
            .collect();
        assert_eq!(names, ["file", "report.xlsx"]);
    }

    #[test]
    fn attachments_are_referenced_not_downloaded() {
        // The whole point of deferring: a text-only message must not wait on a
        // download, and normalization must stay pure enough to unit-test.
        let msg = callback(json!({
            "msgid": "m-6",
            "chattype": "single",
            "msgtype": "image",
            "from": { "userid": "u-7" },
            "image": { "url": "https://wecom.example/media/1", "aeskey": "k" },
        }));
        let inbound = normalize_callback(&msg, "bot-a", "req-1", None).unwrap();
        assert_eq!(inbound.attachments.len(), 1);
        assert!(matches!(
            inbound.attachments[0].source,
            driver::AttachmentSource::Deferred(_)
        ));
    }

    #[test]
    fn an_unusable_msgtype_is_dropped() {
        let msg = callback(json!({
            "msgid": "m-7",
            "chattype": "single",
            "msgtype": "event",
            "from": { "userid": "u-7" },
        }));
        assert!(normalize_callback(&msg, "bot-a", "req-1", None).is_none());
    }

    #[test]
    fn a_missing_bot_id_is_absent_rather_than_an_empty_string() {
        // An empty bot_id would key a distinct conversation from "no bot id",
        // and the two would drift apart in the router.
        let msg = callback(json!({
            "msgid": "m-8",
            "chattype": "single",
            "msgtype": "text",
            "from": { "userid": "u-7" },
            "text": { "content": "hi" },
        }));
        assert!(normalize_callback(&msg, "", "req-1", None)
            .unwrap()
            .conversation
            .bot_id
            .is_none());
    }
}

#[cfg(test)]
mod proactive_delivery_tests {
    use super::{proactive_delivery_after, redact_userid, ProactiveDelivery, WeComGateway};
    use crate::agent::{AgentError, AgentHandle, AmuxSessionId, TurnOutcome};
    use crate::channel_store::{AttachmentRecord, ChannelStore, EnsureSessionOutcome, StoreError};
    use crate::driver;
    use crate::wecom_delivery::SendError;
    use async_trait::async_trait;
    use std::sync::Arc;

    struct Nop;

    #[async_trait]
    impl AgentHandle for Nop {
        async fn create_session(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<AmuxSessionId, AgentError> {
            unreachable!()
        }
        async fn send_prompt(
            &self,
            _: &AmuxSessionId,
            _: &str,
            _: &str,
            _: &[String],
            _: std::time::Duration,
        ) -> Result<TurnOutcome, AgentError> {
            unreachable!()
        }
        async fn inject_context(
            &self,
            _: &AmuxSessionId,
            _: &str,
            _: &str,
        ) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn cancel(&self, _: &AmuxSessionId) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn reset_session(&self, _: &AmuxSessionId) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn list_models(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::ModelInfo>, AgentError> {
            unreachable!()
        }
        async fn set_model(&self, _: &AmuxSessionId, _: &str, _: &str) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn available_commands(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::AgentCommand>, AgentError> {
            unreachable!()
        }
        async fn send_slash_command(
            &self,
            _: &AmuxSessionId,
            _: &str,
            _: Option<&str>,
        ) -> Result<TurnOutcome, AgentError> {
            unreachable!()
        }
        async fn list_sessions(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::SessionInfo>, AgentError> {
            unreachable!()
        }
        async fn list_workspaces(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::WorkspaceInfo>, AgentError> {
            unreachable!()
        }
        async fn set_workspace(&self, _: &AmuxSessionId, _: &str) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn list_skills(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<(String, String)>, AgentError> {
            unreachable!()
        }
    }

    #[async_trait]
    impl ChannelStore for Nop {
        async fn ensure_external_actor(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn ensure_session(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &[String],
            _: &[String],
        ) -> Result<EnsureSessionOutcome, StoreError> {
            unreachable!()
        }
        async fn record_message(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn record_agent_reply(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn record_message_with_attachments(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Vec<AttachmentRecord>,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn upload_attachment(
            &self,
            _: &str,
            _: Vec<u8>,
            _: &str,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn add_participant(&self, _: &str, _: &str) -> Result<(), StoreError> {
            unreachable!()
        }
    }

    fn gateway() -> WeComGateway {
        WeComGateway::new(
            Arc::new(Nop),
            Arc::new(Nop),
            "team".into(),
            "agent".into(),
            Vec::new(),
            "/tmp".into(),
        )
    }

    #[test]
    fn a_rejection_is_not_queued() {
        assert_eq!(
            proactive_delivery_after(Ok(())).unwrap(),
            ProactiveDelivery::Sent
        );
        assert_eq!(
            proactive_delivery_after(Err(SendError::Transport("down".into()))).unwrap(),
            ProactiveDelivery::Queued
        );
        assert_eq!(
            proactive_delivery_after(Err(SendError::Timeout)).unwrap(),
            ProactiveDelivery::Queued
        );
        assert_eq!(
            proactive_delivery_after(Err(SendError::Conflict)).unwrap(),
            ProactiveDelivery::Queued
        );
        assert!(proactive_delivery_after(Err(SendError::Rejected("no".into()))).is_err());
        assert!(proactive_delivery_after(Err(SendError::RateLimited {
            retry_after_ms: None
        }))
        .is_err());
    }

    #[tokio::test]
    async fn a_disabled_bot_declines_inbound_and_an_enabled_bot_does_not() {
        use crate::driver::{ChannelDriver, Conversation, ConversationKind};
        use crate::i18n::{self, MsgKey};

        let gw = gateway();
        let driver = gw.as_driver();
        let conversation = Conversation {
            channel: "wecom",
            bot_id: Some("bot-a".into()),
            kind: ConversationKind::Direct,
            id: "u-1".into(),
        };
        assert_eq!(
            driver.decline_inbound(&conversation).await.as_deref(),
            Some(i18n::t(MsgKey::BotDisabled, i18n::locale()).as_str())
        );

        gw.set_config(super::WeComConfig {
            enabled: true,
            bot_id: "bot-a".into(),
            ..super::WeComConfig::default()
        })
        .await;
        assert!(driver.decline_inbound(&conversation).await.is_none());
    }

    #[tokio::test]
    async fn text_without_a_socket_is_queued_and_not_reported_as_sent() {
        let gw = gateway();
        let outcome = gw.send_chat_message("alice", 1, "hello").await.unwrap();
        assert_eq!(outcome, ProactiveDelivery::Queued);
        assert_eq!(outcome.as_str(), "queued");
        let pending = gw.outbox.drain();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].chatid, "alice");
        assert_eq!(pending[0].chat_type, 1);
        assert_eq!(pending[0].text, "hello");

        let via_dispatch = gw
            .send_to_user_with_optional_media("bob", "ping", None)
            .await
            .unwrap();
        assert_eq!(via_dispatch, ProactiveDelivery::Queued);
    }

    #[tokio::test]
    async fn a_file_is_queued_when_the_socket_is_down() {
        let gw = gateway();
        let outcome = gw
            .send_to_user_with_optional_media("alice", "hi", Some((b"hi".to_vec(), "a.txt".into())))
            .await
            .unwrap();
        assert_eq!(outcome, ProactiveDelivery::Queued);
        let pending = gw.outbox.drain();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].media_filename.as_deref(), Some("a.txt"));
        assert!(pending[0].media_base64.is_some());
        assert_eq!(pending[0].text, "hi");
    }

    #[tokio::test]
    async fn a_wo_prefixed_userid_is_rejected_before_send() {
        let gw = gateway();
        let err = gw
            .send_chat_message("woABCDEF", 1, "hello")
            .await
            .unwrap_err();
        assert!(err.contains("open_userid"), "{err}");
        assert!(err.contains("93006"), "{err}");
        assert!(gw.outbox.drain().is_empty());
    }

    #[tokio::test]
    async fn a_long_proactive_text_is_chunked_into_the_outbox() {
        let gw = gateway();
        let text = "字".repeat(2000); // 6000 bytes
        let outcome = gw.send_chat_message("alice", 1, &text).await.unwrap();
        assert_eq!(outcome, ProactiveDelivery::Queued);
        let pending = gw.outbox.drain();
        assert!(pending.len() > 1, "{}", pending.len());
        assert!(pending.iter().all(|p| p.text.len() <= 4000));
    }

    #[test]
    fn userid_is_redacted_in_logs() {
        assert_eq!(redact_userid("zhangsan"), "zh…");
        assert_eq!(redact_userid(""), "-");
    }

    #[tokio::test]
    async fn allow_from_blocks_unlisted_senders_and_groups() {
        let gw = gateway();
        gw.set_config(super::WeComConfig {
            enabled: true,
            bot_id: "bot-a".into(),
            allow_from: vec!["alice".into()],
            group_allow_from: vec!["g-ok".into()],
            ..super::WeComConfig::default()
        })
        .await;
        let dm = driver::InboundMessage {
            conversation: driver::Conversation {
                channel: "wecom",
                bot_id: Some("bot-a".into()),
                kind: driver::ConversationKind::Direct,
                id: "bob".into(),
            },
            sender: driver::ExternalSender {
                external_id: "bob".into(),
                display_name: String::new(),
                email: None,
            },
            external_message_id: "m".into(),
            text: "hi".into(),
            attachments: Vec::new(),
            addressed_to_bot: true,
            quoted_text: None,
            context_prefix: None,
            after_persisted: None,
            reply_context: None,
        };
        assert!(!gw.sender_allowed(&dm).await);
        let mut allowed = dm;
        allowed.sender.external_id = "alice".into();
        allowed.conversation.id = "alice".into();
        assert!(gw.sender_allowed(&allowed).await);
        allowed.conversation.kind = driver::ConversationKind::Group;
        allowed.conversation.id = "g-no".into();
        assert!(!gw.sender_allowed(&allowed).await);
        allowed.conversation.id = "g-ok".into();
        assert!(gw.sender_allowed(&allowed).await);
    }
}

#[cfg(test)]
mod wecom_link_tests {
    use super::{WeComGateway, WeComLinkTimings};
    use crate::agent::{AgentError, AgentHandle, AmuxSessionId, TurnOutcome};
    use crate::channel_store::{AttachmentRecord, ChannelStore, EnsureSessionOutcome, StoreError};
    use async_trait::async_trait;
    use futures_util::{SinkExt, StreamExt};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;
    use tokio_tungstenite::tungstenite::Message;

    struct Nop;

    #[async_trait]
    impl AgentHandle for Nop {
        async fn create_session(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<AmuxSessionId, AgentError> {
            unreachable!()
        }
        async fn send_prompt(
            &self,
            _: &AmuxSessionId,
            _: &str,
            _: &str,
            _: &[String],
            _: Duration,
        ) -> Result<TurnOutcome, AgentError> {
            unreachable!()
        }
        async fn inject_context(
            &self,
            _: &AmuxSessionId,
            _: &str,
            _: &str,
        ) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn cancel(&self, _: &AmuxSessionId) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn reset_session(&self, _: &AmuxSessionId) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn list_models(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::ModelInfo>, AgentError> {
            unreachable!()
        }
        async fn set_model(&self, _: &AmuxSessionId, _: &str, _: &str) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn available_commands(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::AgentCommand>, AgentError> {
            unreachable!()
        }
        async fn send_slash_command(
            &self,
            _: &AmuxSessionId,
            _: &str,
            _: Option<&str>,
        ) -> Result<TurnOutcome, AgentError> {
            unreachable!()
        }
        async fn list_sessions(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::SessionInfo>, AgentError> {
            unreachable!()
        }
        async fn list_workspaces(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<crate::agent::WorkspaceInfo>, AgentError> {
            unreachable!()
        }
        async fn set_workspace(&self, _: &AmuxSessionId, _: &str) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn list_skills(
            &self,
            _: &AmuxSessionId,
        ) -> Result<Vec<(String, String)>, AgentError> {
            unreachable!()
        }
    }

    #[async_trait]
    impl ChannelStore for Nop {
        async fn ensure_external_actor(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn ensure_session(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &[String],
            _: &[String],
        ) -> Result<EnsureSessionOutcome, StoreError> {
            unreachable!()
        }
        async fn record_message(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn record_agent_reply(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn record_message_with_attachments(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Vec<AttachmentRecord>,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn upload_attachment(
            &self,
            _: &str,
            _: Vec<u8>,
            _: &str,
        ) -> Result<String, StoreError> {
            unreachable!()
        }
        async fn add_participant(&self, _: &str, _: &str) -> Result<(), StoreError> {
            unreachable!()
        }
    }

    fn gateway() -> WeComGateway {
        WeComGateway::new(
            Arc::new(Nop),
            Arc::new(Nop),
            "team".into(),
            "agent".into(),
            Vec::new(),
            "/tmp".into(),
        )
    }

    fn fast_timings() -> WeComLinkTimings {
        WeComLinkTimings {
            heartbeat_interval: Duration::from_millis(40),
            heartbeat_timeout: Duration::from_millis(30),
            inbound_idle_timeout: Duration::from_millis(250),
            max_missed_acks: 2,
            reconnect_wait: Duration::from_millis(100),
            send_ack_timeout: Duration::from_millis(200),
            outbox_retry: Duration::from_millis(100),
        }
    }

    #[derive(Clone, Copy)]
    enum MockPeer {
        /// Subscribe succeeds, then the peer never answers pings or sends frames.
        Silent,
        /// Subscribe succeeds, ping acks keep the link alive.
        AckPings,
        /// Subscribe succeeds, then the TCP socket is dropped.
        DropAfterSubscribe,
        /// Subscribe succeeds, then another connection takes the bot over.
        Kick,
    }

    async fn spawn_mock_wecom(peer: MockPeer) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let connections = Arc::new(AtomicUsize::new(0));
        let connections_clone = Arc::clone(&connections);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                connections_clone.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                        return;
                    };
                    let Some(Ok(Message::Text(text))) = ws.next().await else {
                        return;
                    };
                    let subscribe: serde_json::Value =
                        serde_json::from_str(&text).unwrap_or_default();
                    let req_id = subscribe["headers"]["req_id"]
                        .as_str()
                        .unwrap_or("")
                        .to_string();
                    let ack = serde_json::json!({
                        "headers": { "req_id": req_id },
                        "errcode": 0,
                        "errmsg": "ok"
                    });
                    if ws
                        .send(Message::Text(ack.to_string().into()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                    match peer {
                        MockPeer::DropAfterSubscribe => {
                            drop(ws);
                        }
                        MockPeer::Kick => {
                            let event = serde_json::json!({
                                "cmd": "aibot_event_callback",
                                "headers": { "req_id": "e" },
                                "body": { "event": { "eventtype": "disconnected_event" } },
                            });
                            let _ = ws.send(Message::Text(event.to_string().into())).await;
                        }
                        MockPeer::Silent => while ws.next().await.is_some() {},
                        MockPeer::AckPings => {
                            while let Some(Ok(msg)) = ws.next().await {
                                let Message::Text(text) = msg else {
                                    continue;
                                };
                                let frame: serde_json::Value =
                                    serde_json::from_str(&text).unwrap_or_default();
                                if frame["cmd"] == "ping" {
                                    let req_id = frame["headers"]["req_id"]
                                        .as_str()
                                        .unwrap_or("")
                                        .to_string();
                                    let pong = serde_json::json!({
                                        "headers": { "req_id": req_id },
                                        "errcode": 0,
                                        "errmsg": "ok"
                                    });
                                    if ws
                                        .send(Message::Text(pong.to_string().into()))
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                });
            }
        });
        (format!("ws://{addr}"), connections)
    }

    async fn wait_for_connections(counter: &AtomicUsize, want: usize, timeout: Duration) {
        let started = std::time::Instant::now();
        while counter.load(Ordering::SeqCst) < want {
            if started.elapsed() > timeout {
                panic!(
                    "timed out waiting for {want} WeCom connections, saw {}",
                    counter.load(Ordering::SeqCst)
                );
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn run_against(
        peer: MockPeer,
    ) -> (
        WeComGateway,
        Arc<AtomicUsize>,
        oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let (endpoint, connections) = spawn_mock_wecom(peer).await;
        let gw = gateway();
        gw.set_config(super::WeComConfig {
            enabled: true,
            bot_id: "bot-test".into(),
            secret: "secret-test".into(),
            ..super::WeComConfig::default()
        })
        .await;
        gw.configure_test_link(endpoint, fast_timings()).await;
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let runner = gw.clone();
        let handle = tokio::spawn(async move {
            runner
                .run_loop_for_test("bot-test".into(), "secret-test".into(), shutdown_rx)
                .await;
        });
        (gw, connections, shutdown_tx, handle)
    }

    async fn stop_runner(shutdown_tx: oneshot::Sender<()>, handle: tokio::task::JoinHandle<()>) {
        let _ = shutdown_tx.send(());
        let _ = tokio::time::timeout(Duration::from_secs(3), handle).await;
    }

    #[tokio::test]
    async fn silent_peer_reconnects_within_the_idle_budget() {
        let (_gw, connections, shutdown_tx, handle) = run_against(MockPeer::Silent).await;
        wait_for_connections(&connections, 1, Duration::from_secs(2)).await;
        // Two missed 40ms/30ms heartbeats plus a short reconnect wait. Bound
        // well under the production 1–2 min target.
        wait_for_connections(&connections, 2, Duration::from_secs(6)).await;
        stop_runner(shutdown_tx, handle).await;
    }

    #[tokio::test]
    async fn dropped_socket_after_subscribe_reconnects() {
        let (_gw, connections, shutdown_tx, handle) =
            run_against(MockPeer::DropAfterSubscribe).await;
        wait_for_connections(&connections, 1, Duration::from_secs(2)).await;
        wait_for_connections(&connections, 2, Duration::from_secs(6)).await;
        stop_runner(shutdown_tx, handle).await;
    }

    #[tokio::test]
    async fn ping_acks_keep_the_connection_and_stamp_last_frame_at() {
        let (gw, connections, shutdown_tx, handle) = run_against(MockPeer::AckPings).await;
        wait_for_connections(&connections, 1, Duration::from_secs(2)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            connections.load(Ordering::SeqCst),
            1,
            "acked heartbeats must not force a reconnect"
        );
        let status = gw.get_status().await;
        assert!(
            status.last_frame_at.is_some(),
            "connected gateway should expose lastFrameAt, got {status:?}"
        );
        stop_runner(shutdown_tx, handle).await;
    }

    // ---- delivery against a mock WeCom ----

    use super::WeComGatewayStatus;
    use crate::driver::{self, ChannelDriver};

    type FrameLog = Arc<std::sync::Mutex<Vec<serde_json::Value>>>;

    #[derive(Clone, Copy, Default)]
    struct Answers {
        /// Leave this many `aibot_send_msg` frames without an answer.
        mute_sends: usize,
        /// Refuse image messages, and every stream frame.
        refuse_images: bool,
        refuse_streams: bool,
    }

    /// Records every frame but pings, and acks them as `answers` says.
    async fn spawn_recorder(answers: Answers) -> (String, FrameLog) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let log: FrameLog = Default::default();
        let out = log.clone();
        let muted = Arc::new(AtomicUsize::new(0));
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let log = log.clone();
                let muted = muted.clone();
                tokio::spawn(async move {
                    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    while let Some(Ok(msg)) = ws.next().await {
                        let Message::Text(text) = msg else { continue };
                        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                        if frame["cmd"] != "ping" {
                            log.lock().unwrap().push(frame.clone());
                        }
                        let is_send = frame["cmd"] == "aibot_send_msg";
                        if is_send && muted.load(Ordering::SeqCst) < answers.mute_sends {
                            muted.fetch_add(1, Ordering::SeqCst);
                            continue;
                        }
                        let refused = (answers.refuse_images
                            && is_send
                            && frame["body"]["msgtype"] == "image")
                            || (answers.refuse_streams && frame["cmd"] == "aibot_respond_msg");
                        let ack = serde_json::json!({
                            "headers": { "req_id": frame["headers"]["req_id"] },
                            "errcode": if refused { 40004 } else { 0 },
                            "errmsg": if refused { "invalid" } else { "ok" },
                        });
                        if ws
                            .send(Message::Text(ack.to_string().into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });
        (format!("ws://{addr}"), out)
    }

    async fn connected(answers: Answers) -> (WeComGateway, FrameLog, oneshot::Sender<()>) {
        let (endpoint, log) = spawn_recorder(answers).await;
        let gw = gateway();
        gw.set_config(super::WeComConfig {
            enabled: true,
            bot_id: "b".into(),
            secret: "s".into(),
            ..super::WeComConfig::default()
        })
        .await;
        let timings = WeComLinkTimings {
            send_ack_timeout: Duration::from_millis(200),
            outbox_retry: Duration::from_millis(100),
            ..WeComLinkTimings::default()
        };
        gw.configure_test_link(endpoint, timings).await;
        let (tx, rx) = oneshot::channel();
        let runner = gw.clone();
        tokio::spawn(async move { runner.run_loop_for_test("b".into(), "s".into(), rx).await });
        wait_for("the link", || async {
            gw.shared_ws_sink.read().await.is_some()
        })
        .await;
        (gw, log, tx)
    }

    async fn wait_for<F, Fut>(what: &str, mut check: F)
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        for _ in 0..1000 {
            if check().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}");
    }

    async fn live_driver(gw: &WeComGateway) -> Arc<super::WeComDriver> {
        let driver = Arc::new(gw.as_driver());
        gw.bind_live_driver(Arc::downgrade(&driver)).await;
        driver
    }

    fn dm() -> driver::Conversation {
        driver::Conversation {
            channel: "wecom",
            bot_id: Some("b".into()),
            kind: driver::ConversationKind::Direct,
            id: "alice".into(),
        }
    }

    fn text(text: &str) -> driver::OutboundMessage {
        driver::OutboundMessage {
            text: text.into(),
            ..Default::default()
        }
    }

    /// What the chat is left showing, in order: the last frame of each bubble
    /// where the bubble opened, and every separate message.
    fn kept(log: &FrameLog) -> Vec<String> {
        let mut bubbles = std::collections::HashMap::new();
        let mut out: Vec<String> = Vec::new();
        for frame in log.lock().unwrap().iter() {
            if frame["cmd"] == "aibot_respond_msg" {
                let stream = &frame["body"]["stream"];
                let content = stream["content"].as_str().unwrap_or("").to_string();
                let at = *bubbles.entry(stream["id"].to_string()).or_insert_with(|| {
                    out.push(String::new());
                    out.len() - 1
                });
                out[at] = content;
            } else if frame["body"]["msgtype"] == "markdown" {
                let content = frame["body"]["markdown"]["content"].as_str();
                out.push(content.unwrap_or("").to_string());
            }
        }
        out
    }

    #[tokio::test]
    async fn a_push_during_a_turn_outlives_the_turn() {
        let (gw, log, _tx) = connected(Answers::default()).await;
        let d = live_driver(&gw).await;
        let id = d.deliver(&dm(), Some("req-1"), &text("")).await.unwrap();
        for part in ["REPORT-1", "REPORT-2"] {
            let outcome = gw
                .send_to_user_with_optional_media("alice", part, None)
                .await
                .unwrap();
            assert_eq!(outcome, super::ProactiveDelivery::Queued);
        }
        assert!(gw.note_on_open_reply("alice", "NOTE").await);
        let queued = driver::OutboundMessage {
            transient: true,
            ..text("YOURS-IS-QUEUED")
        };
        d.deliver(&dm(), None, &queued).await.unwrap();
        assert!(kept(&log)[0].contains("YOURS-IS-QUEUED"), "shown meanwhile");

        d.update(&id, "THE-ANSWER", Some(driver::TurnEnd::Answered))
            .await
            .unwrap();
        wait_for("both reports", || async { kept(&log).len() == 3 }).await;
        let kept = kept(&log);
        assert!(kept[0].ends_with("NOTE\n\nTHE-ANSWER"), "{kept:?}");
        assert_eq!(kept[1..], ["REPORT-1", "REPORT-2"]);
    }

    #[tokio::test]
    async fn a_push_is_held_no_longer_than_the_bubble() {
        let (gw, log, _tx) = connected(Answers::default()).await;
        gw.config.write().await.stream_max_secs = 1;
        let d = live_driver(&gw).await;
        let id = d.deliver(&dm(), Some("req-1"), &text("")).await.unwrap();
        gw.send_chat_message("alice", 1, "REPORT").await.unwrap();
        wait_for("the report", || async { kept(&log).len() == 2 }).await;
        assert!(kept(&log)[0].contains("任务仍在执行"));
        d.update(&id, "THE-ANSWER", Some(driver::TurnEnd::Answered))
            .await
            .unwrap();
        assert_eq!(kept(&log)[1..], ["REPORT", "THE-ANSWER"]);
    }

    #[tokio::test]
    async fn a_turn_without_a_bubble_still_answers() {
        let (gw, log, _tx) = connected(Answers {
            refuse_streams: true,
            ..Default::default()
        })
        .await;
        let d = live_driver(&gw).await;
        let id = d.deliver(&dm(), Some("req-1"), &text("")).await.unwrap();
        d.update(&id, "THE-ANSWER", Some(driver::TurnEnd::Answered))
            .await
            .unwrap();
        assert_eq!(kept(&log).last().unwrap(), "THE-ANSWER");
    }

    #[tokio::test]
    async fn with_no_socket_notices_and_answers_wait_in_the_outbox() {
        let gw = gateway();
        let d = gw.as_driver();
        d.deliver(&dm(), Some("req-1"), &text("NOTICE"))
            .await
            .unwrap();
        let id = d.deliver(&dm(), Some("req-1"), &text("")).await.unwrap();
        d.update(&id, "THE-ANSWER", Some(driver::TurnEnd::Answered))
            .await
            .unwrap();
        let waiting: Vec<String> = gw.outbox.drain().into_iter().map(|p| p.text).collect();
        assert_eq!(waiting, ["NOTICE", "THE-ANSWER"]);
    }

    #[tokio::test]
    async fn an_unanswered_send_is_retried_while_the_link_stays_up() {
        let (gw, log, _tx) = connected(Answers {
            mute_sends: 2,
            ..Default::default()
        })
        .await;
        let outcome = gw.send_chat_message("alice", 1, "LATE").await.unwrap();
        assert_eq!(outcome, super::ProactiveDelivery::Queued);
        wait_for("an empty outbox", || async { gw.outbox.is_empty() }).await;
        wait_for("the third copy", || async { kept(&log).len() == 3 }).await;
    }

    #[tokio::test]
    async fn a_refused_file_is_reported() {
        let (gw, _log, _tx) = connected(Answers {
            refuse_images: true,
            ..Default::default()
        })
        .await;
        let error = gw
            .send_media_to_chat("alice", 1, "MEDIA", "image")
            .await
            .unwrap_err();
        assert!(error.contains("40004"), "{error}");
    }

    #[tokio::test]
    async fn stopping_does_not_wait_out_a_stalled_connect() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                held.push(stream);
            }
        });
        let gw = gateway();
        gw.configure_test_link(format!("ws://{addr}"), fast_timings())
            .await;
        let (tx, rx) = oneshot::channel();
        let runner = gw.clone();
        let handle =
            tokio::spawn(async move { runner.run_loop_for_test("b".into(), "s".into(), rx).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = tx.send(());
        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("the loop outlived its stop")
            .unwrap();
    }

    #[tokio::test]
    async fn links_that_keep_dropping_are_retried_less_and_less() {
        let (_gw, connections, tx, handle) = run_against(MockPeer::DropAfterSubscribe).await;
        tokio::time::sleep(Duration::from_millis(1300)).await;
        // Waits of 100, 200, 400 and 800ms; a fixed 100ms would be over ten.
        let seen = connections.load(Ordering::SeqCst);
        assert!((3..=5).contains(&seen), "{seen} connections");
        stop_runner(tx, handle).await;
    }

    #[tokio::test]
    async fn a_kicked_bot_does_not_kick_back() {
        let (gw, connections, tx, handle) = run_against(MockPeer::Kick).await;
        wait_for("the kick", || async {
            gw.get_status().await.status == WeComGatewayStatus::Error
        })
        .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        let reason = gw.get_status().await.error_message.unwrap();
        assert!(reason.contains("Another program"), "{reason}");
        stop_runner(tx, handle).await;
    }

    #[test]
    fn a_message_quoting_the_event_name_is_not_a_kick() {
        let frame = serde_json::json!({
            "cmd": "aibot_msg_callback",
            "body": { "msgtype": "text", "text": { "content": "disconnected_event" } },
        });
        assert!(!super::is_disconnected_event(&frame.to_string()));
    }
}
