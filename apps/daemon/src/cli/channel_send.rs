//! `amuxd channel send wecom` — push through the daemon's WeCom long connection.
//!
//! Same `channel-send` socket command cron delivery uses, so a desktop app does
//! not have to be running. The socket still answers `ok: true` when the text
//! was only queued (cron relies on that). This command does not: `sent` is
//! exit 0, `queued` is exit 8.

use std::time::Duration;

use serde_json::{json, Value};

use super::envelope::{error_envelope, success, unreachable, usage, Usage};
use super::{
    ChannelBotsPlatform, ChannelChatsPlatform, ChannelSendPlatform, SeatalkSendArgs, WecomSendArgs,
};
use crate::config::DaemonConfig;

const SEND_READ_TIMEOUT: Duration = Duration::from_secs(180);
/// Matches the daemon's `channel-send` cap. Checked before the bytes are
/// base64'd onto the one-line socket envelope.
const MAX_MEDIA_BYTES: usize = 32 * 1024 * 1024;

pub(crate) fn send(platform: ChannelSendPlatform) -> Value {
    match platform {
        ChannelSendPlatform::Wecom(args) => send_wecom(&args),
        ChannelSendPlatform::Seatalk(args) => send_seatalk(&args),
    }
}

pub(crate) fn chats(platform: ChannelChatsPlatform) -> Value {
    match platform {
        ChannelChatsPlatform::Wecom { bot } => list_chats(bot.as_deref()),
    }
}

pub(crate) fn bots(platform: ChannelBotsPlatform) -> Value {
    match platform {
        ChannelBotsPlatform::Wecom => list_bots(),
        ChannelBotsPlatform::Seatalk => list_seatalk_bots(),
    }
}

fn send_wecom(args: &WecomSendArgs) -> Value {
    let has_file = args.file.is_some();
    let text = match read_send_text(
        args.message.as_deref(),
        args.message_file.as_deref(),
        has_file,
    ) {
        Ok(text) => text,
        Err(u) => return u.envelope(),
    };
    let media = match args.file.as_deref() {
        Some(path) => match read_attachment(path) {
            Ok(media) => Some(media),
            Err(envelope) => return envelope,
        },
        None => None,
    };
    let (embedded, route) = match normalize_wecom_target(&args.to) {
        Ok(parsed) => parsed,
        Err(message) => {
            return error_envelope(
                "invalid_target",
                &message,
                Some("amuxd channel send wecom --help"),
                2,
                false,
            )
        }
    };
    let raw = match sock_line("wecom-bots-status") {
        Ok(raw) => raw,
        Err(envelope) => return envelope,
    };
    let bots = match parse_wecom_bots(&raw) {
        Ok(bots) => bots,
        Err(e) => {
            return error_envelope(
                "daemon_error",
                &format!("wecom-bots-status: {e}"),
                Some("restart amuxd so it runs this version"),
                7,
                false,
            )
        }
    };
    let bot = match choose_wecom_bot(&bots, args.bot.as_deref(), embedded.as_deref()) {
        Ok(bot) => bot,
        Err(err) => return bot_choice_envelope(err),
    };
    let target = format!("bot:{bot}/{route}");
    let chunks = if text.trim().is_empty() {
        vec![String::new()]
    } else {
        crate::cron::delivery::split_message(
            &text,
            crate::cron::delivery::WECOM_PROACTIVE_CHUNK_BYTES,
        )
    };
    if chunks.is_empty() {
        return error_envelope("invalid_target", "nothing to send", None, 2, false);
    }

    let mut parts = Vec::with_capacity(chunks.len());
    for (i, chunk) in chunks.iter().enumerate() {
        let media_part = if i == 0 {
            media
                .as_ref()
                .map(|(name, bytes)| (name.as_str(), bytes.as_str()))
        } else {
            None
        };
        let payload = channel_send_payload(&target, chunk, media_part);
        let raw = match sock_json(&payload) {
            Ok(raw) => raw,
            Err(err) => return chunk_failure(i, chunks.len(), &parts, "daemon_unreachable", &err),
        };
        match interpret_channel_send_reply(&raw) {
            Ok(part) => parts.push(part),
            Err(err) => return chunk_failure(i, chunks.len(), &parts, "send_failed", &err),
        }
    }

    let deliveries: Vec<&str> = parts.iter().map(|p| p.delivery).collect();
    let delivery = fold_deliveries(&deliveries);
    let media_sent = parts.iter().any(|p| p.media_sent);
    let bot_id = parts.iter().find_map(|p| p.bot_id.clone()).unwrap_or(bot);
    send_report_envelope(&SendReport {
        to: args.to.trim().to_string(),
        target,
        bot_id,
        delivery,
        media_sent,
        chunks: parts.len(),
    })
}

