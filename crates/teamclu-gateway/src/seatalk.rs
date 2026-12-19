use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{FutureExt, SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::panic::AssertUnwindSafe;
use tokio::sync::{oneshot, RwLock};
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

use crate::seatalk_config::{SeaTalkConfig, SeaTalkGatewayStatus, SeaTalkGatewayStatusResponse};
use crate::{
    AgentHandle, ChannelStore, FilterResult, ProcessedMessageTracker, MAX_PROCESSED_MESSAGES,
};

#[path = "seatalk_stream.rs"]
mod stream;

#[path = "seatalk_cursor.rs"]
mod cursor;

#[path = "seatalk_media.rs"]
mod media;

pub use cursor::CursorStore;

const SEATALK_API_BASE: &str = "https://openapi.seatalk.io";
const SEATALK_WS_URL: &str = "wss://ws-openapi.haiserve.com/ws/bot";
const TOKEN_REFRESH_MARGIN_SECS: u64 = 600;
const TEXT_CHUNK_LIMIT: usize = 4000;
const INITIAL_BACKOFF_MS: u64 = 1_000;
const MAX_BACKOFF_MS: u64 = 30_000;
const DEFAULT_PING_INTERVAL_MS: u64 = 15_000;
const STALE_TIMEOUT_MS: u64 = 75_000;

#[derive(Debug, Clone)]
struct SeaTalkTokenInfo {
    token: String,
    expire_at: u64,
}

struct SeaTalkClient {
    app_id: String,
    app_secret: String,
    http: reqwest::Client,
    /// Image bodies are larger than the JSON calls, so they get their own budget.
    media_http: reqwest::Client,
    token: RwLock<Option<SeaTalkTokenInfo>>,
}

impl SeaTalkClient {
    fn new(app_id: String, app_secret: String) -> Self {
        Self {
            app_id,
            app_secret,
            http: crate::http_client_secs(10),
            media_http: crate::http_client_secs(60),
            token: RwLock::new(None),
        }
    }

    async fn get_access_token(&self) -> Result<String, String> {
        {
            let guard = self.token.read().await;
            if let Some(info) = guard.as_ref() {
                let now = chrono::Utc::now().timestamp() as u64;
                if info.expire_at.saturating_sub(now) > TOKEN_REFRESH_MARGIN_SECS {
                    return Ok(info.token.clone());
                }
            }
        }
        self.refresh_token().await.map(|t| t.token)
    }

    async fn refresh_token(&self) -> Result<SeaTalkTokenInfo, String> {
        let resp = self
            .http
            .post(format!("{SEATALK_API_BASE}/auth/app_access_token"))
            .json(&json!({
                "app_id": self.app_id,
                "app_secret": self.app_secret,
            }))
            .send()
            .await
            .map_err(|e| format!("token request failed: {e}"))?;

        let data: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("token parse failed: {e}"))?;

        let code = data["code"].as_i64().unwrap_or(-1);
        if code != 0 {
            return Err(format!(
                "SeaTalk token error: code={code} message={}",
                data["message"].as_str().unwrap_or("unknown")
            ));
        }

        let token = data["app_access_token"]
            .as_str()
            .ok_or_else(|| "token response missing app_access_token".to_string())?
            .to_string();
        let expire_at = data["expire"]
            .as_u64()
            .ok_or_else(|| "token response missing expire".to_string())?;

        let info = SeaTalkTokenInfo { token, expire_at };
        *self.token.write().await = Some(info.clone());
        Ok(info)
    }

    async fn api_call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
        retry: bool,
    ) -> Result<serde_json::Value, String> {
        let token = self.get_access_token().await?;
        let url = format!("{SEATALK_API_BASE}{path}");
        let mut req = self
            .http
            .request(method.clone(), &url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json");
        if let Some(ref b) = body {
            req = req.json(b);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("SeaTalk API request failed: {e}"))?;
        let data: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("SeaTalk API parse failed: {e}"))?;

        let code = data["code"].as_i64().unwrap_or(-1);
        if code == 100 && retry {
            self.refresh_token().await?;
            return Box::pin(self.api_call(method, path, body.clone(), false)).await;
        }
        if code != 0 {
            return Err(format!(
                "SeaTalk API error: code={code} message={}",
                data["message"].as_str().unwrap_or("unknown")
            ));
        }
        Ok(data)
    }

    async fn get_message(&self, message_id: &str) -> Result<serde_json::Value, String> {
        let path = format!(
            "/messaging/v2/get_message_by_message_id?message_id={}",
            urlencoding::encode(message_id)
        );
        self.api_call(reqwest::Method::GET, &path, None, true).await
    }

    async fn get_thread_page(
        &self,
        group: bool,
        chat_id: &str,
        thread_id: &str,
        page_cursor: Option<&str>,
    ) -> Result<serde_json::Value, String> {
        let mut query = format!(
            "{}={}&thread_id={}&page_size=50",
            if group { "group_id" } else { "employee_code" },
            urlencoding::encode(chat_id),
            urlencoding::encode(thread_id),
        );
        if let Some(page_cursor) = page_cursor.filter(|c| !c.is_empty()) {
            query.push_str("&cursor=");
            query.push_str(&urlencoding::encode(page_cursor));
        }
        let path = if group {
            format!("/messaging/v2/group_chat/get_thread_by_thread_id?{query}")
        } else {
            format!("/messaging/v2/single_chat/get_thread_by_thread_id?{query}")
        };
        self.api_call(reqwest::Method::GET, &path, None, true).await
    }

    /// `image.content` on an inbound message is a URL. Sending an image is the
    /// opposite: that field is base64. Download with the bot token; the URL is
    /// not public.
    async fn download_media(&self, url: &str) -> Result<(Vec<u8>, String), String> {
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("SeaTalk media url is not http".into());
        }
        // `image.content` is caller-controlled. Refuse before any request so a
        // group member cannot aim the daemon at an internal address.
        if !seatalk_media_host(url) {
            return Err("SeaTalk media url is not on a seatalk host".into());
        }
        let token = self.get_access_token().await?;
        let resp = self
            .media_http
            .get(url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .map_err(|e| format!("SeaTalk media download failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "SeaTalk media download failed: HTTP {}",
                resp.status()
            ));
        }
        let mime = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("SeaTalk media body failed: {e}"))?;
        Ok((bytes.to_vec(), mime))
    }

    async fn send_group_text(
        &self,
        group_id: &str,
        text: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut ids = Vec::new();
        for chunk in chunk_text(text, TEXT_CHUNK_LIMIT) {
            let message = build_text_message(&chunk, thread_id);
            let response = self
                .api_call(
                    reqwest::Method::POST,
                    "/messaging/v2/group_chat",
                    Some(json!({
                        "group_id": group_id,
                        "message": message,
                    })),
                    true,
                )
                .await?;
            if let Some(id) = sent_message_id(&response) {
                ids.push(id);
            } else {
                eprintln!("[SeaTalk] sent group text returned no message id");
            }
        }
        Ok(ids)
    }

    async fn send_single_text(
        &self,
        employee_code: &str,
        text: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut ids = Vec::new();
        for chunk in chunk_text(text, TEXT_CHUNK_LIMIT) {
            let message = build_text_message(&chunk, thread_id);
            let response = self
                .api_call(
                    reqwest::Method::POST,
                    "/messaging/v2/single_chat",
                    Some(json!({
                        "employee_code": employee_code,
                        "message": message,
                    })),
                    true,
                )
                .await?;
            if let Some(id) = sent_message_id(&response) {
                ids.push(id);
            } else {
                eprintln!("[SeaTalk] sent direct text returned no message id");
            }
        }
        Ok(ids)
    }
}

/// Send responses use `message_id`. Stream updates use `msg_id`. Either one
/// is the thread message the next mention must treat as already read.
fn sent_message_id(response: &serde_json::Value) -> Option<String> {
    optional_id(response["message_id"].as_str())
        .or_else(|| optional_id(response["msg_id"].as_str()))
        .map(str::to_string)
}

async fn remember_sent_reply(
    client: &SeaTalkClient,
    store: &CursorStore,
    key: &str,
    message_id: &str,
) {
    let sent_time = match client.get_message(message_id).await {
        Ok(message) => json_sent_time(&message).filter(|sent| *sent > 0),
        Err(error) => {
            eprintln!("[SeaTalk] reply cursor left in place; message lookup failed: {error}");
            return;
        }
    };
    let Some(sent_time) = sent_time else {
        eprintln!("[SeaTalk] reply cursor left in place; message has no sent time");
        return;
    };
    if let Err(error) = store.note_reply(key, sent_time, message_id).await {
        eprintln!("[SeaTalk] reply cursor was not saved: {error}");
    } else {
        eprintln!("[SeaTalk] thread cursor remembered reply msg_id={message_id}");
    }
}

#[derive(Debug, Deserialize)]
struct WsEnvelope {
    cmd: String,
    header: Option<serde_json::Value>,
    data: Option<serde_json::Value>,
    code: Option<i64>,
    message: Option<String>,
}

/// What the callback loop needs. The agent/store/actor fields went away with
/// the inline turn path — the core owns all of that now, and this is left with
/// the connection, the policy config, and the sink to push into.
#[derive(Clone)]
struct HandlerContext {
    config: Arc<RwLock<SeaTalkConfig>>,
    client: Arc<SeaTalkClient>,
    processed_events: Arc<RwLock<ProcessedMessageTracker>>,
    inbound_sink: Option<Arc<dyn crate::driver::InboundSink>>,
    app_id: String,
    cursors: Option<Arc<CursorStore>>,
}

struct SeaTalkImageFetch {
    client: Arc<SeaTalkClient>,
    url: String,
}

#[async_trait::async_trait]
impl crate::driver::FetchAttachment for SeaTalkImageFetch {
    async fn fetch(&self) -> Result<Vec<u8>, crate::driver::DriverError> {
        self.client
            .download_media(&self.url)
            .await
            .map(|(bytes, _mime)| bytes)
            .map_err(crate::driver::DriverError::Transport)
    }
}

/// Quote lookup already failed. Kept deferred so the core still refuses the
/// turn instead of answering without the message the user pointed at.
struct FailedQuoteFetch(String);

#[async_trait::async_trait]
impl crate::driver::FetchQuotedText for FailedQuoteFetch {
    async fn fetch(&self) -> Result<String, crate::driver::DriverError> {
        Err(crate::driver::DriverError::Transport(self.0.clone()))
    }
}

/// Saves the thread cursor after the core stores the inbound row, then
/// releases the per-thread lock. The lock must not stay held for the turn.
struct AdvanceCursor {
    store: Arc<CursorStore>,
    key: String,
    sent_time: i64,
    message_ids: Vec<String>,
    guard: tokio::sync::Mutex<Option<tokio::sync::OwnedMutexGuard<()>>>,
}

#[async_trait::async_trait]
impl crate::driver::AfterPersisted for AdvanceCursor {
    async fn persisted(&self) {
        if let Err(error) = self
            .store
            .advance(&self.key, self.sent_time, &self.message_ids)
            .await
        {
            eprintln!("[SeaTalk] thread cursor was not saved: {error}");
        }
        self.guard.lock().await.take();
    }
}

pub struct SeaTalkGateway {
    config: Arc<RwLock<SeaTalkConfig>>,
    pub agent: Arc<dyn AgentHandle>,
    pub store: Arc<dyn ChannelStore>,
    pub team_id: String,
    pub primary_agent_actor_id: String,
    pub agent_owner_actor_ids: Vec<String>,
    shutdown_tx: Arc<RwLock<Option<oneshot::Sender<()>>>>,
    status: Arc<RwLock<SeaTalkGatewayStatusResponse>>,
    is_running: Arc<RwLock<bool>>,
    /// Background gateway task. Status reporting checks liveness so a panicked
    /// task cannot keep reporting `Connected`.
    task_handle: Arc<RwLock<Option<tokio::task::JoinHandle<()>>>>,
    processed_events: Arc<RwLock<ProcessedMessageTracker>>,
    inbound_sink: Arc<RwLock<Option<Arc<dyn crate::driver::InboundSink>>>>,
    cursors: Arc<RwLock<Option<Arc<CursorStore>>>>,
}

impl SeaTalkGateway {
    pub fn new(
        agent: Arc<dyn AgentHandle>,
        store: Arc<dyn ChannelStore>,
        team_id: String,
        primary_agent_actor_id: String,
        agent_owner_actor_ids: Vec<String>,
    ) -> Self {
        Self {
            config: Arc::new(RwLock::new(SeaTalkConfig::default())),
            agent,
            store,
            team_id,
            primary_agent_actor_id,
            agent_owner_actor_ids,
            shutdown_tx: Arc::new(RwLock::new(None)),
            status: Arc::new(RwLock::new(SeaTalkGatewayStatusResponse::default())),
            is_running: Arc::new(RwLock::new(false)),
            task_handle: Arc::new(RwLock::new(None)),
            processed_events: Arc::new(RwLock::new(ProcessedMessageTracker::new(
                MAX_PROCESSED_MESSAGES,
            ))),
            inbound_sink: Arc::new(RwLock::new(None)),
            cursors: Arc::new(RwLock::new(None)),
        }
    }

    /// Shared by every bot in this process. Keys include `app_id`, so one file
    /// can hold cursors for all of them.
    pub async fn set_cursor_store(&self, store: Arc<CursorStore>) {
        *self.cursors.write().await = Some(store);
    }

    /// Hand inbound messages to the core instead of the inline handler.
    pub async fn use_core_pipeline(&self, sink: Arc<dyn crate::driver::InboundSink>) {
        *self.inbound_sink.write().await = Some(sink);
    }