fn list_chats(bot: Option<&str>) -> Value {
    match sock_line("wecom-chat-list") {
        Ok(raw) => chats_envelope(&raw, bot),
        Err(envelope) => envelope,
    }
}

fn list_bots() -> Value {
    match sock_line("wecom-bots-status") {
        Ok(raw) => bots_envelope(&raw),
        Err(envelope) => envelope,
    }
}

fn list_seatalk_bots() -> Value {
    match sock_line("seatalk-bots-status") {
        Ok(raw) => seatalk_bots_envelope(&raw),
        Err(envelope) => envelope,
    }
}

pub(crate) fn seatalk_bots_envelope(raw: &str) -> Value {
    let v: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => {
            return error_envelope(
                "daemon_error",
                &format!("seatalk-bots-status: {e}"),
                Some("restart amuxd so it runs this version"),
                7,
                false,
            )
        }
    };
    let rows = v.as_array().cloned().unwrap_or_default();
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "appId": row.get("appId").cloned().unwrap_or(Value::Null),
                "connected": row.get("connected").cloned().unwrap_or(json!(false)),
                "error": row.get("error").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    success(json!({ "items": items }))
}

/// `(bot app id embedded in --to, dispatch route `user:`/`chat:`)`.
pub(crate) fn normalize_seatalk_target(to: &str) -> Result<(Option<String>, String), String> {
    let to = to.trim();
    if to.is_empty() {
        return Err("SeaTalk target is empty".into());
    }
    let (embedded, body) = if let Some(rest) = to.strip_prefix("bot:") {
        match rest.split_once('/') {
            Some((bot, rest)) if !bot.trim().is_empty() && !rest.trim().is_empty() => {
                (Some(bot.trim().to_string()), rest.trim())
            }
            _ => return Err("SeaTalk bot selector must be bot:<app_id>/<target>".into()),
        }
    } else {
        (None, to)
    };
    let route = if let Some(id) = body.strip_prefix("single:") {
        format!("user:{id}")
    } else if let Some(id) = body.strip_prefix("group:") {
        format!("chat:{id}")
    } else if body.starts_with("user:") || body.starts_with("chat:") {
        body.to_string()
    } else {
        format!("user:{body}")
    };
    let id = route.split_once(':').map(|(_, id)| id).unwrap_or("");
    if id.trim().is_empty() {
        return Err(format!("SeaTalk target {to:?} has an empty id"));
    }
    Ok((embedded, route))
}

fn send_seatalk(args: &SeatalkSendArgs) -> Value {
    let text = match read_send_text(args.message.as_deref(), args.message_file.as_deref(), false) {
        Ok(text) => text,
        Err(u) => return u.envelope(),
    };
    let (embedded, route) = match normalize_seatalk_target(&args.to) {
        Ok(parsed) => parsed,
        Err(message) => {
            return error_envelope(
                "invalid_target",
                &message,
                Some("amuxd channel send seatalk --help"),
                2,
                false,
            )
        }
    };
    let raw = match sock_line("seatalk-bots-status") {
        Ok(raw) => raw,
        Err(envelope) => return envelope,
    };
    let bots = match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Array(rows)) => rows,
        Ok(_) | Err(_) => {
            return error_envelope(
                "daemon_error",
                "seatalk-bots-status: expected a JSON array",
                Some("restart amuxd so it runs this version"),
                7,
                false,
            )
        }
    };
    let ids: Vec<String> = bots
        .iter()
        .filter_map(|row| row.get("appId").and_then(|v| v.as_str()).map(str::to_owned))
        .collect();
    let requested = args
        .bot
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(embedded);
    let bot = match (requested, ids.as_slice()) {
        (Some(want), _) if ids.iter().any(|id| id == &want) => want,
        (Some(want), _) => {
            let mut envelope = error_envelope(
                "unknown_bot",
                &format!("no running SeaTalk bot {want:?}"),
                Some("amuxd channel bots seatalk"),
                5,
                false,
            );
            envelope["error"]["candidates"] = json!(ids);
            return envelope;
        }
        (None, [only]) => only.clone(),
        (None, []) => {
            return error_envelope(
                "not_found",
                "no SeaTalk bot is running",
                Some("amuxd channel bots seatalk"),
                5,
                false,
            )
        }
        (None, _) => {
            let mut envelope = error_envelope(
                "ambiguous",
                "more than one SeaTalk bot is running; pass --bot",
                Some("amuxd channel bots seatalk"),
                5,
                false,
            );
            envelope["error"]["candidates"] = json!(ids);
            return envelope;
        }
    };
    let target = format!("bot:{bot}/{route}");
    let payload = json!({
        "cmd": "channel-send",
        "channel": "seatalk",
        "target": target,
        "message": text,
    });
    let raw = match sock_json(&payload) {
        Ok(raw) => raw,
        Err(err) => {
            return error_envelope("daemon_unreachable", &err, Some("amuxd status"), 7, true)
        }
    };
    match interpret_channel_send_reply(&raw) {
        Ok(part) if part.delivery == "sent" => success(json!({
            "channel": "seatalk",
            "to": args.to.trim(),
            "target": target,
            "botId": part.bot_id.unwrap_or(bot),
            "delivery": "sent",
            "sent": true,
        })),
        Ok(part) => error_envelope(
            "delivery_unknown",
            &format!("SeaTalk send finished with delivery {}", part.delivery),
            Some("amuxd channel bots seatalk"),
            8,
            false,
        ),
        Err(err) => error_envelope(
            "send_failed",
            &err,
            Some("amuxd channel bots seatalk"),
            7,
            false,
        ),
    }
}