    /// A driver for the core to render replies through.
    pub async fn as_driver(&self) -> SeaTalkDriver {
        let cfg = self.config.read().await.clone();
        let cursors = self.cursors.read().await.clone();
        SeaTalkDriver::new(cfg.app_id.clone(), cfg.app_secret.clone()).with_cursors(cursors)
    }

    pub async fn set_config(&self, config: SeaTalkConfig) {
        *self.config.write().await = config;
    }

    /// App id from config. Status only fills `app_id` after the socket starts,
    /// and dispatch has to pick a bot before that.
    pub async fn app_id(&self) -> String {
        self.config.read().await.app_id.clone()
    }

    pub async fn get_status(&self) -> SeaTalkGatewayStatusResponse {
        let mut status = self.status.read().await.clone();
        let task_dead = self
            .task_handle
            .read()
            .await
            .as_ref()
            .is_some_and(|h| h.is_finished());
        let claims_live = matches!(
            status.status,
            SeaTalkGatewayStatus::Connected | SeaTalkGatewayStatus::Connecting
        );
        if claims_live && task_dead {
            status.status = SeaTalkGatewayStatus::Error;
            if status.error_message.is_none() {
                status.error_message = Some("gateway task exited unexpectedly".to_string());
            }
        }
        status
    }

    /// Proactive DM send for cron / MCP `send` (HTTP OpenAPI, no WS required).
    pub async fn send_to_user(&self, employee_code: &str, text: &str) -> Result<(), String> {
        let client = self.messaging_client().await?;
        client
            .send_single_text(employee_code, text, None)
            .await
            .map(|_| ())
    }

    /// Proactive group send for cron / MCP `send`.
    pub async fn send_to_chat(&self, group_id: &str, text: &str) -> Result<(), String> {
        let client = self.messaging_client().await?;
        client
            .send_group_text(group_id, text, None)
            .await
            .map(|_| ())
    }

    async fn messaging_client(&self) -> Result<SeaTalkClient, String> {
        let config = self.config.read().await.clone();
        if config.app_id.trim().is_empty() || config.app_secret.trim().is_empty() {
            return Err("SeaTalk app_id and app_secret are required".to_string());
        }
        Ok(SeaTalkClient::new(config.app_id, config.app_secret))
    }

    /// Probe SeaTalk Open Platform credentials by requesting an app access token.
    pub async fn test_credentials(app_id: &str, app_secret: &str) -> Result<String, String> {
        if app_id.trim().is_empty() || app_secret.trim().is_empty() {
            return Err("App ID and App Secret are required".to_string());
        }
        let client = SeaTalkClient::new(app_id.trim().to_string(), app_secret.trim().to_string());
        let _token = client.refresh_token().await?;
        Ok("Credentials valid".to_string())
    }

    pub async fn start(&self) -> Result<(), String> {
        {
            let running = self.is_running.read().await;
            if *running {
                return Err("SeaTalk gateway is already running".to_string());
            }
        }

        let config = self.config.read().await.clone();
        if config.app_id.is_empty() || config.app_secret.is_empty() {
            return Err("SeaTalk app_id and app_secret are required".to_string());
        }

        {
            let mut status = self.status.write().await;
            status.status = SeaTalkGatewayStatus::Connecting;
            status.error_message = None;
            status.app_id = Some(config.app_id.clone());
        }

        *self.is_running.write().await = true;

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        *self.shutdown_tx.write().await = Some(shutdown_tx);

        let gateway = self.clone();
        let handle = tokio::spawn(async move {
            let run = AssertUnwindSafe(gateway.run_gateway_loop(shutdown_rx));
            match run.catch_unwind().await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    eprintln!("[SeaTalk] Gateway error: {e}");
                    let mut status = gateway.status.write().await;
                    status.status = SeaTalkGatewayStatus::Error;
                    status.error_message = Some(e);
                }
                Err(panic_payload) => {
                    let msg = panic_message(&panic_payload);
                    eprintln!("[SeaTalk] Gateway task panicked: {msg}");
                    let mut status = gateway.status.write().await;
                    status.status = SeaTalkGatewayStatus::Error;
                    status.error_message = Some(format!("gateway task panicked: {msg}"));
                }
            }
            *gateway.is_running.write().await = false;
        });
        *self.task_handle.write().await = Some(handle);

        Ok(())
    }

    pub async fn shutdown(self) {
        if let Some(tx) = self.shutdown_tx.write().await.take() {
            let _ = tx.send(());
        }
        let mut status = self.status.write().await;
        status.status = SeaTalkGatewayStatus::Disconnected;
    }

    async fn run_gateway_loop(&self, mut shutdown_rx: oneshot::Receiver<()>) -> Result<(), String> {
        let config = self.config.read().await.clone();
        let client = Arc::new(SeaTalkClient::new(
            config.app_id.clone(),
            config.app_secret.clone(),
        ));

        let ctx = HandlerContext {
            inbound_sink: self.inbound_sink.read().await.clone(),
            config: Arc::clone(&self.config),
            client,
            processed_events: Arc::clone(&self.processed_events),
            app_id: config.app_id.clone(),
            cursors: self.cursors.read().await.clone(),
        };

        let mode = config.mode.clone();
        if mode == "webhook" {
            return self.run_webhook_server(ctx, shutdown_rx).await;
        }

        let mut backoff = INITIAL_BACKOFF_MS;
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    println!("[SeaTalk] Gateway shutting down");
                    return Ok(());
                }
                result = async {
                    match AssertUnwindSafe(self.connect_websocket(&ctx))
                        .catch_unwind()
                        .await
                    {
                        Ok(r) => r,
                        Err(panic_payload) => {
                            Err(format!(
                                "WebSocket session panicked: {}",
                                panic_message(&panic_payload)
                            ))
                        }
                    }
                } => {
                    match result {
                        Ok(()) => {
                            backoff = INITIAL_BACKOFF_MS;
                        }
                        Err(e) => {
                            eprintln!("[SeaTalk] WebSocket disconnected: {e}");
                            let mut status = self.status.write().await;
                            status.status = SeaTalkGatewayStatus::Connecting;
                            status.error_message = Some(e);
                        }
                    }
                }
            }

            tokio::select! {
                _ = &mut shutdown_rx => return Ok(()),
                _ = tokio::time::sleep(Duration::from_millis(backoff)) => {}
            }
            backoff = (backoff * 2).min(MAX_BACKOFF_MS);
        }
    }

    async fn connect_websocket(&self, ctx: &HandlerContext) -> Result<(), String> {
        let (ws_stream, _) = connect_async(SEATALK_WS_URL)
            .await
            .map_err(|e| format!("WebSocket connect failed: {e}"))?;
        let (mut write, mut read) = ws_stream.split();

        let cfg = ctx.config.read().await.clone();
        let register = json!({
            "cmd": "register",
            "header": {
                "rid": uuid::Uuid::new_v4().to_string(),
                "app_id": cfg.app_id,
                "app_secret": cfg.app_secret,
            }
        });
        write
            .send(WsMessage::Text(register.to_string().into()))
            .await
            .map_err(|e| format!("register send failed: {e}"))?;

        let mut token = String::new();
        let mut registered = false;
        let mut ping_ms = DEFAULT_PING_INTERVAL_MS;
        let mut stale_ms = STALE_TIMEOUT_MS;
        let mut last_activity = Instant::now();

        loop {
            if last_activity.elapsed() > Duration::from_millis(stale_ms) {
                return Err("WebSocket stale timeout".to_string());
            }

            tokio::select! {
                msg = read.next() => {
                    let Some(msg) = msg else {
                        return Err("WebSocket closed".to_string());
                    };
                    last_activity = Instant::now();
                    let msg = msg.map_err(|e| format!("WebSocket read error: {e}"))?;
                    if !msg.is_text() {
                        continue;
                    }
                    let env: WsEnvelope = serde_json::from_str(msg.to_text().unwrap_or(""))
                        .map_err(|e| format!("invalid ws json: {e}"))?;

                    if !registered {
                        if env.cmd != "register" {
                            if env.cmd == "kick" {
                                return Err(format!("connection kicked: {}", env.message.unwrap_or_default()));
                            }
                            // SeaTalk may send non-register frames before the
                            // register ack; ignore them (official SDK treats
                            // unexpected frames more strictly, but "ok" replies
                            // without a code field are common enough that we
                            // keep waiting for the register response).
                            continue;
                        }
                        // Missing `code` means success — match SeaTalk/OpenClaw:
                        // `(env.code ?? 0) !== 0`.
                        let code = env.code.unwrap_or(0);
                        let reg_token = env
                            .header
                            .as_ref()
                            .and_then(|h| h["token"].as_str())
                            .map(str::to_string);
                        if code != 0 || reg_token.is_none() {
                            return Err(format!(
                                "register rejected: code={code} {} (token={})",
                                env.message.unwrap_or_default(),
                                if reg_token.is_some() { "present" } else { "missing" }
                            ));
                        }
                        token = reg_token.unwrap();
                        registered = true;
                        let settings = env.data.clone().unwrap_or_default();
                        if let Some(interval) = settings["heartbeat_interval"].as_u64() {
                            if interval > 0 {
                                ping_ms = interval * 1000;
                            }
                        }
                        stale_ms = stale_ms.max(ping_ms * 2);
                        let mut status = self.status.write().await;
                        status.status = SeaTalkGatewayStatus::Connected;
                        status.error_message = None;
                        println!("[SeaTalk] WebSocket registered (ping={ping_ms}ms)");
                        continue;
                    }

                    match env.cmd.as_str() {
                        "event" => {
                            let callback_id = env.header.as_ref().and_then(|h| h["callback_id"].as_str()).map(str::to_string);
                            if let Some(data) = env.data.clone() {
                                let preview = data.to_string();
                                let preview = if preview.len() > 500 {
                                    format!(
                                        "{}…",
                                        truncate_utf8_bytes(&preview, 500)
                                    )
                                } else {
                                    preview
                                };
                                println!(
                                    "[SeaTalk] ws event received callback_id={} data={}",
                                    callback_id.as_deref().unwrap_or("-"),
                                    preview
                                );
                                let ctx_clone = ctx.clone();
                                tokio::spawn(async move {
                                    if let Err(e) = handle_callback_event(&ctx_clone, &data).await {
                                        eprintln!("[SeaTalk] event handler failed: {e}");
                                    }
                                });
                            } else {
                                eprintln!("[SeaTalk] ws event missing data (callback_id={:?})", callback_id);
                            }
                            if let Some(cid) = callback_id {
                                let ack = json!({
                                    "cmd": "ack",
                                    "header": {
                                        "rid": uuid::Uuid::new_v4().to_string(),
                                        "token": token,
                                        "callback_id": cid,
                                    }
                                });
                                let _ = write.send(WsMessage::Text(ack.to_string().into())).await;
                            }
                        }
                        "pong" => {}
                        "kick" => {
                            return Err(format!("connection kicked: {}", env.message.unwrap_or_default()));
                        }
                        other => {
                            println!("[SeaTalk] ws cmd={other} code={:?} msg={:?}", env.code, env.message);
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(ping_ms)) => {
                    if registered {
                        let ping = json!({
                            "cmd": "ping",
                            "header": {
                                "rid": uuid::Uuid::new_v4().to_string(),
                                "token": token,
                            }
                        });
                        write
                            .send(WsMessage::Text(ping.to_string().into()))
                            .await
                            .map_err(|e| format!("ping send failed: {e}"))?;
                    }
                }
            }
        }
    }

    async fn run_webhook_server(
        &self,
        _ctx: HandlerContext,
        _shutdown_rx: oneshot::Receiver<()>,
    ) -> Result<(), String> {
        Err("SeaTalk webhook mode is not implemented yet; use websocket mode".to_string())
    }
}

fn check_dm_allowed(cfg: &SeaTalkConfig, employee_code: &str, email: Option<&str>) -> bool {
    match cfg.dm_policy.as_str() {
        "open" => cfg.allow_from.iter().any(|e| e.trim() == "*") || cfg.allow_from.is_empty(),
        _ => is_sender_allowed(employee_code, email, &cfg.allow_from),
    }
}

fn check_group_allowed(
    cfg: &SeaTalkConfig,
    group_id: &str,
    employee_code: &str,
    email: Option<&str>,
) -> FilterResult {
    if cfg.group_policy == "disabled" {
        return FilterResult::Ignore;
    }

    let group_ok = match cfg.group_policy.as_str() {
        "open" => true,
        "allowlist" => {
            if cfg.group_allow_from.is_empty() {
                true
            } else {
                cfg.group_allow_from
                    .iter()
                    .any(|g| g == group_id || g == "*")
            }
        }
        _ => false,
    };

    if !group_ok {
        return FilterResult::ChannelNotConfigured;
    }

    if let Some(group_cfg) = cfg.groups.get(group_id) {
        if !group_cfg.allow {
            return FilterResult::ChannelNotConfigured;
        }
        if !group_cfg.users.is_empty() && !is_sender_allowed(employee_code, email, &group_cfg.users)
        {
            return FilterResult::UserNotAllowed;
        }
    }

    if !cfg.group_sender_allow_from.is_empty()
        && !is_sender_allowed(employee_code, email, &cfg.group_sender_allow_from)
    {
        return FilterResult::UserNotAllowed;
    }

    FilterResult::Allow
}

fn is_sender_allowed(employee_code: &str, email: Option<&str>, allow_from: &[String]) -> bool {
    allow_from.iter().any(|entry| {
        let e = entry.trim();
        e == "*" || e == employee_code || email.is_some_and(|mail| e.eq_ignore_ascii_case(mail))
    })
}

// ==================== Transport driver (core pipeline) ====================

/// SeaTalk conversation ids carry the thread inline, because [`Conversation`]
/// has no thread field and SeaTalk replies must go back to the thread they came
/// from. `binding()` decides whether the thread also separates *sessions* (that
/// is config), while `deliver()` always uses it to address the reply.
const THREAD_SEP: &str = "#t=";

fn encode_conv_id(chat_id: &str, thread_id: Option<&str>) -> String {
    match thread_id {
        Some(t) if !t.is_empty() => format!("{chat_id}{THREAD_SEP}{t}"),
        _ => chat_id.to_string(),
    }
}

fn decode_conv_id(id: &str) -> (&str, Option<&str>) {
    match id.split_once(THREAD_SEP) {
        Some((chat, thread)) => (chat, Some(thread)),
        None => (id, None),
    }
}

fn seatalk_caps() -> crate::driver::ChannelCaps {
    crate::driver::ChannelCaps {
        // One native stream for the turn. Each reply updates it as it arrives;
        // keepalive holds that stream across the gap before the next reply.
        streaming_edit: false,
        // `dispatch_send` has rejected SeaTalk file sends all along; saying so
        // here is what makes the core degrade an attachment into text rather
        // than fail the turn.
        media_upload: false,
        interactive: false,
        threading: crate::driver::Threading::Inline,
        max_chars: 4000,
        // Tools often run longer than the 180s IM default and emit nothing
        // until they return. 600 matches Feishu and WeCom.
        turn_timeout_secs: 600,
    }
}

/// Read `thread_id` from a SeaTalk event payload, trying known field paths in priority order.
fn extract_thread_id(payload: &serde_json::Value) -> Option<&str> {
    let candidates = [
        payload["message"]["thread_id"].as_str(),
        payload["thread_id"].as_str(),
        payload["thread"]["thread_id"].as_str(),
        payload["message"]["thread"]["thread_id"].as_str(),
    ];
    for candidate in candidates {
        if let Some(id) = optional_id(candidate) {
            return Some(id);
        }
    }
    None
}

/// A reply to a new group mention starts a SeaTalk thread by using the root
/// message's ID. Resolve it before session routing so the first turn and later
/// thread messages share the same binding and agent context.
fn reply_thread_id<'a>(event_type: &str, payload: &'a serde_json::Value) -> Option<&'a str> {
    extract_thread_id(payload).or_else(|| {
        if event_type == "new_mentioned_message_received_from_group_chat" {
            optional_id(payload["message"]["message_id"].as_str())
        } else {
            None
        }
    })
}

fn short_thread_id(thread_id: &str) -> String {
    thread_id.trim().chars().take(8).collect()
}

fn build_text_message(content: &str, thread_id: Option<&str>) -> serde_json::Value {
    let mut message = json!({
        "tag": "text",
        "text": { "format": 1, "content": content }
    });
    if let Some(tid) = thread_id {
        message["thread_id"] = json!(tid);
    }
    message
}

/// Normalize a SeaTalk callback event into the shape the core consumes.
///
/// Pure: no config, no network. Policy (allowlists, thread-per-session) stays
/// with the driver and the core, which is the whole point of the split.
pub(crate) fn normalize_event(event: &serde_json::Value) -> Option<crate::driver::InboundMessage> {
    let event_type = event["event_type"].as_str().unwrap_or("");
    let event_id = event["event_id"].as_str().unwrap_or("");
    if event_id.is_empty() {
        return None;
    }
    let payload = &event["event"];

    let (kind, chat_id, sender_val, is_dm) = match event_type {
        "message_from_bot_subscriber" => (
            crate::driver::ConversationKind::Direct,
            sender_identity(payload),
            payload.clone(),
            true,
        ),
        "new_mentioned_message_received_from_group_chat" => {
            let group_id = payload["group_id"]
                .as_str()
                .or_else(|| payload["group"]["group_id"].as_str())
                .unwrap_or("")
                .to_string();
            (
                crate::driver::ConversationKind::Group,
                group_id,
                payload["message"]["sender"].clone(),
                false,
            )
        }
        _ => return None,
    };
    if chat_id.is_empty() {
        return None;
    }

    let message = &payload["message"];
    let employee_code = if is_dm {
        chat_id.clone()
    } else {
        sender_identity(&sender_val)
    };
    if employee_code.is_empty() {
        return None;
    }
    let email = sender_val["email"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let thread_id = reply_thread_id(event_type, payload).map(str::to_string);
    if !is_dm && thread_id.is_none() {
        return None;
    }
    let text = extract_message_text(message);

    Some(crate::driver::InboundMessage {
        conversation: crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind,
            id: encode_conv_id(&chat_id, thread_id.as_deref()),
        },
        sender: crate::driver::ExternalSender {
            display_name: email.clone().unwrap_or_else(|| employee_code.clone()),
            external_id: employee_code,
            email,
        },
        external_message_id: event_id.to_string(),
        text,
        attachments: Vec::new(),
        // Only explicit mention callbacks reach this group path. SeaTalk also
        // sends generic thread callbacks, which we deliberately ignore.
        addressed_to_bot: true,
        quoted_text: None,
        context_prefix: None,
        after_persisted: None,
        reply_context: None,
    })
}

/// SeaTalk as a transport driver.
pub struct SeaTalkDriver {
    app_id: String,
    client: Arc<SeaTalkClient>,
    /// Whether a thread splits the session, mirroring the inline path's config.
    dm_thread_session: bool,
    group_thread_session: bool,
    cursors: Option<Arc<CursorStore>>,
}

impl SeaTalkDriver {
    pub fn new(app_id: String, app_secret: String) -> Self {
        Self {
            client: Arc::new(SeaTalkClient::new(app_id.clone(), app_secret)),
            app_id,
            dm_thread_session: false,
            group_thread_session: false,
            cursors: None,
        }
    }

    fn with_cursors(mut self, cursors: Option<Arc<CursorStore>>) -> Self {
        self.cursors = cursors;
        self
    }

    pub fn with_thread_sessions(mut self, dm: bool, group: bool) -> Self {
        self.dm_thread_session = dm;
        self.group_thread_session = group;
        self
    }
}

#[async_trait::async_trait]
impl crate::driver::ChannelDriver for SeaTalkDriver {
    fn id(&self) -> crate::driver::ChannelId {
        "seatalk"
    }

    fn caps(&self) -> crate::driver::ChannelCaps {
        seatalk_caps()
    }

    fn binding(&self, conversation: &crate::driver::Conversation) -> String {
        let (chat, thread) = decode_conv_id(&conversation.id);
        match conversation.kind {
            crate::driver::ConversationKind::Group => match thread {
                Some(t) if self.group_thread_session => {
                    crate::binding::seatalk_group_thread(&self.app_id, chat, t)
                }
                _ => crate::binding::seatalk_group(&self.app_id, chat),
            },
            _ => match thread {
                Some(t) if self.dm_thread_session => {
                    crate::binding::seatalk_dm_thread(&self.app_id, chat, t)
                }
                _ => crate::binding::seatalk_dm(&self.app_id, chat),
            },
        }
    }

    fn sender_urn(
        &self,
        _conversation: &crate::driver::Conversation,
        sender: &crate::driver::ExternalSender,
    ) -> String {
        crate::binding::urn_seatalk_user(&self.app_id, &sender.external_id)
    }

    fn session_title(
        &self,
        conversation: &crate::driver::Conversation,
        sender: &crate::driver::ExternalSender,
    ) -> String {
        let (chat, thread) = decode_conv_id(&conversation.id);
        match conversation.kind {
            crate::driver::ConversationKind::Group => {
                if let Some(t) = thread {
                    format!("SeaTalk thread: {chat} · {}", short_thread_id(t))
                } else {
                    format!("SeaTalk group: {chat}")
                }
            }
            _ => format!(
                "SeaTalk DM: {}",
                if sender.display_name.is_empty() {
                    chat
                } else {
                    sender.display_name.as_str()
                }
            ),
        }
    }

    fn conversation_context(&self, conversation: &crate::driver::Conversation) -> Option<String> {
        // Message deep links are documented for group chats only. The full
        // thread ID already routes replies; the short session title is UI only.
        if conversation.kind != crate::driver::ConversationKind::Group {
            return None;
        }
        let (group_id, thread_id) = decode_conv_id(&conversation.id);
        let group_id = optional_id(Some(group_id))?;
        let thread_id = optional_id(thread_id)?;
        Some(
            json!({
                "channel": "seatalk",
                "group_id": group_id,
                "thread_id": thread_id,
                // A thread's ID is its root message's ID, not the current reply.
                "seatalk_thread_url": format!(
                    "https://link.seatalk.io/message/open?message_id={}",
                    urlencoding::encode(thread_id)
                )
            })
            .to_string(),
        )
    }

    fn append_during_turn(&self) -> bool {
        true
    }

    async fn prepare_buffered_reply(
        &self,
        to: &crate::driver::Conversation,
        _reply_context: Option<&str>,
    ) -> Result<Option<Box<dyn crate::driver::BufferedReply>>, crate::driver::DriverError> {
        Ok(stream::SeaTalkBufferedReply::start(
            self.client.clone(),
            to.clone(),
            &self.app_id,
            self.cursors.clone(),
        )
        .await
        .map(|reply| Box::new(reply) as Box<dyn crate::driver::BufferedReply>))
    }

    async fn deliver(
        &self,
        to: &crate::driver::Conversation,
        _reply_context: Option<&str>,
        msg: &crate::driver::OutboundMessage,
    ) -> Result<crate::driver::DeliveryId, crate::driver::DriverError> {
        let (chat, thread) = decode_conv_id(&to.id);
        let text = if msg.text.trim().is_empty() {
            return Ok(crate::driver::DeliveryId(to.id.clone()));
        } else {
            msg.text.as_str()
        };
        let group = matches!(to.kind, crate::driver::ConversationKind::Group);
        let ids = match to.kind {
            crate::driver::ConversationKind::Group => {
                self.client.send_group_text(chat, text, thread).await
            }
            _ => self.client.send_single_text(chat, text, thread).await,
        };
        let ids = ids.map_err(crate::driver::DriverError::Transport)?;
        if let (Some(store), Some(thread_id)) = (self.cursors.as_ref(), thread) {
            let key = cursor::thread_key(
                &self.app_id,
                if group { "group" } else { "dm" },
                chat,
                thread_id,
            );
            for id in &ids {
                remember_sent_reply(&self.client, store, &key, id).await;
            }
        }
        Ok(crate::driver::DeliveryId(to.id.clone()))
    }
}

/// Attach the current image, the quoted message, and unread thread history.
///
/// History and quote lookups happen before the core sees the message. A
/// history failure leaves the mention itself intact and does not move the
/// cursor. A quote failure still fails the turn, matching the previous
/// contract: the user pointed at one message and we could not read it.
async fn enrich_inbound(
    ctx: &HandlerContext,
    payload: &serde_json::Value,
    inbound: &mut crate::driver::InboundMessage,
) {
    let message = &payload["message"];
    attach_current_images(ctx, message, inbound);

    let quoted_id = optional_id(message["quoted_message_id"].as_str()).map(str::to_string);
    if let Some(quoted_id) = quoted_id.as_deref() {
        match resolve_quote(&ctx.client, quoted_id).await {
            Ok((text, attachments)) => {
                inbound.quoted_text = Some(crate::driver::QuotedText::Ready(text));
                inbound.attachments.extend(attachments);
            }
            Err(error) => {
                inbound.quoted_text = Some(crate::driver::QuotedText::Deferred(Arc::new(
                    FailedQuoteFetch(format!(
                        "无法读取 SeaTalk 引用消息，请直接发送原文。{error}"
                    )),
                )));
            }
        }
    }

    let Some(store) = ctx.cursors.clone() else {
        return;
    };
    let (chat_id, thread_id) = decode_conv_id(&inbound.conversation.id);
    let Some(thread_id) = thread_id else {
        return;
    };
    let current_id = optional_id(message["message_id"].as_str()).unwrap_or("");
    if current_id.is_empty() {
        return;
    }
    let kind = match inbound.conversation.kind {
        crate::driver::ConversationKind::Group => "group",
        _ => "dm",
    };
    let key = cursor::thread_key(&ctx.app_id, kind, chat_id, thread_id);
    let guard = store.lock_thread(&key).await;
    let cursor = store.get(&key).await;
    let group = kind == "group";
    match load_unread_history(
        &ctx.client,
        group,
        chat_id,
        thread_id,
        current_id,
        quoted_id.as_deref(),
        cursor.as_ref(),
    )
    .await
    {
        Ok(history) => {
            let mut included = history.unread;
            let mut image_failures = 0usize;
            for message in &mut included {
                if message.images.is_empty() {
                    continue;
                }
                let mut results = Vec::with_capacity(message.images.len());
                for image in &message.images {
                    match ctx.client.download_media(&image.url).await {
                        Ok(downloaded) => results.push(Ok(downloaded)),
                        Err(error) => {
                            image_failures += 1;
                            eprintln!(
                                "[SeaTalk] thread image {} skipped: {error}",
                                message.message_id
                            );
                            results.push(Err(error));
                        }
                    }
                }
                inbound
                    .attachments
                    .extend(apply_history_image_downloads(message, results));
            }
            // A bare @ is empty once the leading mention is removed. Leaving it
            // in the prefix is what made the next bare @ look like new context.
            drop_blank_history(&mut included);
            if let Some(prefix) = cursor::format_thread_history(&included) {
                inbound.context_prefix = Some(prefix);
            }
            let current_sent = json_sent_time(message).or(history.current_sent_time);
            if let Some(mark) = cursor::next_read_mark(current_id, current_sent, &included) {
                println!(
                    "[SeaTalk] thread history thread_id={thread_id} unread={} images_skipped={image_failures}",
                    included.len()
                );
                inbound.after_persisted = Some(Arc::new(AdvanceCursor {
                    store,
                    key,
                    sent_time: mark.sent_time,
                    message_ids: mark.message_ids,
                    guard: tokio::sync::Mutex::new(Some(guard)),
                }));
            }
        }
        Err(error) => {
            eprintln!("[SeaTalk] thread history unavailable, continuing without it: {error}");
        }
    }
}