fn chunk_failure(
    index: usize,
    total: usize,
    earlier: &[ChunkDelivery],
    code: &str,
    err: &str,
) -> Value {
    if index == 0 {
        let (exit, retryable, next) = if code == "daemon_unreachable" {
            (7, true, Some("amuxd status"))
        } else {
            (7, false, Some("amuxd channel bots wecom"))
        };
        return error_envelope(code, err, next, exit, retryable);
    }
    let so_far = fold_deliveries(&earlier.iter().map(|p| p.delivery).collect::<Vec<_>>());
    error_envelope(
        code,
        &format!(
            "chunk {} of {total} failed after earlier chunks were already handed to WeCom (delivery so far: {so_far}): {err}",
            index + 1
        ),
        Some("amuxd channel bots wecom"),
        7,
        code == "daemon_unreachable",
    )
}

fn sock_line(line: &str) -> Result<String, Value> {
    let sock = DaemonConfig::sock_path();
    super::sock::sock_roundtrip(&sock, line).map_err(unreachable)
}

fn sock_json(payload: &Value) -> Result<String, String> {
    let sock = DaemonConfig::sock_path();
    super::sock::sock_roundtrip_with_read_timeout(&sock, &payload.to_string(), SEND_READ_TIMEOUT)
        .map_err(|e| e.to_string())
}

fn read_send_text(
    message: Option<&str>,
    file: Option<&str>,
    has_attachment: bool,
) -> Result<String, Usage> {
    let text = match (message, file) {
        (Some(m), _) => m.to_string(),
        (None, Some("-")) => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)
                .map_err(|e| usage("unreadable_file", format!("read stdin: {e}"), None))?;
            s
        }
        (None, Some(path)) => std::fs::read_to_string(path)
            .map_err(|e| usage("unreadable_file", format!("read {path}: {e}"), None))?,
        (None, None) if has_attachment => return Ok(String::new()),
        (None, None) => {
            return Err(usage(
                "missing_message",
                "pass --message, --message-file, or --file",
                Some("amuxd channel send wecom --help"),
            ))
        }
    };
    if text.trim().is_empty() {
        if has_attachment {
            return Ok(String::new());
        }
        return Err(usage("missing_message", "the message is empty", None));
    }
    Ok(text)
}

fn read_attachment(path: &std::path::Path) -> Result<(String, String), Value> {
    use base64::Engine as _;
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) => {
            return Err(error_envelope(
                "unreadable_file",
                &format!("read {}: {e}", path.display()),
                None,
                2,
                false,
            ))
        }
    };
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err(error_envelope(
            "file_too_large",
            &format!(
                "file is {} bytes; the limit is {MAX_MEDIA_BYTES}",
                bytes.len()
            ),
            None,
            2,
            false,
        ));
    }
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("file")
        .to_string();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok((filename, encoded))
}

/// `(bot id embedded in --to, dispatch route `user:`/`chat:`)`.
pub(crate) fn normalize_wecom_target(to: &str) -> Result<(Option<String>, String), String> {
    let to = to.trim();
    if to.is_empty() {
        return Err("WeCom target is empty".into());
    }
    let (embedded, body) = if let Some(rest) = to.strip_prefix("bot:") {
        match rest.split_once('/') {
            Some((bot, rest)) if !bot.trim().is_empty() && !rest.trim().is_empty() => {
                (Some(bot.trim().to_string()), rest.trim())
            }
            _ => return Err("WeCom bot selector must be bot:<bot_id>/<target>".into()),
        }
    } else {
        (None, to)
    };
    let route = map_route(body)?;
    if route_id(&route).eq_ignore_ascii_case("current") {
        return Err("refusing unresolved 'current' placeholder".into());
    }
    Ok((embedded, route))
}