struct ThreadHistory {
    unread: Vec<cursor::HistoryMessage>,
    current_sent_time: Option<i64>,
}

async fn load_unread_history(
    client: &SeaTalkClient,
    group: bool,
    chat_id: &str,
    thread_id: &str,
    current_id: &str,
    quoted_id: Option<&str>,
    cursor: Option<&cursor::StoredCursor>,
) -> Result<ThreadHistory, String> {
    let mut exclude = std::collections::HashSet::new();
    exclude.insert(current_id);
    if let Some(quoted_id) = quoted_id {
        exclude.insert(quoted_id);
    }
    let mut fetched = Vec::new();
    let mut current_sent_time = None;
    let mut page_cursor: Option<String> = None;
    for _ in 0..cursor::MAX_THREAD_PAGES {
        let page = client
            .get_thread_page(group, chat_id, thread_id, page_cursor.as_deref())
            .await?;
        let messages = page["thread_messages"].as_array();
        let parsed: Vec<cursor::HistoryMessage> = messages
            .map(|items| items.iter().filter_map(parse_history_message).collect())
            .unwrap_or_default();
        if current_sent_time.is_none() {
            current_sent_time = parsed
                .iter()
                .find(|message| message.message_id == current_id)
                .map(|message| message.sent_time)
                .filter(|sent_time| *sent_time > 0);
        }
        fetched.extend(parsed);
        match optional_id(page["next_cursor"].as_str()) {
            Some(next) => page_cursor = Some(next.to_string()),
            None => break,
        }
    }
    let unread = cursor::select_unread(&fetched, cursor, &exclude, cursor::MAX_UNREAD_MESSAGES);
    Ok(ThreadHistory {
        unread,
        current_sent_time,
    })
}

async fn resolve_quote(
    client: &SeaTalkClient,
    message_id: &str,
) -> Result<(String, Vec<crate::driver::InboundAttachment>), String> {
    let message = client.get_message(message_id).await?;
    // get_message returns message fields at the top level (`message` there is
    // the API error string). The parser does not unwrap a callback envelope.
    quote_message(client, message_id, &message).await
}

async fn quote_message(
    client: &SeaTalkClient,
    message_id: &str,
    message: &serde_json::Value,
) -> Result<(String, Vec<crate::driver::InboundAttachment>), String> {
    // Keep mentions in the original quote: they are context, not an address
    // to this bot.
    let parsed = media::parse_message(message);
    match parsed.tag.as_str() {
        "text" => {
            if parsed.text.trim().is_empty() {
                return Err("引用消息没有可读取的文字；请直接发送需要处理的文字。".into());
            }
            Ok((parsed.text, Vec::new()))
        }
        "image" => {
            let url = image_url(message).ok_or_else(|| "引用的图片没有可下载的地址".to_string())?;
            let (bytes, mime) = client.download_media(url).await?;
            let filename = image_filename(message_id);
            Ok((
                format!("[image: {filename}]"),
                vec![ready_image(filename, bytes, mime)],
            ))
        }
        "media_text" => quote_media_text(client, message_id, &parsed).await,
        _ => Err("引用的消息不是文本；请直接发送需要处理的文字。".into()),
    }
}

async fn quote_media_text(
    client: &SeaTalkClient,
    message_id: &str,
    parsed: &media::ParsedMessage,
) -> Result<(String, Vec<crate::driver::InboundAttachment>), String> {
    let caption = if parsed.text.trim().is_empty() {
        ""
    } else {
        parsed.text.as_str()
    };
    let body = media::media_text_body(caption, message_id, parsed);
    if body.trim().is_empty() {
        return Err("引用的消息没有可读取的内容；请直接发送需要处理的文字。".into());
    }
    let planned: Vec<(usize, String)> = parsed
        .images()
        .map(|image| (image.index, image.url.clone()))
        .collect();
    let mut attachments = Vec::with_capacity(planned.len());
    for (index, url) in planned {
        // One failed image fails the quote. A partial caption would answer
        // without the message the user pointed at.
        let (bytes, mime) = client.download_media(&url).await?;
        attachments.push(ready_image(
            media::media_image_filename(message_id, index),
            bytes,
            mime,
        ));
    }
    Ok((body, attachments))
}

fn parse_history_message(value: &serde_json::Value) -> Option<cursor::HistoryMessage> {
    let message_id = optional_id(value["message_id"].as_str())?.to_string();
    let sent_time = value["message_sent_time"]
        .as_i64()
        .or_else(|| value["message_sent_time"].as_u64().map(|n| n as i64))
        .unwrap_or(0);
    let sender = history_sender(&value["sender"]);
    let (body, images, standalone_image) = history_body(value, &message_id);
    Some(cursor::HistoryMessage {
        message_id,
        sent_time,
        sender,
        body,
        images,
        standalone_image,
    })
}

fn history_sender(sender: &serde_json::Value) -> String {
    if let Some(email) = optional_id(sender["email"].as_str()) {
        return email.to_string();
    }
    if let Some(code) = optional_id(sender["employee_code"].as_str()) {
        return code.to_string();
    }
    if sender["sender_type"].as_i64() == Some(2) {
        return "bot".to_string();
    }
    optional_id(sender["seatalk_id"].as_str())
        .unwrap_or("unknown")
        .to_string()
}

fn history_body(
    message: &serde_json::Value,
    message_id: &str,
) -> (String, Vec<cursor::HistoryImage>, bool) {
    let parsed = media::parse_message(message);
    match parsed.tag.as_str() {
        "image" => {
            let name = image_filename(message_id);
            let images = image_url(message)
                .map(|url| cursor::HistoryImage {
                    url: url.to_string(),
                    name: name.clone(),
                })
                .into_iter()
                .collect();
            (format!("[image: {name}]"), images, true)
        }
        "media_text" => {
            let caption = strip_leading_mentions(&parsed.text);
            let body = media::media_text_body(&caption, message_id, &parsed);
            let images = parsed
                .images()
                .map(|image| cursor::HistoryImage {
                    url: image.url.clone(),
                    name: media::media_image_filename(message_id, image.index),
                })
                .collect();
            (body, images, false)
        }
        "file" => {
            let name = optional_id(message["file"]["filename"].as_str()).unwrap_or("file");
            (format!("[file: {name}]"), Vec::new(), false)
        }
        "video" => ("[video]".to_string(), Vec::new(), false),
        "text" | "" => (strip_leading_mentions(&parsed.text), Vec::new(), false),
        tag => (format!("[{tag}]"), Vec::new(), false),
    }
}

fn drop_blank_history(messages: &mut Vec<cursor::HistoryMessage>) {
    messages.retain(|message| !message.body.trim().is_empty());
}

fn json_sent_time(value: &serde_json::Value) -> Option<i64> {
    let sent = &value["message_sent_time"];
    sent.as_i64().or_else(|| sent.as_u64().map(|n| n as i64))
}

/// Hosts `download_media` will contact. Anything else is refused before the
/// request, and the bot token is only sent here.
fn seatalk_media_host(url: &str) -> bool {
    let Some(host) = url
        .split_once("://")
        .and_then(|(_, rest)| rest.split(['/', '?', '#']).next())
    else {
        return false;
    };
    let host = host.split(':').next().unwrap_or(host);
    host == "seatalk.io"
        || host.ends_with(".seatalk.io")
        || host == "haiserve.com"
        || host.ends_with(".haiserve.com")
}

fn image_url(message: &serde_json::Value) -> Option<&str> {
    let url = optional_id(message["image"]["content"].as_str())?;
    if url.starts_with("https://") || url.starts_with("http://") {
        Some(url)
    } else {
        None
    }
}

fn image_filename(message_id: &str) -> String {
    let id: String = message_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();
    let id = if id.is_empty() { "image" } else { &id };
    format!("image-{id}.jpg")
}

fn deferred_image(
    client: Arc<SeaTalkClient>,
    url: &str,
    filename: &str,
) -> crate::driver::InboundAttachment {
    crate::driver::InboundAttachment {
        filename: filename.to_string(),
        mime: String::new(),
        size_hint: None,
        source: crate::driver::AttachmentSource::Deferred(Arc::new(SeaTalkImageFetch {
            client,
            url: url.to_string(),
        })),
    }
}

fn ready_image(
    filename: String,
    bytes: Vec<u8>,
    content_type: String,
) -> crate::driver::InboundAttachment {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let mime = if mime.is_empty() || mime == "application/octet-stream" {
        String::new()
    } else {
        mime
    };
    crate::driver::InboundAttachment {
        filename,
        mime,
        size_hint: Some(bytes.len()),
        source: crate::driver::AttachmentSource::Ready(bytes),
    }
}

async fn handle_callback_event(
    ctx: &HandlerContext,
    event: &serde_json::Value,
) -> Result<(), String> {
    let event_id = event["event_id"].as_str().unwrap_or("").to_string();
    let event_type = event["event_type"].as_str().unwrap_or("").to_string();
    if event_id.is_empty() {
        eprintln!(
            "[SeaTalk] dropping event without event_id type={} keys={:?}",
            event_type,
            event
                .as_object()
                .map(|o| o.keys().cloned().collect::<Vec<_>>())
        );
        return Ok(());
    }
    // The explicit-mention callback also covers mentions inside threads and
    // includes their thread_id. Generic follower callbacks must not start a
    // turn, show Thinking, or send a policy rejection. Ignore them before
    // dedup too, so they cannot consume the explicit mention's callback ID.
    if event_type == "new_message_received_from_thread" {
        println!("[SeaTalk] ignoring thread follower event_id={event_id}; explicit @ required");
        return Ok(());
    }
    {
        let mut tracker = ctx.processed_events.write().await;
        if tracker.is_duplicate(&event_id) {
            println!("[SeaTalk] duplicate event_id={event_id}, skip");
            return Ok(());
        }
    }

    println!("[SeaTalk] handle event_id={event_id} type={event_type}");

    // Lifecycle events never open a session; everything else is a message and
    // belongs to the core (dedup, routing, identity, commands, writing, turn).
    // Only the two addressed message types go further. Everything else — lifecycle,
    // and anything SeaTalk adds later — returns here: the old `match` had an
    // `other =>` arm, and without it an unknown event fell into the *group*
    // allowlist check, where a missing `group_id` meant firing a rejection at
    // an empty chat id.
    match event_type.as_str() {
        "message_from_bot_subscriber" | "new_mentioned_message_received_from_group_chat" => {}
        "bot_added_to_group_chat" | "bot_removed_from_group_chat" | "new_bot_subscriber" => {
            println!("[SeaTalk] lifecycle event type={event_type} (ignored)");
            return Ok(());
        }
        other => {
            println!("[SeaTalk] unhandled event_type={other}");
            return Ok(());
        }
    }

    let Some(sink) = ctx.inbound_sink.clone() else {
        eprintln!("[SeaTalk] no core pipeline wired; dropping event_id={event_id}");
        return Ok(());
    };

    // The allowlist stays here, not in the core: it is per-channel config and
    // the core has no policy layer. Losing it with the inline handlers would
    // have quietly opened the bot to everyone.
    let cfg = ctx.config.read().await.clone();
    let payload = &event["event"];
    let allowed = if event_type == "message_from_bot_subscriber" {
        let code = sender_identity(payload);
        check_dm_allowed(&cfg, &code, payload["email"].as_str())
    } else {
        let group_id = payload["group_id"]
            .as_str()
            .or_else(|| payload["group"]["group_id"].as_str())
            .unwrap_or("");
        let sender = &payload["message"]["sender"];
        let code = sender_identity(sender);
        match check_group_allowed(&cfg, group_id, &code, sender["email"].as_str()) {
            FilterResult::Allow => true,
            FilterResult::UserNotAllowed => {
                if let Some(thread_id) = reply_thread_id(&event_type, payload) {
                    let _ = ctx
                        .client
                        .send_group_text(
                            group_id,
                            "Sorry, you are not authorized to use this bot.",
                            Some(thread_id),
                        )
                        .await;
                }
                false
            }
            _ => false,
        }
    };
    if !allowed {
        println!("[SeaTalk] event_id={event_id} blocked by policy");
        return Ok(());
    }

    match normalize_event(event) {
        Some(mut inbound) => {
            enrich_inbound(ctx, payload, &mut inbound).await;
            let (chat, thread) = decode_conv_id(&inbound.conversation.id);
            let route_scope = if thread.is_some() { "thread" } else { "group" };
            let (tag, text_len, images, parse_issues) =
                inbound_content_stats(&event["event"]["message"]);
            println!("{}", content_log_line(&tag, text_len, images, parse_issues));
            if tag == "media_text" && text_len == 0 && images == 0 {
                println!("{}", empty_media_text_log(&event_id));
            }
            println!(
                "[SeaTalk] seatalk inbound normalized event_type={event_type} event_id={event_id} group_id={chat} thread_id={} route_scope={route_scope}",
                thread.unwrap_or("-")
            );
            sink.accept(inbound).await;
            Ok(())
        }
        None => {
            println!("[SeaTalk] event carried nothing actionable; ignoring");
            Ok(())
        }
    }
}