fn map_route(body: &str) -> Result<String, String> {
    let body = body.trim();
    if let Some(id) = strip_kind(body, &["single:", "user:"]) {
        return id_route("user", id, "userid");
    }
    if let Some(id) = strip_kind(body, &["group:", "chat:"]) {
        return id_route("chat", id, "chat id");
    }
    if body.contains(':') {
        return Err(format!(
            "unknown WeCom target {body:?}; use single:<userid>, group:<chatid>, user:<id>, or chat:<id>"
        ));
    }
    id_route("user", body, "userid")
}

fn strip_kind<'a>(body: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    prefixes.iter().find_map(|prefix| body.strip_prefix(prefix))
}

fn id_route(kind: &str, id: &str, what: &str) -> Result<String, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err(format!("WeCom {what} is empty"));
    }
    Ok(format!("{kind}:{id}"))
}

fn route_id(route: &str) -> &str {
    route.split_once(':').map(|(_, id)| id).unwrap_or("")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WecomBotStatus {
    pub bot_id: String,
    pub connected: bool,
    pub served_by_agent_id: Option<String>,
    pub served_by_agent_name: Option<String>,
    pub served_by_device_id: Option<String>,
    pub served_by_this_device: bool,
    pub last_frame_at: Option<String>,
}

pub(crate) fn parse_wecom_bots(raw: &str) -> Result<Vec<WecomBotStatus>, String> {
    let rows: Vec<Value> =
        serde_json::from_str(raw).map_err(|e| format!("not a JSON list: {e}"))?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let bot_id = row.get("botId")?.as_str()?.trim().to_string();
            if bot_id.is_empty() {
                return None;
            }
            Some(WecomBotStatus {
                bot_id,
                connected: row
                    .get("connected")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                served_by_agent_id: row
                    .get("servedByAgentId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                served_by_agent_name: row
                    .get("servedByAgentName")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                served_by_device_id: row
                    .get("servedByDeviceId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                served_by_this_device: row
                    .get("servedByThisDevice")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                last_frame_at: row
                    .get("lastFrameAt")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned),
            })
        })
        .collect())
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BotChoiceError {
    None,
    Ambiguous(Vec<String>),
    Unknown {
        requested: String,
        candidates: Vec<String>,
    },
    Mismatch {
        flag: String,
        embedded: String,
    },
}

pub(crate) fn choose_wecom_bot(
    bots: &[WecomBotStatus],
    flag: Option<&str>,
    embedded: Option<&str>,
) -> Result<String, BotChoiceError> {
    let flag = flag.map(str::trim).filter(|s| !s.is_empty());
    let embedded = embedded.map(str::trim).filter(|s| !s.is_empty());
    if let (Some(flag), Some(embedded)) = (flag, embedded) {
        if flag != embedded {
            return Err(BotChoiceError::Mismatch {
                flag: flag.to_string(),
                embedded: embedded.to_string(),
            });
        }
    }
    let requested = flag.or(embedded);
    let ids: Vec<String> = bots.iter().map(|b| b.bot_id.clone()).collect();
    match requested {
        Some(id) => {
            if ids.iter().any(|bot| bot == id) {
                Ok(id.to_string())
            } else {
                Err(BotChoiceError::Unknown {
                    requested: id.to_string(),
                    candidates: ids,
                })
            }
        }
        None => match ids.as_slice() {
            [one] => Ok(one.clone()),
            [] => Err(BotChoiceError::None),
            _ => Err(BotChoiceError::Ambiguous(ids)),
        },
    }
}

fn bot_choice_envelope(err: BotChoiceError) -> Value {
    match err {
        BotChoiceError::None => error_envelope(
            "no_bot",
            "no WeCom bot is running on this daemon",
            Some("amuxd channel bots wecom"),
            5,
            false,
        ),
        BotChoiceError::Ambiguous(ids) => {
            let mut envelope = error_envelope(
                "ambiguous_bot",
                "more than one WeCom bot is running; pass --bot",
                Some("amuxd channel bots wecom"),
                5,
                false,
            );
            envelope["error"]["candidates"] = json!(ids);
            envelope
        }
        BotChoiceError::Unknown {
            requested,
            candidates,
        } => {
            let mut envelope = error_envelope(
                "unknown_bot",
                &format!("no running WeCom bot {requested:?}"),
                Some("amuxd channel bots wecom"),
                5,
                false,
            );
            envelope["error"]["candidates"] = json!(candidates);
            envelope
        }
        BotChoiceError::Mismatch { flag, embedded } => error_envelope(
            "bot_mismatch",
            &format!("--bot {flag} does not match the bot in --to ({embedded})"),
            Some("amuxd channel send wecom --help"),
            2,
            false,
        ),
    }
}

pub(crate) fn channel_send_payload(
    target: &str,
    message: &str,
    media: Option<(&str, &str)>,
) -> Value {
    let mut payload = json!({
        "cmd": "channel-send",
        "channel": "wecom",
        "target": target,
        "message": message,
    });
    if let Some((filename, encoded)) = media {
        payload["media_base64"] = json!(encoded);
        payload["media_filename"] = json!(filename);
    }
    payload
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChunkDelivery {
    pub delivery: &'static str,
    pub bot_id: Option<String>,
    pub media_sent: bool,
}

pub(crate) fn interpret_channel_send_reply(raw: &str) -> Result<ChunkDelivery, String> {
    let v: Value = serde_json::from_str(raw).map_err(|e| format!("amuxd bad response: {e}"))?;
    if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
        let reason = v
            .get("error")
            .and_then(|e| e.as_str())
            .unwrap_or("unknown amuxd error");
        return Err(reason.to_string());
    }
    let result = v.get("result").cloned().unwrap_or(Value::Null);
    let delivery = match result.get("delivery").and_then(|d| d.as_str()) {
        Some("sent") => "sent",
        Some("queued") => "queued",
        _ => "unknown",
    };
    let bot_id = result
        .get("botId")
        .and_then(|b| b.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let media_sent = result
        .get("media_sent")
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    Ok(ChunkDelivery {
        delivery,
        bot_id,
        media_sent,
    })
}

/// `unknown` wins over `queued`, and `queued` wins over `sent`. A missing
/// answer must not be reported as delivered.
pub(crate) fn fold_deliveries(parts: &[&str]) -> &'static str {
    if parts.iter().any(|d| *d == "unknown") {
        "unknown"
    } else if parts.iter().any(|d| *d == "queued") {
        "queued"
    } else {
        "sent"
    }
}

struct SendReport {
    to: String,
    target: String,
    bot_id: String,
    delivery: &'static str,
    media_sent: bool,
    chunks: usize,
}

fn send_report_envelope(report: &SendReport) -> Value {
    let data = json!({
        "channel": "wecom",
        "to": report.to,
        "target": report.target,
        "botId": report.bot_id,
        "delivery": report.delivery,
        "sent": report.delivery == "sent",
        "mediaSent": report.media_sent,
        "chunks": report.chunks,
    });
    match report.delivery {
        "sent" => success(data),
        "queued" => {
            let message = if report.media_sent {
                "The file was sent. The text was parked in amuxd's in-memory outbox because the WeCom long connection is down, and the text has not been delivered. It is sent after reconnect and dropped if amuxd restarts before then. Do not send the text again."
            } else {
                "WeCom's long connection is down, so this text was parked in amuxd's in-memory outbox. It has not been delivered. It is sent after reconnect and dropped if amuxd restarts before then. Do not send it again."
            };
            let mut envelope = error_envelope(
                "queued",
                message,
                Some("amuxd channel bots wecom"),
                8,
                false,
            );
            envelope["error"]["kind"] = json!("queued");
            envelope["data"] = data;
            envelope
        }
        _ => {
            let mut envelope = error_envelope(
                "delivery_unknown",
                "the running amuxd did not say whether the message was sent or only queued. Do not assume it was delivered. Restart amuxd so it runs this version.",
                Some("amuxd status"),
                8,
                false,
            );
            envelope["data"] = data;
            envelope
        }
    }
}