/// Prefer employee_code; fall back to seatalk_id when SeaTalk omits the former.
fn sender_identity(sender: &serde_json::Value) -> String {
    sender["employee_code"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| sender["seatalk_id"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("")
        .to_string()
}

fn optional_id(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn extract_message_text(message: &serde_json::Value) -> String {
    let parsed = media::parse_message(message);
    if parsed.tag == "media_text" {
        let message_id = optional_id(message["message_id"].as_str()).unwrap_or("");
        let caption = strip_leading_mentions(&parsed.text);
        return media::media_text_body(&caption, message_id, &parsed);
    }
    let text = strip_leading_mentions(&parsed.text);
    if !text.is_empty() {
        return text;
    }
    // A standalone image has no caption. A placeholder keeps the core from
    // dropping it as an empty message before the bytes are attached.
    // `media_text` uses named markers from `media_text_body` instead.
    if parsed.tag == "image" {
        "[image]".to_string()
    } else {
        String::new()
    }
}

fn attach_current_images(
    ctx: &HandlerContext,
    message: &serde_json::Value,
    inbound: &mut crate::driver::InboundMessage,
) {
    let parsed = media::parse_message(message);
    if parsed.tag == "media_text" {
        let message_id = optional_id(message["message_id"].as_str()).unwrap_or("");
        for image in parsed.images() {
            inbound.attachments.push(deferred_image(
                ctx.client.clone(),
                &image.url,
                &media::media_image_filename(message_id, image.index),
            ));
        }
        return;
    }
    if let Some(url) = image_url(message) {
        inbound
            .attachments
            .push(deferred_image(ctx.client.clone(), url, "image.jpg"));
    }
}

/// Download results for one history message. A standalone image still replaces
/// its body on failure. `media_text` keeps the caption and every successful
/// marker, and rewrites only the image that failed.
fn apply_history_image_downloads(
    message: &mut cursor::HistoryMessage,
    results: Vec<Result<(Vec<u8>, String), String>>,
) -> Vec<crate::driver::InboundAttachment> {
    let mut attachments = Vec::new();
    let mut failed = Vec::new();
    let mut results = results.into_iter();
    for image in &message.images {
        match results.next() {
            Some(Ok((bytes, mime))) => {
                attachments.push(ready_image(image.name.clone(), bytes, mime));
            }
            _ => failed.push(image.name.clone()),
        }
    }
    if message.standalone_image {
        if failed.is_empty() {
            if let Some(image) = message.images.first() {
                message.body = format!("[image: {}]", image.name);
            }
        } else {
            message.body = "[image]".to_string();
        }
    } else {
        for name in failed {
            let marker = format!("[image: {name}]");
            message.body = message.body.replacen(&marker, "[image unavailable]", 1);
        }
    }
    attachments
}

fn inbound_content_stats(message: &serde_json::Value) -> (String, usize, usize, usize) {
    let parsed = media::parse_message(message);
    let text_len = extract_message_text(message).chars().count();
    let images = if parsed.tag == "image" {
        usize::from(image_url(message).is_some())
    } else {
        parsed.image_count()
    };
    let parse_issues = parsed.issue_count();
    (parsed.tag, text_len, images, parse_issues)
}

fn content_log_line(tag: &str, text_len: usize, images: usize, parse_issues: usize) -> String {
    let tag = if tag.is_empty() { "-" } else { tag };
    format!(
        "[SeaTalk] inbound content tag={tag} text_len={text_len} images={images} parse_issues={parse_issues}"
    )
}

fn empty_media_text_log(event_id: &str) -> String {
    format!("[SeaTalk] media_text has no readable content event_id={event_id}")
}

/// Remove leading `@BotName` / `@all` tokens that SeaTalk includes in plain_text
/// for group mention events, so the agent sees the user's question only.
fn strip_leading_mentions(text: &str) -> String {
    let mut rest = text.trim_start();
    while let Some(stripped) = rest.strip_prefix('@') {
        let end = stripped
            .find(|c: char| c.is_whitespace())
            .unwrap_or(stripped.len());
        if end == 0 {
            break;
        }
        rest = stripped[end..].trim_start();
    }
    rest.trim().to_string()
}

/// Largest index `<= index` that still sits on a UTF-8 character boundary.
fn floor_char_boundary(text: &str, index: usize) -> usize {
    if index >= text.len() {
        return text.len();
    }
    let mut i = index;
    while i > 0 && !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Truncate to at most `max_bytes` without splitting a character.
fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        text
    } else {
        &text[..floor_char_boundary(text, max_bytes)]
    }
}

/// Split SeaTalk outbound text into chunks of at most `limit` bytes, preferring
/// to break after a `\n` inside the window.
///
/// `TEXT_CHUNK_LIMIT` is a byte cap and 4000 is not a multiple of 3, so a naive
/// `&text[start..start + limit]` lands mid-character on CJK (3 bytes) or emoji
/// (4 bytes) and panics — which used to kill the gateway task and drop the
/// whole reply. Every cut must back off to a character boundary.
fn chunk_text(text: &str, limit: usize) -> Vec<String> {
    if text.len() <= limit {
        return vec![text.to_string()];
    }

    let mut chunks = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let remaining = text.len() - start;
        if remaining <= limit {
            chunks.push(text[start..].to_string());
            break;
        }

        let hard_end = floor_char_boundary(text, start + limit);
        if hard_end <= start {
            // A single character is wider than the limit; emit it alone rather
            // than looping forever.
            let ch_end = text[start..]
                .chars()
                .next()
                .map(|c| start + c.len_utf8())
                .unwrap_or(text.len());
            chunks.push(text[start..ch_end].to_string());
            start = ch_end;
            continue;
        }

        let split_at = text[start..hard_end]
            .rfind('\n')
            .map(|i| start + i + 1)
            .filter(|&i| i > start)
            .unwrap_or(hard_end);
        chunks.push(text[start..split_at].to_string());
        start = split_at;
    }
    chunks
}

fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

impl Clone for SeaTalkGateway {
    fn clone(&self) -> Self {
        Self {
            config: Arc::clone(&self.config),
            agent: Arc::clone(&self.agent),
            store: Arc::clone(&self.store),
            team_id: self.team_id.clone(),
            primary_agent_actor_id: self.primary_agent_actor_id.clone(),
            agent_owner_actor_ids: self.agent_owner_actor_ids.clone(),
            shutdown_tx: Arc::clone(&self.shutdown_tx),
            status: Arc::clone(&self.status),
            is_running: Arc::clone(&self.is_running),
            task_handle: Arc::clone(&self.task_handle),
            processed_events: Arc::clone(&self.processed_events),
            inbound_sink: Arc::clone(&self.inbound_sink),
            cursors: Arc::clone(&self.cursors),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::ChannelDriver;
    use crate::seatalk_config::SeaTalkConfig;

    fn group_event(
        event_type: &str,
        event_id: &str,
        group_id: &str,
        text: &str,
        thread_fields: serde_json::Value,
    ) -> serde_json::Value {
        let mut payload = json!({
            "group_id": group_id,
            "message": {
                "tag": "text",
                "text": { "plain_text": text, "content": text },
                "sender": { "employee_code": "e1", "email": "a@b.com" }
            }
        });
        if let Some(obj) = thread_fields.as_object() {
            for (k, v) in obj {
                if k.starts_with("message.") {
                    let path: Vec<&str> = k.strip_prefix("message.").unwrap().split('.').collect();
                    let mut target = &mut payload["message"];
                    for part in &path[..path.len() - 1] {
                        if target.get(*part).is_none() {
                            target[*part] = json!({});
                        }
                        target = &mut target[*part];
                    }
                    target[path[path.len() - 1]] = v.clone();
                } else if k.starts_with("thread.") {
                    let path: Vec<&str> = k.strip_prefix("thread.").unwrap().split('.').collect();
                    if payload.get("thread").is_none() {
                        payload["thread"] = json!({});
                    }
                    let mut target = &mut payload["thread"];
                    for part in &path[..path.len() - 1] {
                        if target.get(*part).is_none() {
                            target[*part] = json!({});
                        }
                        target = &mut target[*part];
                    }
                    target[path[path.len() - 1]] = v.clone();
                } else {
                    payload[k] = v.clone();
                }
            }
        }
        json!({
            "event_type": event_type,
            "event_id": event_id,
            "event": payload
        })
    }

    fn dm_event(event_id: &str, employee_code: &str, text: &str) -> serde_json::Value {
        json!({
            "event_type": "message_from_bot_subscriber",
            "event_id": event_id,
            "event": {
                "employee_code": employee_code,
                "email": "user@example.com",
                "message": {
                    "tag": "text",
                    "text": { "plain_text": text, "content": text }
                }
            }
        })
    }

    #[test]
    fn extract_thread_id_from_message_field() {
        let payload = json!({ "message": { "thread_id": "t1" } });
        assert_eq!(extract_thread_id(&payload), Some("t1"));
    }

    #[test]
    fn extract_thread_id_from_event_level() {
        let payload = json!({ "thread_id": "t2" });
        assert_eq!(extract_thread_id(&payload), Some("t2"));
    }

    #[test]
    fn extract_thread_id_from_thread_object() {
        let payload = json!({ "thread": { "thread_id": "t3" } });
        assert_eq!(extract_thread_id(&payload), Some("t3"));
    }

    #[test]
    fn extract_thread_id_from_message_thread_object() {
        let payload = json!({ "message": { "thread": { "thread_id": "t4" } } });
        assert_eq!(extract_thread_id(&payload), Some("t4"));
    }

    #[test]
    fn extract_thread_id_rejects_empty_and_whitespace() {
        assert_eq!(
            extract_thread_id(&json!({ "message": { "thread_id": "" } })),
            None
        );
        assert_eq!(
            extract_thread_id(&json!({ "message": { "thread_id": "   " } })),
            None
        );
    }

    #[test]
    fn extract_thread_id_rejects_non_string() {
        assert_eq!(
            extract_thread_id(&json!({ "message": { "thread_id": 123 } })),
            None
        );
    }

    #[test]
    fn extract_thread_id_missing_returns_none() {
        assert_eq!(extract_thread_id(&json!({ "message": {} })), None);
    }

    #[test]
    fn extract_thread_id_prefers_message_over_event_level() {
        let payload = json!({
            "message": { "thread_id": "from_message" },
            "thread_id": "from_event"
        });
        assert_eq!(extract_thread_id(&payload), Some("from_message"));
    }

    #[test]
    fn normalize_group_mention_starts_thread_on_message_id() {
        let event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev1",
            "g1",
            "@Bot hello",
            json!({ "message.message_id": "root-message" }),
        );
        let msg = normalize_event(&event).unwrap();
        assert_eq!(msg.conversation.id, "g1#t=root-message");
        // The callback event ID remains the dedup key; it is not a thread ID.
        assert_eq!(msg.external_message_id, "ev1");
        assert_eq!(msg.text, "hello");
        let (group, thread) = decode_conv_id(&msg.conversation.id);
        assert_eq!(group, "g1");
        assert_eq!(
            build_text_message("reply", thread)["thread_id"],
            "root-message"
        );
    }

    #[test]
    fn normalize_group_mention_missing_message_id_fails_closed() {
        for message_id in [json!(null), json!(""), json!("   "), json!(123)] {
            let event = group_event(
                "new_mentioned_message_received_from_group_chat",
                "ev1",
                "g1",
                "@Bot hello",
                json!({
                    "message.message_id": message_id,
                    "message.quoted_message_id": "quoted-message"
                }),
            );
            assert!(normalize_event(&event).is_none());
        }
        let event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev1",
            "g1",
            "@Bot hello",
            json!({}),
        );
        assert!(normalize_event(&event).is_none());
    }

    #[test]
    fn normalize_group_mention_empty_thread_id_uses_message_id() {
        let event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev1",
            "g1",
            "@Bot",
            json!({ "message.message_id": " root-message ", "message.thread_id": "  " }),
        );
        let msg = normalize_event(&event).unwrap();
        assert_eq!(msg.conversation.id, "g1#t=root-message");
        assert_eq!(msg.text, "");
    }

    #[test]
    fn normalize_image_mention_keeps_a_placeholder() {
        let mut event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev-img",
            "g1",
            "",
            json!({ "message.message_id": "img-1", "message.thread_id": "t1" }),
        );
        event["event"]["message"]["tag"] = json!("image");
        event["event"]["message"]["text"] = json!({});
        event["event"]["message"]["image"] = json!({ "content": "https://cdn.example/a.png" });
        let msg = normalize_event(&event).unwrap();
        assert_eq!(msg.text, "[image]");
        assert!(
            msg.attachments.is_empty(),
            "bytes are attached after normalize"
        );
        assert_eq!(
            image_url(&event["event"]["message"]),
            Some("https://cdn.example/a.png")
        );
    }

    #[test]
    fn media_token_stays_on_seatalk_hosts() {
        assert!(seatalk_media_host(
            "https://openapi.seatalk.io/messaging/v2/file/a"
        ));
        assert!(seatalk_media_host("https://cdn.haiserve.com/a.png"));
        assert!(!seatalk_media_host("https://cdn.example/a.png"));
        assert!(!seatalk_media_host("https://notseatalk.io/a.png"));
    }

    #[test]
    fn sent_text_id_accepts_either_field_name() {
        assert_eq!(
            sent_message_id(&json!({ "message_id": "plain-1" })).as_deref(),
            Some("plain-1")
        );
        assert_eq!(
            sent_message_id(&json!({ "msg_id": "stream-1" })).as_deref(),
            Some("stream-1")
        );
        assert_eq!(
            sent_message_id(&json!({ "message_id": "plain-1", "msg_id": "stream-1" })).as_deref(),
            Some("plain-1")
        );
        assert_eq!(sent_message_id(&json!({ "code": 0 })), None);
    }

    #[tokio::test]
    async fn download_media_refuses_other_hosts() {
        let client = SeaTalkClient::new("app".into(), "secret".into());
        for url in [
            "https://cdn.example/a.png",
            "http://127.0.0.1/latest/meta-data",
            "https://notseatalk.io/a.png",
        ] {
            let err = client.download_media(url).await.unwrap_err();
            assert!(
                err.contains("not on a seatalk host"),
                "{url} returned {err}"
            );
        }
    }

    #[test]
    fn history_image_keeps_its_download_url() {
        let parsed = parse_history_message(&json!({
            "message_id": "img 1",
            "message_sent_time": 20,
            "sender": { "email": "a@b.com" },
            "tag": "image",
            "image": { "content": "https://cdn.example/a.png" }
        }))
        .unwrap();
        assert_eq!(parsed.sender, "a@b.com");
        assert!(parsed.standalone_image);
        assert_eq!(parsed.images.len(), 1);
        assert_eq!(parsed.images[0].url, "https://cdn.example/a.png");
        assert_eq!(parsed.images[0].name, "image-img1.jpg");
        assert!(parsed.body.starts_with("[image:"));
    }

    #[test]
    fn a_bare_mention_in_history_is_not_context() {
        let bare = parse_history_message(&json!({
            "message_id": "m1",
            "message_sent_time": 20,
            "sender": { "email": "a@b.com" },
            "tag": "text",
            "text": { "plain_text": "@牛来" }
        }))
        .unwrap();
        assert_eq!(bare.body, "");

        let question = parse_history_message(&json!({
            "message_id": "m2",
            "message_sent_time": 21,
            "sender": { "email": "a@b.com" },
            "tag": "text",
            "text": { "plain_text": "@牛来 图里有什么" }
        }))
        .unwrap();
        assert_eq!(question.body, "图里有什么");

        let mut included = vec![bare, question];
        drop_blank_history(&mut included);
        let text = cursor::format_thread_history(&included).unwrap();
        assert_eq!(
            text,
            "[Thread history]\na@b.com: 图里有什么\n[End thread history]"
        );

        let mut only_bare = vec![parse_history_message(&json!({
            "message_id": "m3",
            "message_sent_time": 22,
            "sender": { "email": "a@b.com" },
            "tag": "text",
            "text": { "plain_text": "@牛来 @all" }
        }))
        .unwrap()];
        drop_blank_history(&mut only_bare);
        assert!(cursor::format_thread_history(&only_bare).is_none());
    }

    #[test]
    fn normalize_group_mention_with_thread() {
        let event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev2",
            "g1",
            "@Bot hi thread",
            json!({ "message.message_id": "reply-message", "message.thread_id": "t1" }),
        );
        let msg = normalize_event(&event).unwrap();
        assert_eq!(msg.conversation.id, "g1#t=t1");
    }

    #[test]
    fn group_conversation_context_preserves_full_root_id_and_link() {
        let root = "synthetic-complete-thread-root-message-id";
        let event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "callback-event-not-a-message",
            "g1",
            "@Bot thread link?",
            json!({ "message.message_id": "current-reply", "message.thread_id": root }),
        );
        let msg = normalize_event(&event).unwrap();
        // Metadata is present even without history enrichment or cursor access,
        // and independent of whether threads get their own agent sessions.
        for split_threads in [false, true] {
            let driver = SeaTalkDriver::new("app001".into(), "secret".into())
                .with_thread_sessions(false, split_threads);
            let context: serde_json::Value =
                serde_json::from_str(&driver.conversation_context(&msg.conversation).unwrap())
                    .unwrap();
            assert_eq!(context["group_id"], "g1");
            assert_eq!(context["thread_id"], root);
            assert_eq!(
                context["seatalk_thread_url"],
                format!("https://link.seatalk.io/message/open?message_id={root}")
            );
            assert!(!context.to_string().contains("callback-event-not-a-message"));
            assert!(!context.to_string().contains("current-reply"));
        }
    }

    #[test]
    fn first_group_mention_context_links_to_its_new_root() {
        let msg = normalize_event(&group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev-root",
            "g1",
            "@Bot hello",
            json!({ "message.message_id": "complete-root-message" }),
        ))
        .unwrap();
        let driver = SeaTalkDriver::new("app001".into(), "secret".into());
        let context: serde_json::Value =
            serde_json::from_str(&driver.conversation_context(&msg.conversation).unwrap()).unwrap();
        assert_eq!(context["thread_id"], "complete-root-message");
        assert!(context["seatalk_thread_url"]
            .as_str()
            .unwrap()
            .ends_with("message_id=complete-root-message"));
    }

    #[test]
    fn group_conversation_context_encodes_urls_and_escapes_json() {
        let driver = SeaTalkDriver::new("app001".into(), "secret".into());
        let conversation = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: encode_conv_id("group\"id", Some("root+/=?&injected=1\"")),
        };
        let raw = driver.conversation_context(&conversation).unwrap();
        let context: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(context["group_id"], "group\"id");
        assert_eq!(context["thread_id"], "root+/=?&injected=1\"");
        assert_eq!(
            context["seatalk_thread_url"],
            "https://link.seatalk.io/message/open?message_id=root%2B%2F%3D%3F%26injected%3D1%22"
        );
    }

    #[test]
    fn conversation_context_does_not_invent_dm_or_missing_thread_links() {
        let driver = SeaTalkDriver::new("app001".into(), "secret".into());
        for (kind, id) in [
            (crate::driver::ConversationKind::Direct, "e1#t=dm-thread"),
            (crate::driver::ConversationKind::Group, "g1"),
            (crate::driver::ConversationKind::Group, "g1#t=  "),
            (crate::driver::ConversationKind::Group, "#t=root"),
        ] {
            let conversation = crate::driver::Conversation {
                channel: "seatalk",
                bot_id: None,
                kind,
                id: id.into(),
            };
            assert!(driver.conversation_context(&conversation).is_none());
        }
    }

    #[test]
    fn normalize_thread_follower_event_ignored() {
        let event = group_event(
            "new_message_received_from_thread",
            "ev3",
            "g1",
            "thread reply",
            json!({ "thread.thread_id": "t2" }),
        );
        assert!(normalize_event(&event).is_none());
    }

    #[test]
    fn normalize_thread_event_missing_thread_id_fails_closed() {
        let event = group_event(
            "new_message_received_from_thread",
            "ev4",
            "g1",
            "no thread id",
            json!({ "message.message_id": "reply-message" }),
        );
        assert!(normalize_event(&event).is_none());
    }

    #[test]
    fn normalize_dm_unaffected() {
        let mut event = dm_event("ev5", "e99", "dm hello");
        event["event"]["message"]["message_id"] = json!("dm-message");
        let msg = normalize_event(&event).unwrap();
        assert_eq!(msg.conversation.id, "e99");
        assert_eq!(
            msg.conversation.kind,
            crate::driver::ConversationKind::Direct
        );
    }

    #[test]
    fn first_mention_and_thread_followups_share_session_binding() {
        // Match the daemon's default SeaTalk configuration: each group thread
        // gets one session. The queue and session router both use this binding.
        let cfg = SeaTalkConfig::default();
        assert!(cfg.group_thread_session);
        let driver = SeaTalkDriver::new("app001".into(), "secret".into())
            .with_thread_sessions(cfg.dm_thread_session, cfg.group_thread_session);
        let first = normalize_event(&group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev-root",
            "g1",
            "@Bot remember this",
            json!({ "message.message_id": "root-message" }),
        ))
        .unwrap();
        let binding = driver.binding(&first.conversation);
        assert_eq!(binding, "seatalk://app001/group/g1/thread/root-message");

        for (event_id, message_id) in [
            ("ev-mention", "mention-message"),
            ("ev-followup", "followup-message"),
        ] {
            let mut event = group_event(
                "new_mentioned_message_received_from_group_chat",
                event_id,
                "g1",
                "@Bot continue",
                json!({ "message.message_id": message_id, "message.thread_id": "root-message" }),
            );
            // A different participant in the same thread shares its context.
            event["event"]["message"]["sender"] = json!({ "employee_code": "e2" });
            let followup = normalize_event(&event).unwrap();
            assert_eq!(followup.conversation, first.conversation);
            assert_eq!(driver.binding(&followup.conversation), binding);
            assert_ne!(followup.sender.external_id, first.sender.external_id);
            assert_ne!(followup.external_message_id, first.external_message_id);
            let (_, thread) = decode_conv_id(&followup.conversation.id);
            assert_eq!(
                build_text_message("reply", thread)["thread_id"],
                "root-message"
            );
        }
    }

    #[test]
    fn separate_group_mentions_get_separate_session_bindings() {
        let cfg = SeaTalkConfig::default();
        let driver = SeaTalkDriver::new("app001".into(), "secret".into())
            .with_thread_sessions(cfg.dm_thread_session, cfg.group_thread_session);
        let bindings: Vec<_> = [("g1", "root-1"), ("g1", "root-2"), ("g2", "root-1")]
            .into_iter()
            .map(|(group, root)| {
                let msg = normalize_event(&group_event(
                    "new_mentioned_message_received_from_group_chat",
                    &format!("ev-{group}-{root}"),
                    group,
                    "@Bot hello",
                    json!({ "message.message_id": root }),
                ))
                .unwrap();
                driver.binding(&msg.conversation)
            })
            .collect();
        assert_eq!(
            bindings,
            vec![
                "seatalk://app001/group/g1/thread/root-1",
                "seatalk://app001/group/g1/thread/root-2",
                "seatalk://app001/group/g2/thread/root-1"
            ]
        );
    }

    #[test]
    fn normalize_unknown_event_ignored() {
        let event = json!({
            "event_type": "bot_added_to_group_chat",
            "event_id": "ev6",
            "event": { "group_id": "g1" }
        });
        assert!(normalize_event(&event).is_none());
    }

    #[test]
    fn normalize_missing_group_id_rejected() {
        let event = json!({
            "event_type": "new_mentioned_message_received_from_group_chat",
            "event_id": "ev7",
            "event": {
                "message": {
                    "tag": "text",
                    "text": { "plain_text": "hi" },
                    "sender": { "employee_code": "e1" }
                }
            }
        });
        assert!(normalize_event(&event).is_none());
    }

    #[test]
    fn binding_group_without_thread() {
        let driver =
            SeaTalkDriver::new("app001".into(), "secret".into()).with_thread_sessions(true, true);
        let conv = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "g1".into(),
        };
        assert_eq!(driver.binding(&conv), "seatalk://app001/group/g1");
    }

    #[test]
    fn binding_group_with_threads() {
        let driver =
            SeaTalkDriver::new("app001".into(), "secret".into()).with_thread_sessions(true, true);
        let conv_t1 = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "g1#t=t1".into(),
        };
        let conv_t2 = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "g1#t=t2".into(),
        };
        let conv_g2 = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "g2#t=t1".into(),
        };
        assert_eq!(
            driver.binding(&conv_t1),
            "seatalk://app001/group/g1/thread/t1"
        );
        assert_eq!(
            driver.binding(&conv_t2),
            "seatalk://app001/group/g1/thread/t2"
        );
        assert_eq!(
            driver.binding(&conv_g2),
            "seatalk://app001/group/g2/thread/t1"
        );
    }

    #[test]
    fn binding_thread_reply_preserved_when_thread_session_disabled() {
        let driver =
            SeaTalkDriver::new("app001".into(), "secret".into()).with_thread_sessions(false, false);
        let conv = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "g1#t=t1".into(),
        };
        // Session binding falls back to group, but conv id still carries thread for deliver().
        assert_eq!(driver.binding(&conv), "seatalk://app001/group/g1");
    }

    #[test]
    fn session_title_distinguishes_group_and_thread() {
        let driver = SeaTalkDriver::new("app".into(), "secret".into());
        let sender = crate::driver::ExternalSender {
            display_name: "User".into(),
            external_id: "e1".into(),
            email: None,
        };
        let group_conv = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "987654".into(),
        };
        let thread_conv = crate::driver::Conversation {
            channel: "seatalk",
            bot_id: None,
            kind: crate::driver::ConversationKind::Group,
            id: "987654#t=a16f38c2full".into(),
        };
        assert_eq!(
            driver.session_title(&group_conv, &sender),
            "SeaTalk group: 987654"
        );
        assert_eq!(
            driver.session_title(&thread_conv, &sender),
            "SeaTalk thread: 987654 · a16f38c2"
        );
    }

    #[test]
    fn short_thread_id_does_not_panic_on_short_or_unicode() {
        assert_eq!(short_thread_id("abc"), "abc");
        assert_eq!(short_thread_id("a16f38c2extra"), "a16f38c2");
        assert_eq!(short_thread_id("你好世界测试"), "你好世界测试");
    }

    #[test]
    fn outbound_group_message_includes_thread_id() {
        let msg = build_text_message("hello", Some("tA"));
        assert_eq!(msg["thread_id"], json!("tA"));
        assert_eq!(msg["text"]["content"], "hello");
    }

    #[test]
    fn outbound_group_message_omits_thread_id_for_group_root() {
        let msg = build_text_message("hello", None);
        assert!(msg.get("thread_id").is_none());
    }

    #[test]
    fn outbound_chunks_all_carry_same_thread_id() {
        let long = "x".repeat(5000);
        let chunks = chunk_text(&long, TEXT_CHUNK_LIMIT);
        assert!(chunks.len() > 1);
        for chunk in chunks {
            let msg = build_text_message(&chunk, Some("tB"));
            assert_eq!(msg["thread_id"], json!("tB"));
        }
    }

    #[test]
    fn outbound_chunks_survive_cjk_at_byte_limit() {
        // TEXT_CHUNK_LIMIT=4000 is not a multiple of 3; naive byte slicing panics.
        let long = "中".repeat(2000); // 6000 bytes
        let chunks = chunk_text(&long, TEXT_CHUNK_LIMIT);
        assert!(chunks.len() > 1);
        assert!(chunks.iter().all(|c| c.len() <= TEXT_CHUNK_LIMIT));
        assert_eq!(chunks.concat(), long);
    }

    #[test]
    fn outbound_chunks_survive_emoji_at_byte_limit() {
        let long = "😀".repeat(1500); // 6000 bytes, 4 bytes each
        let chunks = chunk_text(&long, TEXT_CHUNK_LIMIT);
        assert!(chunks.iter().all(|c| c.len() <= TEXT_CHUNK_LIMIT));
        assert_eq!(chunks.concat(), long);
    }

    #[test]
    fn outbound_chunks_prefer_newline_breaks() {
        let text = format!("{}\n{}", "中".repeat(1000), "文".repeat(1000));
        let chunks = chunk_text(&text, TEXT_CHUNK_LIMIT);
        assert_eq!(chunks.len(), 2);
        assert!(chunks[0].ends_with('\n'));
        assert_eq!(chunks.concat(), text);
    }

    #[test]
    fn short_outbound_text_is_not_split() {
        assert_eq!(chunk_text("短回复", TEXT_CHUNK_LIMIT), vec!["短回复"]);
    }

    #[test]
    fn event_preview_truncate_survives_cjk_at_500() {
        let preview = "中".repeat(200); // 600 bytes
        let cut = truncate_utf8_bytes(&preview, 500);
        assert!(cut.len() <= 500);
        assert!(preview.starts_with(cut));
    }

    #[test]
    fn strips_leading_bot_mentions() {
        assert_eq!(
            strip_leading_mentions("@TeamClu 帮我查一下状态"),
            "帮我查一下状态"
        );
        assert_eq!(
            strip_leading_mentions("@TeamClu @all please summarize"),
            "please summarize"
        );
        assert_eq!(strip_leading_mentions("no mention here"), "no mention here");
        assert_eq!(strip_leading_mentions("@only"), "");
    }

    #[test]
    fn default_config_allows_group_mentions() {
        let cfg = SeaTalkConfig::default();
        assert_eq!(cfg.mode, "websocket");
        assert_eq!(cfg.group_policy, "open");
        assert_eq!(
            check_group_allowed(&cfg, "g1", "e1", Some("a@b.com")),
            FilterResult::Allow
        );
        assert!(check_dm_allowed(&cfg, "e1", Some("a@b.com")));
    }

    #[test]
    fn extract_text_prefers_plain_text() {
        let message = json!({
            "tag": "text",
            "text": {
                "plain_text": "@Bot hello world",
                "content": "ignored"
            }
        });
        assert_eq!(extract_message_text(&message), "hello world");
    }

    #[test]
    fn sender_identity_falls_back_to_seatalk_id() {
        assert_eq!(
            sender_identity(&json!({"employee_code": "e1", "seatalk_id": "s1"})),
            "e1"
        );
        assert_eq!(sender_identity(&json!({"seatalk_id": "s1"})), "s1");
        assert_eq!(sender_identity(&json!({})), "");
    }

    #[test]
    fn register_success_when_code_omitted() {
        // SeaTalk often replies `{ cmd, message: "ok", header: { token } }`
        // without a numeric `code`. Missing code must be treated as 0.
        let raw = r#"{"cmd":"register","message":"ok","header":{"token":"t1","sid":"s1"},"data":{"heartbeat_interval":15}}"#;
        let env: WsEnvelope = serde_json::from_str(raw).unwrap();
        assert_eq!(env.cmd, "register");
        assert_eq!(env.code.unwrap_or(0), 0);
        assert_eq!(
            env.header.as_ref().and_then(|h| h["token"].as_str()),
            Some("t1")
        );
    }

    fn image_item(url: &str) -> serde_json::Value {
        json!({"type": "image", "content": url})
    }

    fn media_text_value(
        message_id: &str,
        caption: serde_json::Value,
        media_list: serde_json::Value,
    ) -> serde_json::Value {
        json!({
            "message_id": message_id,
            "tag": "media_text",
            "media_text": {
                "caption": caption,
                "media_list": media_list
            }
        })
    }

    fn dm_media_event(
        event_id: &str,
        employee_code: &str,
        message: serde_json::Value,
    ) -> serde_json::Value {
        json!({
            "event_type": "message_from_bot_subscriber",
            "event_id": event_id,
            "event": {
                "employee_code": employee_code,
                "email": "user@example.com",
                "message": message
            }
        })
    }

    fn group_media_event(
        event_id: &str,
        group_id: &str,
        thread_id: Option<&str>,
        message: serde_json::Value,
    ) -> serde_json::Value {
        let mut message = message;
        message["sender"] = json!({ "employee_code": "e1", "email": "a@b.com" });
        if let Some(thread_id) = thread_id {
            message["thread_id"] = json!(thread_id);
        }
        json!({
            "event_type": "new_mentioned_message_received_from_group_chat",
            "event_id": event_id,
            "event": {
                "group_id": group_id,
                "message": message
            }
        })
    }

    fn test_ctx() -> HandlerContext {
        HandlerContext {
            config: Arc::new(RwLock::new(SeaTalkConfig::default())),
            client: Arc::new(SeaTalkClient::new("app".into(), "secret".into())),
            processed_events: Arc::new(RwLock::new(ProcessedMessageTracker::new(32))),
            inbound_sink: None,
            app_id: "app".into(),
            cursors: None,
        }
    }

    async fn enriched(event: &serde_json::Value) -> crate::driver::InboundMessage {
        let mut inbound = normalize_event(event).expect("event should normalize");
        enrich_inbound(&test_ctx(), &event["event"], &mut inbound).await;
        inbound
    }

    fn assert_deferred_names(msg: &crate::driver::InboundMessage, names: &[&str]) {
        assert_eq!(msg.attachments.len(), names.len());
        for (attachment, name) in msg.attachments.iter().zip(names) {
            assert_eq!(attachment.filename, *name);
            assert!(
                matches!(
                    attachment.source,
                    crate::driver::AttachmentSource::Deferred(_)
                ),
                "current-input images stay deferred"
            );
            assert!(
                msg.text.contains(&format!("[image: {name}]")),
                "marker for {name} missing from {}",
                msg.text
            );
        }
    }

    struct Collect(std::sync::Mutex<Vec<crate::driver::InboundMessage>>);

    #[async_trait::async_trait]
    impl crate::driver::InboundSink for Collect {
        async fn accept(&self, msg: crate::driver::InboundMessage) {
            self.0.lock().expect("sink lock").push(msg);
        }
    }

    #[tokio::test]
    async fn private_media_text_delivers_caption_and_one_image_together() {
        let event = dm_media_event(
            "evt-caption-one",
            "e99",
            media_text_value(
                "msg-caption-one",
                json!({"content": "看一下这张图"}),
                json!([image_item("https://cdn.example/synthetic-a.png")]),
            ),
        );
        let msg = enriched(&event).await;
        let name = media::media_image_filename("msg-caption-one", 0);
        assert_eq!(msg.external_message_id, "evt-caption-one");
        assert_eq!(
            msg.conversation.kind,
            crate::driver::ConversationKind::Direct
        );
        assert_eq!(msg.text, format!("看一下这张图\n[image: {name}]"));
        assert_deferred_names(&msg, &[&name]);
        assert_ne!(msg.attachments[0].filename, "image.jpg");
    }

    #[tokio::test]
    async fn private_media_text_keeps_every_image_in_list_order() {
        let message_id = "synthetic-message-id-that-is-longer-than-twenty-four";
        let event = dm_media_event(
            "evt-caption-many",
            "e99",
            media_text_value(
                message_id,
                json!({"content": "两张图"}),
                json!([
                    image_item("https://cdn.example/synthetic-a.png"),
                    image_item("https://cdn.example/synthetic-b.png")
                ]),
            ),
        );
        let msg = enriched(&event).await;
        let first = media::media_image_filename(message_id, 0);
        let second = media::media_image_filename(message_id, 1);
        assert_ne!(first, second);
        assert_ne!(first, image_filename(message_id));
        assert!(!first.contains(message_id));
        assert_eq!(
            msg.text,
            format!("两张图\n[image: {first}]\n[image: {second}]")
        );
        assert!(msg.text.find(&first).unwrap() < msg.text.find(&second).unwrap());
        assert_deferred_names(&msg, &[&first, &second]);
        assert_eq!(media::media_image_filename(message_id, 0), first);
    }

    #[tokio::test]
    async fn media_text_without_caption_is_still_one_turn() {
        let event = dm_media_event(
            "evt-images-only",
            "e99",
            media_text_value(
                "msg-images-only",
                json!({}),
                json!([image_item("https://cdn.example/synthetic-a.png")]),
            ),
        );
        let ctx = test_ctx();
        let sink = Arc::new(Collect(std::sync::Mutex::new(Vec::new())));
        let mut ctx = ctx;
        ctx.inbound_sink = Some(sink.clone());
        handle_callback_event(&ctx, &event).await.unwrap();
        let accepted = sink.0.lock().expect("sink lock");
        assert_eq!(accepted.len(), 1, "one callback is one turn");
        let name = media::media_image_filename("msg-images-only", 0);
        assert_eq!(accepted[0].text, format!("[image: {name}]"));
        assert_deferred_names(&accepted[0], &[&name]);
    }

    #[tokio::test]
    async fn media_text_caption_only_has_no_attachment() {
        let event = dm_media_event(
            "evt-caption-only",
            "e99",
            media_text_value(
                "msg-caption-only",
                json!({"content": "只有文字"}),
                json!([]),
            ),
        );
        let msg = enriched(&event).await;
        assert_eq!(msg.text, "只有文字");
        assert!(msg.attachments.is_empty());
    }

    #[test]
    fn media_text_caption_prefers_plain_text_then_content() {
        let plain = media_text_value(
            "msg-plain",
            json!({"plain_text": "@Bot 用纯文本", "content": "格式化的"}),
            json!([]),
        );
        assert_eq!(extract_message_text(&plain), "用纯文本");

        let content_only =
            media_text_value("msg-content", json!({"content": "只有 content"}), json!([]));
        assert_eq!(extract_message_text(&content_only), "只有 content");

        let blank_plain = media_text_value(
            "msg-blank-plain",
            json!({"plain_text": "  ", "content": "退回 content"}),
            json!([]),
        );
        assert_eq!(extract_message_text(&blank_plain), "退回 content");

        let text = json!({
            "tag": "text",
            "text": { "plain_text": "", "content": "text 标签不退回" }
        });
        assert_eq!(extract_message_text(&text), "");
    }

    #[tokio::test]
    async fn group_mention_and_thread_mention_parse_media_text() {
        let caption = json!({"plain_text": "@TeamClu 帮我看图", "content": "formatted"});
        let list = json!([image_item("https://cdn.example/synthetic-a.png")]);
        let name = media::media_image_filename("msg-group", 0);

        let root = enriched(&group_media_event(
            "evt-group-root",
            "g1",
            None,
            media_text_value("msg-group", caption.clone(), list.clone()),
        ))
        .await;
        assert_eq!(root.conversation.id, "g1#t=msg-group");
        assert!(root.addressed_to_bot);
        assert_eq!(root.external_message_id, "evt-group-root");
        assert_eq!(root.text, format!("帮我看图\n[image: {name}]"));
        assert_deferred_names(&root, &[&name]);

        let thread = enriched(&group_media_event(
            "evt-group-thread",
            "g1",
            Some("thread-root"),
            media_text_value("msg-group", caption, list),
        ))
        .await;
        assert_eq!(thread.conversation.id, "g1#t=thread-root");
        assert_eq!(thread.text, root.text);
        assert_deferred_names(&thread, &[&name]);
    }

    #[test]
    fn thread_follower_media_text_does_not_start_a_turn() {
        let mut event = group_media_event(
            "evt-follower",
            "g1",
            Some("thread-root"),
            media_text_value(
                "msg-follower",
                json!({"content": "不该触发"}),
                json!([image_item("https://cdn.example/synthetic-a.png")]),
            ),
        );
        event["event_type"] = json!("new_message_received_from_thread");
        assert!(normalize_event(&event).is_none());
    }

    #[tokio::test]
    async fn duplicate_media_text_callback_is_accepted_once() {
        let event = dm_media_event(
            "evt-dedup",
            "e99",
            media_text_value(
                "msg-dedup",
                json!({"content": "同一条"}),
                json!([
                    image_item("https://cdn.example/synthetic-a.png"),
                    image_item("https://cdn.example/synthetic-b.png")
                ]),
            ),
        );
        let sink = Arc::new(Collect(std::sync::Mutex::new(Vec::new())));
        let mut ctx = test_ctx();
        ctx.inbound_sink = Some(sink.clone());
        handle_callback_event(&ctx, &event).await.unwrap();
        handle_callback_event(&ctx, &event).await.unwrap();
        let accepted = sink.0.lock().expect("sink lock");
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].attachments.len(), 2);
        assert!(accepted[0].text.contains("同一条"));
    }

    #[tokio::test]
    async fn current_media_text_download_still_refuses_other_hosts() {
        let event = dm_media_event(
            "evt-illegal-host",
            "e99",
            media_text_value(
                "msg-illegal-host",
                json!({"content": "非法地址"}),
                json!([image_item("https://cdn.example/synthetic-a.png")]),
            ),
        );
        let msg = enriched(&event).await;
        let crate::driver::AttachmentSource::Deferred(fetch) = &msg.attachments[0].source else {
            panic!("expected a deferred download");
        };
        let err = fetch.fetch().await.unwrap_err();
        assert!(err.to_string().contains("not on a seatalk host"), "{err}");
    }

    #[tokio::test]
    async fn quote_media_text_keeps_mentions_and_fails_closed_on_download() {
        let client = SeaTalkClient::new("app".into(), "secret".into());
        let caption_only = media_text_value(
            "msg-quote-caption",
            json!({"plain_text": "@Bot 原文", "content": "忽略"}),
            json!([]),
        );
        let (text, attachments) = quote_message(&client, "msg-quote-caption", &caption_only)
            .await
            .unwrap();
        assert_eq!(text, "@Bot 原文");
        assert!(attachments.is_empty());

        let with_image = media_text_value(
            "msg-quote-image",
            json!({"content": "@Bot 看图"}),
            json!([
                image_item("https://cdn.example/synthetic-a.png"),
                image_item("https://cdn.example/synthetic-b.png")
            ]),
        );
        let err = match quote_message(&client, "msg-quote-image", &with_image).await {
            Ok(_) => panic!("expected the quoted image download to fail"),
            Err(err) => err,
        };
        assert!(
            err.contains("not on a seatalk host"),
            "a failed quoted image must fail the quote, got {err}"
        );

        let planned = media::media_text_body(
            "@Bot 看图",
            "msg-quote-image",
            &media::parse_message(&with_image),
        );
        let first = media::media_image_filename("msg-quote-image", 0);
        let second = media::media_image_filename("msg-quote-image", 1);
        assert_eq!(
            planned,
            format!("@Bot 看图\n[image: {first}]\n[image: {second}]")
        );
    }

    #[tokio::test]
    async fn text_and_image_quotes_keep_their_existing_results() {
        let client = SeaTalkClient::new("app".into(), "secret".into());
        let text = json!({
            "tag": "text",
            "text": { "plain_text": "@Bot keep me", "content": "no" }
        });
        let (quoted, attachments) = quote_message(&client, "msg-text-quote", &text)
            .await
            .unwrap();
        assert_eq!(quoted, "@Bot keep me");
        assert!(attachments.is_empty());

        let missing = json!({"tag": "image", "image": {}});
        let err = match quote_message(&client, "msg-image-quote", &missing).await {
            Ok(_) => panic!("expected a missing image url to fail"),
            Err(err) => err,
        };
        assert!(err.contains("没有可下载的地址"));

        let illegal = json!({
            "tag": "image",
            "image": { "content": "https://cdn.example/synthetic-a.png" }
        });
        let err = match quote_message(&client, "msg-image-quote", &illegal).await {
            Ok(_) => panic!("expected a non-seatalk image host to fail"),
            Err(err) => err,
        };
        assert!(err.contains("not on a seatalk host"));

        let file = json!({"tag": "file", "file": {"filename": "notes.txt"}});
        let err = match quote_message(&client, "msg-file-quote", &file).await {
            Ok(_) => panic!("expected a non-text quote to fail"),
            Err(err) => err,
        };
        assert!(err.contains("不是文本"));
    }

    #[test]
    fn history_media_text_keeps_caption_order_and_survives_a_blank_caption() {
        let message_id = "msg-history";
        let parsed = parse_history_message(&json!({
            "message_id": message_id,
            "message_sent_time": 20,
            "sender": { "email": "a@b.com" },
            "tag": "media_text",
            "quoted_message_id": "not-the-body",
            "media_text": {
                "caption": { "plain_text": "@牛来 图里有什么", "content": "忽略" },
                "media_list": [
                    image_item("https://cdn.example/synthetic-a.png"),
                    image_item("https://cdn.example/synthetic-b.png")
                ]
            }
        }))
        .unwrap();
        let first = media::media_image_filename(message_id, 0);
        let second = media::media_image_filename(message_id, 1);
        assert!(!parsed.standalone_image);
        assert_eq!(
            parsed.body,
            format!("图里有什么\n[image: {first}]\n[image: {second}]")
        );
        assert_eq!(parsed.images[0].name, first);
        assert_eq!(parsed.images[1].name, second);
        assert_eq!(parsed.images[0].url, "https://cdn.example/synthetic-a.png");
        let rendered = cursor::format_thread_history(&[parsed]).unwrap();
        let caption_at = rendered.find("图里有什么").unwrap();
        let first_at = rendered.find(&first).unwrap();
        let second_at = rendered.find(&second).unwrap();
        assert!(caption_at < first_at && first_at < second_at);

        let mut blank = vec![parse_history_message(&json!({
            "message_id": "msg-history-blank",
            "message_sent_time": 21,
            "sender": { "email": "a@b.com" },
            "tag": "media_text",
            "media_text": {
                "caption": {},
                "media_list": [image_item("https://cdn.example/synthetic-a.png")]
            }
        }))
        .unwrap()];
        assert!(blank[0].body.starts_with("[image:"));
        drop_blank_history(&mut blank);
        assert_eq!(blank.len(), 1);
    }

    #[test]
    fn history_excludes_the_current_message_and_the_quote() {
        let item = |id, sent, caption| {
            parse_history_message(&json!({
                "message_id": id,
                "message_sent_time": sent,
                "sender": { "email": "a@b.com" },
                "tag": "media_text",
                "media_text": {
                    "caption": { "content": caption },
                    "media_list": [image_item("https://cdn.example/synthetic-a.png")]
                }
            }))
            .unwrap()
        };
        let older = item("hist-older", 10, "上一张");
        let quoted = item("hist-quoted", 20, "被引用");
        let current = item("hist-current", 30, "当前");
        let exclude = std::collections::HashSet::from(["hist-current", "hist-quoted"]);
        let unread = cursor::select_unread(&[current, quoted, older], None, &exclude, 50);
        assert_eq!(
            unread
                .iter()
                .map(|message| message.message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["hist-older"]
        );
        let mark = cursor::next_read_mark("hist-current", Some(30), &unread).unwrap();
        assert_eq!(mark.sent_time, 30);
        assert_eq!(mark.message_ids, vec!["hist-current".to_string()]);
    }

    #[tokio::test]
    async fn history_keeps_caption_when_one_image_fails() {
        let client = SeaTalkClient::new("app".into(), "secret".into());
        let mut message = parse_history_message(&json!({
            "message_id": "msg-history-fail",
            "message_sent_time": 20,
            "sender": { "email": "a@b.com" },
            "tag": "media_text",
            "media_text": {
                "caption": { "content": "第一张可以" },
                "media_list": [
                    image_item("https://cdn.example/synthetic-a.png"),
                    image_item("https://cdn.example/synthetic-b.png")
                ]
            }
        }))
        .unwrap();
        let first = message.images[0].name.clone();
        let second = message.images[1].name.clone();
        let failure = client
            .download_media("https://cdn.example/synthetic-b.png")
            .await
            .unwrap_err();
        let attachments = apply_history_image_downloads(
            &mut message,
            vec![
                Ok((b"synthetic-bytes".to_vec(), "image/png".into())),
                Err(failure),
            ],
        );
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].filename, first);
        assert!(matches!(
            attachments[0].source,
            crate::driver::AttachmentSource::Ready(ref bytes) if bytes == b"synthetic-bytes"
        ));
        assert_eq!(
            message.body,
            format!("第一张可以\n[image: {first}]\n[image unavailable]")
        );
        assert!(!message.body.contains(&second));

        let mut blank = parse_history_message(&json!({
            "message_id": "msg-history-blank-fail",
            "message_sent_time": 21,
            "sender": { "email": "a@b.com" },
            "tag": "media_text",
            "media_text": {
                "caption": { "content": "" },
                "media_list": [image_item("https://cdn.example/synthetic-a.png")]
            }
        }))
        .unwrap();
        let failure = client
            .download_media(&blank.images[0].url)
            .await
            .unwrap_err();
        let attachments = apply_history_image_downloads(&mut blank, vec![Err(failure)]);
        assert!(attachments.is_empty());
        assert_eq!(blank.body, "[image unavailable]");
        let mut kept = vec![blank];
        drop_blank_history(&mut kept);
        assert_eq!(kept.len(), 1);

        let mut standalone = parse_history_message(&json!({
            "message_id": "img 1",
            "message_sent_time": 22,
            "sender": { "email": "a@b.com" },
            "tag": "image",
            "image": { "content": "https://cdn.example/synthetic-a.png" }
        }))
        .unwrap();
        let failure = client
            .download_media(&standalone.images[0].url)
            .await
            .unwrap_err();
        apply_history_image_downloads(&mut standalone, vec![Err(failure)]);
        assert_eq!(standalone.body, "[image]");
    }

    #[tokio::test]
    async fn malformed_and_unsupported_media_items_stay_visible() {
        let event = dm_media_event(
            "evt-mixed",
            "e99",
            media_text_value(
                "msg-mixed",
                json!({"content": "混着发"}),
                json!([
                    image_item("https://cdn.example/synthetic-a.png"),
                    {"type": "video", "content": "https://cdn.example/clip.mp4"},
                    null,
                    {"type": "image", "content": "not-a-url"},
                    {"type": "image", "url": "https://cdn.example/do-not-read.png"},
                    {"content": "https://cdn.example/no-type.png"}
                ]),
            ),
        );
        let msg = enriched(&event).await;
        let name = media::media_image_filename("msg-mixed", 0);
        assert_eq!(
            msg.text,
            format!(
                "混着发\n[image: {name}]\n[image unavailable: unsupported video]\n[image unavailable: malformed media item]\n[image unavailable: no download url]\n[image unavailable: no download url]\n[image unavailable: malformed media item]"
            )
        );
        assert_deferred_names(&msg, &[&name]);
        assert!(!msg.text.contains("cdn.example"));
        assert!(!msg.text.contains("do-not-read"));

        let malformed = enriched(&dm_media_event(
            "evt-malformed-list",
            "e99",
            media_text_value(
                "msg-malformed-list",
                json!({"content": "列表坏了"}),
                json!("not-a-list"),
            ),
        ))
        .await;
        assert_eq!(
            malformed.text,
            "列表坏了\n[image unavailable: malformed media list]"
        );
        assert!(malformed.attachments.is_empty());

        let sticker =
            json!({"tag": "sticker", "sticker": {"content": "https://cdn.example/x.png"}});
        assert_eq!(extract_message_text(&sticker), "");
        let history = parse_history_message(&json!({
            "message_id": "msg-sticker",
            "message_sent_time": 1,
            "sender": { "email": "a@b.com" },
            "tag": "sticker"
        }))
        .unwrap();
        assert_eq!(history.body, "[sticker]");
        assert!(history.images.is_empty());
    }

    #[test]
    fn empty_media_text_is_observable_without_its_caption() {
        let message = media_text_value("msg-empty", json!({}), json!([]));
        let (tag, text_len, images, parse_issues) = inbound_content_stats(&message);
        assert_eq!(tag, "media_text");
        assert_eq!((text_len, images, parse_issues), (0, 0, 0));
        assert_eq!(extract_message_text(&message), "");
        let line = content_log_line(&tag, text_len, images, parse_issues);
        assert_eq!(
            line,
            "[SeaTalk] inbound content tag=media_text text_len=0 images=0 parse_issues=0"
        );
        assert_eq!(
            empty_media_text_log("evt-empty"),
            "[SeaTalk] media_text has no readable content event_id=evt-empty"
        );

        let secret = media_text_value(
            "msg-secret",
            json!({"content": "UNIQUE_CAPTION_TOKEN"}),
            json!([image_item(
                "https://cdn.example/synthetic-a.png?sig=secret-token"
            )]),
        );
        let (tag, text_len, images, parse_issues) = inbound_content_stats(&secret);
        let line = content_log_line(&tag, text_len, images, parse_issues);
        assert_eq!(images, 1);
        assert!(text_len > 0);
        assert!(!line.contains("UNIQUE_CAPTION_TOKEN"));
        assert!(!line.contains("secret-token"));
        assert!(!line.contains("cdn.example"));
        assert!(!line.contains("https://"));
    }

    #[tokio::test]
    async fn standalone_image_input_is_unchanged() {
        let mut event = group_event(
            "new_mentioned_message_received_from_group_chat",
            "ev-img",
            "g1",
            "",
            json!({ "message.message_id": "img-1", "message.thread_id": "t1" }),
        );
        event["event"]["message"]["tag"] = json!("image");
        event["event"]["message"]["text"] = json!({});
        event["event"]["message"]["image"] =
            json!({ "content": "https://cdn.example/synthetic-a.png" });
        let msg = enriched(&event).await;
        assert_eq!(msg.text, "[image]");
        assert_eq!(msg.attachments.len(), 1);
        assert_eq!(msg.attachments[0].filename, "image.jpg");
        assert!(matches!(
            msg.attachments[0].source,
            crate::driver::AttachmentSource::Deferred(_)
        ));
    }
}