pub(crate) fn chats_envelope(raw: &str, bot: Option<&str>) -> Value {
    let v: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => {
            return error_envelope(
                "daemon_error",
                &format!("wecom-chat-list: {e}"),
                Some("restart amuxd so it runs this version"),
                7,
                false,
            )
        }
    };
    let bot_filter = bot.map(str::trim).filter(|s| !s.is_empty());
    let keep = |row: &Value| match bot_filter {
        Some(id) => row.get("botId").and_then(|v| v.as_str()) == Some(id),
        None => true,
    };
    let chats: Vec<Value> = v
        .get("chats")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|row| keep(row))
        .map(|row| {
            let chat_id = row
                .get("chatId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let chat_type = row
                .get("chatType")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let to = match chat_type.as_str() {
                "single" => Some(format!("single:{chat_id}")),
                "group" => Some(format!("group:{chat_id}")),
                _ => None,
            };
            json!({
                "botId": row.get("botId").cloned().unwrap_or(Value::Null),
                "botName": row.get("botName").cloned().unwrap_or(Value::Null),
                "chatId": chat_id,
                "chatName": row.get("chatName").cloned().unwrap_or(Value::Null),
                "chatType": chat_type,
                "lastMsgTime": row.get("lastMsgTime").cloned().unwrap_or(Value::Null),
                "to": to,
            })
        })
        .collect();
    let errors: Vec<Value> = v
        .get("errors")
        .and_then(|e| e.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|row| keep(row))
        .collect();
    if chats.is_empty() && !errors.is_empty() {
        let detail = errors
            .iter()
            .filter_map(|e| e.get("error").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join("; ");
        let message = if detail.is_empty() {
            "WeCom did not return a chat list".to_string()
        } else {
            detail
        };
        let mut envelope = error_envelope(
            "chat_list_failed",
            &message,
            Some("amuxd channel show wecom"),
            7,
            true,
        );
        envelope["error"]["errors"] = json!(errors);
        return envelope;
    }
    let mut data = json!({ "items": chats, "errors": errors });
    if data["items"]
        .as_array()
        .is_some_and(|items| items.is_empty())
        && data["errors"]
            .as_array()
            .is_some_and(|errs| errs.is_empty())
    {
        data["note"] = json!(
            "No chats. A bot without an API key is skipped; the long connection cannot list conversations."
        );
    }
    success(data)
}

pub(crate) fn bots_envelope(raw: &str) -> Value {
    let rows = match parse_wecom_bots(raw) {
        Ok(rows) => rows,
        Err(e) => {
            return error_envelope(
                "daemon_error",
                &format!("wecom-bots-status: {e}"),
                Some("restart amuxd so it runs this version"),
                7,
                false,
            )
        }
    };
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "botId": row.bot_id,
                "connected": row.connected,
                "servedByAgentId": row.served_by_agent_id,
                "servedByAgentName": row.served_by_agent_name,
                "servedByDeviceId": row.served_by_device_id,
                "servedByThisDevice": row.served_by_this_device,
                "lastFrameAt": row.last_frame_at,
            })
        })
        .collect();
    success(json!({ "items": items }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use serde_json::json;

    fn bot(id: &str, connected: bool) -> WecomBotStatus {
        WecomBotStatus {
            bot_id: id.into(),
            connected,
            served_by_agent_id: None,
            served_by_agent_name: None,
            served_by_device_id: None,
            served_by_this_device: false,
            last_frame_at: None,
        }
    }

    #[test]
    fn targets_accept_cron_and_dispatch_spellings() {
        assert_eq!(
            normalize_wecom_target("single:alice").unwrap(),
            (None, "user:alice".into())
        );
        assert_eq!(
            normalize_wecom_target("group:wr1").unwrap(),
            (None, "chat:wr1".into())
        );
        assert_eq!(
            normalize_wecom_target("user:bob").unwrap(),
            (None, "user:bob".into())
        );
        assert_eq!(
            normalize_wecom_target("chat:wr2").unwrap(),
            (None, "chat:wr2".into())
        );
        assert_eq!(
            normalize_wecom_target("carol").unwrap(),
            (None, "user:carol".into())
        );
        assert_eq!(
            normalize_wecom_target("bot:b1/single:alice").unwrap(),
            (Some("b1".into()), "user:alice".into())
        );
    }

    #[test]
    fn empty_current_and_unknown_targets_are_refused() {
        assert!(normalize_wecom_target("").is_err());
        assert!(normalize_wecom_target("single:").is_err());
        assert!(normalize_wecom_target("group:").is_err());
        assert!(normalize_wecom_target("user:current").is_err());
        assert!(normalize_wecom_target("chat:CURRENT").is_err());
        assert!(normalize_wecom_target("room:x").is_err());
        assert!(normalize_wecom_target("bot:").is_err());
        assert!(normalize_wecom_target("bot:b1/").is_err());
    }

    #[test]
    fn one_bot_is_chosen_and_several_are_not_guessed() {
        assert_eq!(
            choose_wecom_bot(&[bot("only", true)], None, None).unwrap(),
            "only"
        );
        assert!(matches!(
            choose_wecom_bot(&[bot("a", true), bot("b", false)], None, None),
            Err(BotChoiceError::Ambiguous(ids)) if ids == ["a", "b"]
        ));
        assert_eq!(
            choose_wecom_bot(&[bot("a", false), bot("b", true)], Some("b"), None).unwrap(),
            "b"
        );
        assert!(matches!(
            choose_wecom_bot(&[bot("a", true)], Some("missing"), None),
            Err(BotChoiceError::Unknown { .. })
        ));
        assert!(matches!(
            choose_wecom_bot(&[], None, None),
            Err(BotChoiceError::None)
        ));
        assert!(matches!(
            choose_wecom_bot(&[bot("a", true)], Some("b"), Some("a")),
            Err(BotChoiceError::Mismatch { .. })
        ));
        let ambiguous =
            bot_choice_envelope(BotChoiceError::Ambiguous(vec!["a".into(), "b".into()]));
        assert_eq!(ambiguous["error"]["exit"], 5);
        assert_eq!(ambiguous["error"]["code"], "ambiguous_bot");
        assert_eq!(ambiguous["error"]["candidates"], json!(["a", "b"]));
    }

    #[test]
    fn the_socket_command_is_channel_send_without_a_reply_token() {
        let payload = channel_send_payload("bot:b1/user:alice", "hello", Some(("a.txt", "YWI=")));
        assert_eq!(payload["cmd"], "channel-send");
        assert_eq!(payload["channel"], "wecom");
        assert_eq!(payload["target"], "bot:b1/user:alice");
        assert_eq!(payload["message"], "hello");
        assert_eq!(payload["media_filename"], "a.txt");
        assert!(payload.get("reply_token").is_none());
    }

    #[test]
    fn a_queued_reply_is_not_folded_into_sent() {
        let queued = interpret_channel_send_reply(
            r#"{"ok":true,"result":{"delivery":"queued","botId":"b1","media_sent":false}}"#,
        )
        .unwrap();
        assert_eq!(queued.delivery, "queued");
        assert_eq!(queued.bot_id.as_deref(), Some("b1"));
        let sent = interpret_channel_send_reply(
            r#"{"ok":true,"result":{"delivery":"sent","media_sent":true}}"#,
        )
        .unwrap();
        assert_eq!(sent.delivery, "sent");
        assert!(sent.media_sent);
        let old =
            interpret_channel_send_reply(r#"{"ok":true,"result":{"channel":"wecom"}}"#).unwrap();
        assert_eq!(old.delivery, "unknown");
        assert!(
            interpret_channel_send_reply(r#"{"ok":false,"error":"wecom not running"}"#).is_err()
        );
        assert_eq!(fold_deliveries(&["sent", "sent"]), "sent");
        assert_eq!(fold_deliveries(&["sent", "queued"]), "queued");
        assert_eq!(fold_deliveries(&["queued", "unknown"]), "unknown");
    }

    #[test]
    fn queued_is_not_a_successful_send() {
        let queued = send_report_envelope(&SendReport {
            to: "single:alice".into(),
            target: "bot:b1/user:alice".into(),
            bot_id: "b1".into(),
            delivery: "queued",
            media_sent: false,
            chunks: 1,
        });
        assert_eq!(queued["ok"], false);
        assert_eq!(queued["error"]["code"], "queued");
        assert_eq!(queued["error"]["exit"], 8);
        assert_eq!(queued["error"]["retryable"], false);
        assert_eq!(queued["error"]["kind"], "queued");
        assert_eq!(queued["data"]["sent"], false);
        assert_eq!(queued["data"]["delivery"], "queued");
        assert!(queued["error"]["message"]
            .as_str()
            .unwrap()
            .contains("not been delivered"));

        let partial = send_report_envelope(&SendReport {
            to: "user:alice".into(),
            target: "bot:b1/user:alice".into(),
            bot_id: "b1".into(),
            delivery: "queued",
            media_sent: true,
            chunks: 1,
        });
        assert!(partial["error"]["message"]
            .as_str()
            .unwrap()
            .contains("file was sent"));
        assert_eq!(partial["data"]["sent"], false);

        let sent = send_report_envelope(&SendReport {
            to: "single:alice".into(),
            target: "bot:b1/user:alice".into(),
            bot_id: "b1".into(),
            delivery: "sent",
            media_sent: false,
            chunks: 2,
        });
        assert_eq!(sent["ok"], true);
        assert_eq!(sent["data"]["delivery"], "sent");
        assert_eq!(sent["data"]["sent"], true);
        assert_eq!(sent["data"]["chunks"], 2);

        let unknown = send_report_envelope(&SendReport {
            to: "single:alice".into(),
            target: "bot:b1/user:alice".into(),
            bot_id: "b1".into(),
            delivery: "unknown",
            media_sent: false,
            chunks: 1,
        });
        assert_eq!(unknown["ok"], false);
        assert_eq!(unknown["error"]["code"], "delivery_unknown");
        assert_eq!(unknown["error"]["exit"], 8);
        assert_eq!(unknown["data"]["sent"], false);
    }

    #[test]
    fn chats_become_send_targets_and_a_failed_list_is_not_empty() {
        let raw = r#"{"chats":[
            {"botId":"b1","botName":"A","chatId":"u1","chatName":"Ann","chatType":"single","lastMsgTime":"t"},
            {"botId":"b2","chatId":"g1","chatName":"","chatType":"group","lastMsgTime":"t"}
        ],"errors":[{"botId":"b3","error":"bad key"}]}"#;
        let all = chats_envelope(raw, None);
        assert_eq!(all["ok"], true);
        assert_eq!(all["data"]["items"][0]["to"], "single:u1");
        assert_eq!(all["data"]["items"][1]["to"], "group:g1");
        assert_eq!(all["data"]["errors"][0]["botId"], "b3");
        let one = chats_envelope(raw, Some("b2"));
        assert_eq!(one["data"]["items"].as_array().unwrap().len(), 1);
        assert_eq!(one["data"]["items"][0]["to"], "group:g1");
        assert!(one["data"]["errors"].as_array().unwrap().is_empty());
        let failed = chats_envelope(
            r#"{"chats":[],"errors":[{"botId":"b1","error":"refused"}]}"#,
            None,
        );
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["error"]["code"], "chat_list_failed");
        assert!(failed["error"]["message"]
            .as_str()
            .unwrap()
            .contains("refused"));
    }

    #[test]
    fn bots_keep_the_connected_flag() {
        let envelope = bots_envelope(
            r#"[{"botId":"b1","connected":true},{"botId":"b2","connected":false,"error":"down"}]"#,
        );
        assert_eq!(envelope["ok"], true);
        assert_eq!(envelope["data"]["items"][0]["connected"], true);
        assert_eq!(envelope["data"]["items"][1]["botId"], "b2");
        assert_eq!(envelope["data"]["items"][1]["connected"], false);
    }

    #[test]
    fn a_file_may_be_the_whole_message_and_empty_text_may_not() {
        assert!(read_send_text(None, None, false).is_err());
        assert!(read_send_text(Some("  "), None, false).is_err());
        assert_eq!(read_send_text(None, None, true).unwrap(), "");
        assert_eq!(read_send_text(Some("  "), None, true).unwrap(), "");
        assert_eq!(read_send_text(Some("hi"), None, false).unwrap(), "hi");
    }

    #[test]
    fn send_wecom_parses_to_message_bot_and_file() {
        use clap::Parser;
        let cli = crate::cli::Cli::try_parse_from([
            "amuxd",
            "channel",
            "send",
            "wecom",
            "--to",
            "group:wr1",
            "--message",
            "hello",
            "--bot",
            "bot-1",
            "--file",
            "note.txt",
        ])
        .unwrap();
        match cli.command {
            crate::cli::Commands::Channel(args) => match args.action {
                crate::cli::ChannelAction::Send {
                    platform: ChannelSendPlatform::Wecom(args),
                } => {
                    assert_eq!(args.to, "group:wr1");
                    assert_eq!(args.message.as_deref(), Some("hello"));
                    assert_eq!(args.bot.as_deref(), Some("bot-1"));
                    assert_eq!(args.file.unwrap(), std::path::PathBuf::from("note.txt"));
                }
                _ => panic!("expected channel send wecom"),
            },
            _ => panic!("expected channel command"),
        }
    }

    #[test]
    fn seatalk_targets_accept_single_group_and_bot_prefix() {
        assert_eq!(
            normalize_seatalk_target("single:E001").unwrap(),
            (None, "user:E001".into())
        );
        assert_eq!(
            normalize_seatalk_target("group:g1").unwrap(),
            (None, "chat:g1".into())
        );
        assert_eq!(
            normalize_seatalk_target("bot:app1/user:E2").unwrap(),
            (Some("app1".into()), "user:E2".into())
        );
        assert!(normalize_seatalk_target("").is_err());
    }

    #[test]
    fn seatalk_bots_status_becomes_items() {
        let envelope = seatalk_bots_envelope(r#"[{"appId":"app1","connected":true,"error":null}]"#);
        assert_eq!(envelope["ok"], true);
        assert_eq!(envelope["data"]["items"][0]["appId"], "app1");
        assert_eq!(envelope["data"]["items"][0]["connected"], true);
    }

    #[test]
    fn seatalk_send_and_bots_parse() {
        let cli = crate::cli::Cli::try_parse_from([
            "amuxd",
            "channel",
            "send",
            "seatalk",
            "--to",
            "single:E001",
            "--message",
            "hello",
        ])
        .unwrap();
        match cli.command {
            crate::cli::Commands::Channel(args) => match args.action {
                crate::cli::ChannelAction::Send {
                    platform: ChannelSendPlatform::Seatalk(args),
                } => {
                    assert_eq!(args.to, "single:E001");
                    assert_eq!(args.message.as_deref(), Some("hello"));
                }
                _ => panic!("expected channel send seatalk"),
            },
            _ => panic!("expected channel command"),
        }
        match crate::cli::Cli::try_parse_from(["amuxd", "channel", "bots", "seatalk"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Channel(args) => match args.action {
                crate::cli::ChannelAction::Bots {
                    platform: ChannelBotsPlatform::Seatalk,
                } => {}
                _ => panic!("expected channel bots seatalk"),
            },
            _ => panic!("expected channel command"),
        }
    }
}
