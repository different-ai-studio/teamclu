//! Channel manager: boot and shut down `teamclu_gateway` channels based on
//! `[channels.*]` entries in `daemon.toml`. Each gateway is constructed with
//! shared `AgentHandle` + `ChannelStore` adapters, populated with its per-channel
//! config (translated from `DaemonConfig`'s primitive fields into the gateway
//! crate's own config structs), and then started.
//!
//! The manager owns the gateway instances and shuts them down when the daemon
//! stops or reloads its channels.

use std::sync::Arc;
use tokio::sync::Mutex;

use teamclu_gateway::{
    AgentHandle, ChannelStore, DiscordConfig, DiscordGateway, EmailConfig, EmailGateway,
    EmailGatewayStatus, EmailProvider, FeishuConfig, FeishuGateway, FeishuGatewayStatus,
    GatewayStatus, KookConfig, KookDmConfig, KookGateway, KookGatewayStatus, SeaTalkConfig,
    SeaTalkGateway, SeaTalkGatewayStatus, WeChatConfig, WeChatGateway, WeChatGatewayStatus,
    WeChatPadConfig, WeChatPadGateway, WeChatPadGatewayStatus, WeComConfig, WeComGateway,
    WeComGatewayStatus,
};

use crate::channels::wecom_lease::LeaseRefusal;
use crate::config::{
    DaemonConfig, DiscordChannel, EmailChannel, FeishuChannel, KookChannel, SeaTalkChannel,
    WeChatChannel, WeChatPadChannel, WeComBot, WeComChannel,
};

/// What a proactive send actually did. `delivery` is `sent` when the channel
/// acked the message, or `queued` when WeCom parked the text in its outbox
/// because the long connection was down.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendOutcome {
    pub delivery: &'static str,
    pub bot_id: Option<String>,
}

/// One WeCom bot as `wecom-bots-status` reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WeComBotStatusRow {
    pub bot_id: String,
    pub connected: bool,
    pub error: Option<String>,
    pub last_frame_at: Option<String>,
    pub disconnected_secs: Option<u64>,
    pub outbox_pending: u64,
    pub outbox_dropped_full: u64,
    pub outbox_dropped_retries: u64,
}

#[derive(Default)]
struct RunningChannels {
    discord: Option<DiscordGateway>,
    wecom: Vec<WeComGateway>,
    feishu: Option<FeishuGateway>,
    kook: Option<KookGateway>,
    wechat: Option<WeChatGateway>,
    wechatpad: Option<WeChatPadGateway>,
    /// Why wechatpad was enabled but did not start (no account wxid, callback
    /// port taken). Without it the UI shows "connecting" forever.
    wechatpad_start_error: Option<String>,
    email: Option<EmailGateway>,
    seatalk: Vec<SeaTalkGateway>,
    /// Bots that were enabled but did not connect. Kept off the send path.
    seatalk_start_errors: Vec<(String, String)>,
}

/// A file on its way out to a chat, already uploaded and recorded as a session
/// attachment.
///
/// The bytes are carried rather than re-read from disk so there is exactly one
/// read per send, and — more to the point — so `dispatch_send` cannot be handed
/// a path it would push without the session ever knowing (#933).
pub struct OutboundMedia {
    pub bytes: Vec<u8>,
    pub filename: String,
}

pub struct ChannelManager {
    cfg: DaemonConfig,
    acp: Arc<dyn AgentHandle>,
    store: Arc<dyn ChannelStore>,
    team_id: String,
    primary_agent_actor_id: String,
    agent_owner_actor_ids: Vec<String>,
    /// Filesystem root that gateways may use for per-workspace state
    /// (`.teamclu/email.db`, persisted iLink context tokens, etc.). For the
    /// amuxd-managed case this defaults to the amux config dir.
    workspace_path: String,
    running: Mutex<RunningChannels>,
    /// Shared with the agent handle, which raises the requests this answers.
    approvals: Arc<crate::channels::approvals::ApprovalDesk>,
    /// WeCom bots this daemon is not connecting because of the team lease.
    wecom_blocked: Mutex<Vec<BlockedBot>>,
}

/// How long to keep asking for a bot another device held when we started.
///
/// A lease outlives its holder by three minutes, so a bot moved between
/// computers looks taken at first. Past that window the other device really is
/// serving it, and taking it the moment that device sleeps would hand the
/// chats to a different agent without anyone asking.
const STALE_LEASE_WINDOW: std::time::Duration = std::time::Duration::from_secs(300);

struct BlockedBot {
    bot_id: String,
    reason: String,
    retry: LeaseRetry,
}

#[derive(Clone, Copy)]
enum LeaseRetry {
    /// The lease could not be checked. Nothing says the bot is taken.
    UntilAnswered,
    Until(std::time::Instant),
    /// Another device took the bot over while we served it.
    Never,
}

impl BlockedBot {
    fn new(bot_id: String, refusal: LeaseRefusal) -> Self {
        let (reason, retry) = match refusal {
            LeaseRefusal::Unavailable(reason) => (reason, LeaseRetry::UntilAnswered),
            LeaseRefusal::Conflict(reason) => (
                reason,
                LeaseRetry::Until(std::time::Instant::now() + STALE_LEASE_WINDOW),
            ),
        };
        Self {
            bot_id,
            reason,
            retry,
        }
    }
}

impl ChannelManager {
    pub fn new(
        cfg: DaemonConfig,
        acp: Arc<dyn AgentHandle>,
        store: Arc<dyn ChannelStore>,
        team_id: String,
        primary_agent_actor_id: String,
        agent_owner_actor_ids: Vec<String>,
        approvals: Arc<crate::channels::approvals::ApprovalDesk>,
    ) -> Self {
        // The team's own worktree, not the daemon home. Passing the home here
        // made every workspace-meta write land inside it — that is where the
        // stray `~/.amuxd/.teamclaw/teamclaw.json` came from.
        let workspace_path = crate::config::layout::team_workspace_dir(&team_id)
            .to_string_lossy()
            .into_owned();
        Self {
            cfg,
            acp,
            store,
            team_id,
            primary_agent_actor_id,
            agent_owner_actor_ids,
            workspace_path,
            running: Mutex::new(RunningChannels::default()),
            approvals,
            wecom_blocked: Mutex::new(Vec::new()),
        }
    }

    /// Bots that must not open a WeCom long connection on this start.
    pub async fn set_wecom_blocked(&self, blocked: Vec<(String, LeaseRefusal)>) {
        *self.wecom_blocked.lock().await = blocked
            .into_iter()
            .map(|(bot_id, refusal)| BlockedBot::new(bot_id, refusal))
            .collect();
    }

    /// Blocked bots whose lease is worth asking for again.
    pub async fn wecom_bots_to_retry(&self) -> Vec<String> {
        let now = std::time::Instant::now();
        self.wecom_blocked
            .lock()
            .await
            .iter()
            .filter(|b| match b.retry {
                LeaseRetry::UntilAnswered => true,
                LeaseRetry::Until(deadline) => now < deadline,
                LeaseRetry::Never => false,
            })
            .map(|b| b.bot_id.clone())
            .collect()
    }

    /// The lease was refused again. The first conflict after an unanswered
    /// check starts the clock; later ones do not restart it.
    pub async fn note_wecom_refusal(&self, bot_id: &str, refusal: LeaseRefusal) {
        let mut blocked = self.wecom_blocked.lock().await;
        let Some(entry) = blocked.iter_mut().find(|b| b.bot_id == bot_id) else {
            return;
        };
        let next = BlockedBot::new(bot_id.to_string(), refusal);
        if !matches!(entry.retry, LeaseRetry::Until(_)) {
            entry.retry = next.retry;
        }
        entry.reason = next.reason;
    }

    /// Connect a bot that was blocked and whose lease this device now holds.
    pub async fn start_unblocked_wecom_bot(&self, bot_id: &str) {
        self.wecom_blocked
            .lock()
            .await
            .retain(|b| b.bot_id != bot_id);
        let Some(channel) = self.cfg.channels.wecom.as_ref().filter(|c| c.enabled) else {
            return;
        };
        let bots = channel.resolved_bots();
        let Some(bot) = bots.iter().find(|b| b.bot_id.trim() == bot_id) else {
            return;
        };
        if let Some(gw) = self.start_wecom_bot(channel, bot).await {
            self.running.lock().await.wecom.push(gw);
        }
    }

    /// Bot ids whose long connection is currently running on this daemon.
    pub async fn running_wecom_bot_ids(&self) -> Vec<String> {
        let running = self.running.lock().await;
        let mut ids = Vec::new();
        for g in running.wecom.iter() {
            let id = g.bot_id().await;
            if !id.is_empty() {
                ids.push(id);
            }
        }
        ids
    }

    /// Drop one WeCom long connection after this device lost the team lease.
    pub async fn stop_wecom_bot(&self, bot_id: &str, reason: String) {
        let mut running = self.running.lock().await;
        let mut keep = Vec::new();
        for g in std::mem::take(&mut running.wecom) {
            if g.bot_id().await == bot_id {
                g.shutdown().await;
            } else {
                keep.push(g);
            }
        }
        running.wecom = keep;
        drop(running);
        let mut blocked = self.wecom_blocked.lock().await;
        blocked.retain(|b| b.bot_id != bot_id);
        blocked.push(BlockedBot {
            bot_id: bot_id.to_string(),
            reason,
            retry: LeaseRetry::Never,
        });
    }

    /// The session store the channels write through. Exposed so the MCP send
    /// path can record what it sends: a file the agent pushes to a chat has to
    /// become a message in that chat's session too, or it exists only in the
    /// chat app.
    pub fn store(&self) -> &Arc<dyn ChannelStore> {
        &self.store
    }

    /// The actor gateway replies are attributed to.
    pub fn agent_actor_id(&self) -> &str {
        &self.primary_agent_actor_id
    }

    /// The inbound edge for one channel: its driver plus the shared pipeline.
    ///
    /// A fresh `Core` per channel is deliberate — the dedup store is
    /// per-channel-keyed anyway, and sharing one would make a channel's restart
    /// silently inherit another's memory of what it had already seen.
    fn core_sink_for(
        &self,
        driver: Arc<dyn teamclu_gateway::driver::ChannelDriver>,
    ) -> Arc<dyn teamclu_gateway::driver::InboundSink> {
        use crate::channels::core::{adapters, dedup, sink, Core};
        let core = Core {
            dedup: Arc::new(dedup::MemoryDedup::default()),
            router: Arc::new(adapters::StoreRouter {
                store: self.store.clone(),
                team_id: self.team_id.clone(),
                primary_agent_actor_id: self.primary_agent_actor_id.clone(),
                agent_owner_actor_ids: self.agent_owner_actor_ids.clone(),
            }),
            identity: Arc::new(adapters::StoreIdentity {
                store: self.store.clone(),
                team_id: self.team_id.clone(),
                source: driver.id(),
            }),
            writer: Arc::new(adapters::StoreWriter {
                store: self.store.clone(),
                agent_actor_id: self.primary_agent_actor_id.clone(),
                team_id: self.team_id.clone(),
            }),
            turns: Arc::new(adapters::AgentTurns {
                agent: self.acp.clone(),
                turn_timeout: std::time::Duration::from_secs(driver.caps().turn_timeout_secs),
            }),
            commands: Arc::new(adapters::GatewayCommands {
                agent: self.acp.clone(),
                store: self.store.clone(),
            }),
            approvals: Some(self.approvals.clone()),
            turn_start_deadline: crate::channels::core::TURN_START_DEADLINE,
        };
        Arc::new(sink::CoreSink {
            core: Arc::new(core),
            // A queued message is given one full turn to reach the front. Any
            // shorter and a message waiting behind a healthy long turn gets
            // dropped for being late.
            queue: Arc::new(
                crate::channels::session_queue::SessionQueue::with_message_timeout(
                    std::time::Duration::from_secs(driver.caps().turn_timeout_secs),
                ),
            ),
            driver,
            append_gates: Default::default(),
        })
    }

    /// The team these channels belong to. Used to build attachment bucket
    /// paths, which are team-scoped.
    pub fn team_id(&self) -> &str {
        &self.team_id
    }

    /// Override the workspace path the gateways will use (e.g. for tests or
    /// when the daemon wants channels to share a specific workspace's state).
    #[allow(dead_code)]
    pub fn with_workspace_path(mut self, workspace_path: impl Into<String>) -> Self {
        self.workspace_path = workspace_path.into();
        self
    }

    /// Start every channel whose `[channels.<name>]` section has `enabled = true`.
    ///
    /// Errors from individual channels are logged but do not abort startup of
    /// the remaining channels — running 4 out of 5 is better than 0 out of 5.
    pub async fn start_enabled(&self) -> anyhow::Result<()> {
        let mut running = self.running.lock().await;

        if let Some(c) = &self.cfg.channels.discord {
            if c.enabled {
                match self.start_discord(c).await {
                    Ok(g) => {
                        println!("[ChannelManager] discord started");
                        running.discord = Some(g);
                    }
                    Err(e) => eprintln!("[ChannelManager] discord start failed: {e}"),
                }
            }
        }

        if let Some(c) = &self.cfg.channels.wecom {
            if c.enabled {
                let mut approvers = c.approval_from.clone();
                approvers.extend(c.allow_from.iter().cloned());
                self.approvals.set_approvers(approvers);
                running.wecom = self.start_wecom_bots(c).await;
            }
        }

        if let Some(c) = &self.cfg.channels.feishu {
            if c.enabled {
                match self.start_feishu(c).await {
                    Ok(g) => {
                        println!("[ChannelManager] feishu started");
                        running.feishu = Some(g);
                    }
                    Err(e) => eprintln!("[ChannelManager] feishu start failed: {e}"),
                }
            }
        }

        if let Some(c) = &self.cfg.channels.kook {
            if c.enabled {
                match self.start_kook(c).await {
                    Ok(g) => {
                        println!("[ChannelManager] kook started");
                        running.kook = Some(g);
                    }
                    Err(e) => eprintln!("[ChannelManager] kook start failed: {e}"),
                }
            }
        }

        if let Some(c) = &self.cfg.channels.wechat {
            if c.enabled {
                match self.start_wechat(c).await {
                    Ok(g) => {
                        println!("[ChannelManager] wechat started");
                        running.wechat = Some(g);
                    }
                    Err(e) => eprintln!("[ChannelManager] wechat start failed: {e}"),
                }
            }
        }

        if let Some(c) = &self.cfg.channels.wechatpad {
            if c.enabled {
                match self.start_wechatpad(c).await {
                    Ok(g) => {
                        println!("[ChannelManager] wechatpad started");
                        running.wechatpad = Some(g);
                    }
                    Err(e) => {
                        eprintln!("[ChannelManager] wechatpad start failed: {e}");
                        running.wechatpad_start_error = Some(e.to_string());
                    }
                }
            }
        }

        if let Some(c) = &self.cfg.channels.email {
            if c.enabled {
                match self.start_email(c).await {
                    Ok(g) => {
                        println!("[ChannelManager] email started");
                        running.email = Some(g);
                    }
                    Err(e) => eprintln!("[ChannelManager] email start failed: {e}"),
                }
            }
        }

        if let Some(c) = &self.cfg.channels.seatalk {
            if c.enabled {
                let (started, errors) = self.start_seatalk_bots(c).await;
                running.seatalk = started;
                running.seatalk_start_errors = errors;
            }
        }

        Ok(())
    }

    /// Send a proactive message and/or file to a channel target. Called by
    /// `DaemonServer::handle_mcp_send` after parsing the binding URI from
    /// the bridging `amuxd mcp-server` subcommand.
    ///
    /// `target` shape is `user:<id>` or `chat:<id>`; per-channel adapters
    /// translate that into native IDs (for WeCom, `user` → single chat with
    /// chat_type=1, `chat` → group chat with chat_type=2; for SeaTalk,
    /// `user` → employee_code DM, `chat` → group_id). WeCom and SeaTalk are
    /// wired; other channels return an explanatory error until ported.
    ///
    /// Takes bytes, not a path (#933): this used to read the file off disk
    /// itself, which is how a file could reach a chat without ever becoming a
    /// session attachment. Now the only way to get an `OutboundMedia` is to
    /// have gone through the session write first, so the ordering is a
    /// property of the signature rather than of the caller remembering.
    ///
    /// `Ok` means the adapter accepted the send. For WeCom that includes a
    /// message parked in the in-memory outbox; [`SendOutcome::delivery`] says
    /// which. Callers that must not treat a queue as a delivery use
    /// [`Self::dispatch_send_outcome`].
    pub async fn dispatch_send(
        &self,
        channel: &str,
        target: &str,
        message: Option<&str>,
        media: Option<OutboundMedia>,
    ) -> anyhow::Result<()> {
        self.dispatch_send_outcome(channel, target, message, media)
            .await
            .map(|_| ())
    }

    /// [`Self::dispatch_send`], plus whether WeCom acked the text or only
    /// queued it. SeaTalk has no outbox, so a successful SeaTalk send is
    /// `sent`.
    pub async fn dispatch_send_outcome(
        &self,
        channel: &str,
        target: &str,
        message: Option<&str>,
        media: Option<OutboundMedia>,
    ) -> anyhow::Result<SendOutcome> {
        let running = self.running.lock().await;
        match channel {
            "wecom" => {
                // A send waits on WeCom's acks, for minutes with a large file.
                // The lock is only needed to pick the bot.
                drop(running);
                let (g, target) = self.wecom_route(target).await?;
                let bot_id = g.bot_id().await;
                let (kind, id) = parse_send_target(&target)?;
                let media: Option<(Vec<u8>, String)> = media.map(|m| (m.bytes, m.filename));
                let text = message.unwrap_or("");
                let result = match kind {
                    "user" => g.send_to_user_with_optional_media(id, text, media).await,
                    "chat" => g.send_to_chat_with_optional_media(id, text, media).await,
                    other => anyhow::bail!("unknown target kind: {other}"),
                };
                let delivery = result.map_err(|e| anyhow::anyhow!("wecom send: {e}"))?;
                Ok(SendOutcome {
                    delivery: delivery.as_str(),
                    bot_id: (!bot_id.is_empty()).then_some(bot_id),
                })
            }
            "seatalk" => {
                if running.seatalk.is_empty() {
                    anyhow::bail!("seatalk not running");
                }
                let (want_app, rest) = select_bot_target(target);
                let route = normalize_route(rest);
                let g = match want_app {
                    Some(want) => {
                        let mut found = None;
                        for gw in running.seatalk.iter() {
                            if gw.app_id().await == want {
                                found = Some(gw);
                                break;
                            }
                        }
                        found.ok_or_else(|| anyhow::anyhow!("no running seatalk bot '{want}'"))?
                    }
                    None if running.seatalk.len() == 1 => &running.seatalk[0],
                    None => anyhow::bail!(
                        "multiple SeaTalk bots are running; target must be bot:<app_id>/user:<id> or bot:<app_id>/chat:<id>"
                    ),
                };
                let (kind, id) = parse_send_target(&route)?;
                let text = message.unwrap_or("");
                if media.is_some() {
                    anyhow::bail!("seatalk: file send not supported yet");
                }
                let result = match kind {
                    "user" => g.send_to_user(id, text).await,
                    "chat" => g.send_to_chat(id, text).await,
                    other => anyhow::bail!("unknown target kind: {other}"),
                };
                result.map_err(|e| anyhow::anyhow!("seatalk send: {e}"))?;
                Ok(SendOutcome {
                    delivery: "sent",
                    bot_id: want_app.map(str::to_string),
                })
            }
            "feishu" | "discord" | "kook" | "wechat" | "wechatpad" | "email" => {
                anyhow::bail!(
                    "{channel}: send not yet implemented in v2; only WeCom/SeaTalk are wired"
                )
            }
            other => anyhow::bail!("unknown channel: {other}"),
        }
    }

    /// The running WeCom bot a target names, and the target without the bot.
    async fn wecom_route(&self, target: &str) -> anyhow::Result<(WeComGateway, String)> {
        let running = self.running.lock().await;
        let Some(first) = running.wecom.first() else {
            anyhow::bail!("wecom not running");
        };
        let (want_bot, rest) = select_bot_target(target);
        let rest = normalize_route(rest);
        let Some(want) = want_bot else {
            // Targets saved before they named a bot. Refusing them would stop
            // jobs that work today, so keep the old choice and say so.
            if running.wecom.len() > 1 {
                let bot_id = first.bot_id().await;
                tracing::warn!(
                    %bot_id,
                    "wecom target names no bot and several are running; using the first"
                );
            }
            return Ok((first.clone(), rest));
        };
        for gw in &running.wecom {
            if gw.bot_id().await == want {
                return Ok((gw.clone(), rest));
            }
        }
        anyhow::bail!("no running wecom bot '{want}'")
    }

    /// Show something the agent says to the chat whose turn it is running in
    /// that chat's open reply. False when the channel has no such reply, and
    /// the caller sends a message.
    pub async fn note_on_open_reply(&self, channel: &str, target: &str, text: &str) -> bool {
        if channel != "wecom" {
            return false;
        }
        let Ok((gateway, target)) = self.wecom_route(target).await else {
            return false;
        };
        match parse_send_target(&target) {
            Ok((_, id)) => gateway.note_on_open_reply(id, text).await,
            Err(_) => false,
        }
    }

    /// Snapshot which channels have reached their native connected state.
    /// Returned as a tuple of `(platform, connected, last_error)` in a stable order
    /// matching the six supported channels. Used by the `channel-status`
    /// sock command so the desktop UI can show per-channel state without
    /// reaching into gateway internals.
    pub async fn status_snapshot(&self) -> Vec<(&'static str, bool, Option<String>)> {
        let running = self.running.lock().await;
        let discord = match running.discord.as_ref() {
            Some(g) => {
                let status = g.get_status().await;
                (
                    status.status == GatewayStatus::Connected,
                    status.error_message,
                )
            }
            None => (false, None),
        };
        let wecom = {
            let mut connected = false;
            let mut err = None;
            for g in running.wecom.iter() {
                let s = g.get_status().await;
                connected |= s.status == WeComGatewayStatus::Connected;
                if err.is_none() {
                    err = s.error_message;
                }
            }
            (connected, err)
        };
        let feishu = match running.feishu.as_ref() {
            Some(g) => {
                let status = g.get_status().await;
                (
                    status.status == FeishuGatewayStatus::Connected,
                    status.error_message,
                )
            }
            None => (false, None),
        };
        let kook = match running.kook.as_ref() {
            Some(g) => {
                let status = g.get_status().await;
                (
                    status.status == KookGatewayStatus::Connected,
                    status.error_message,
                )
            }
            None => (false, None),
        };
        let wechat = match running.wechat.as_ref() {
            Some(g) => {
                let status = g.get_status().await;
                (
                    status.status == WeChatGatewayStatus::Connected,
                    status.error_message,
                )
            }
            None => (false, None),
        };
        let wechatpad = match running.wechatpad.as_ref() {
            Some(g) => {
                let status = g.get_status().await;
                (
                    status.status == WeChatPadGatewayStatus::Connected,
                    status.error_message,
                )
            }
            None => (false, running.wechatpad_start_error.clone()),
        };
        let email = match running.email.as_ref() {
            Some(g) => {
                let status = g.get_status().await;
                (
                    status.status == EmailGatewayStatus::Connected,
                    status.error_message,
                )
            }
            None => (false, None),
        };
        let seatalk = {
            let mut connected = false;
            let mut err = None;
            for g in running.seatalk.iter() {
                let s = g.get_status().await;
                connected |= s.status == SeaTalkGatewayStatus::Connected;
                if err.is_none() {
                    err = s.error_message;
                }
            }
            (connected, err)
        };

        vec![
            ("discord", discord.0, discord.1),
            ("wecom", wecom.0, wecom.1),
            ("feishu", feishu.0, feishu.1),
            ("kook", kook.0, kook.1),
            ("wechat", wechat.0, wechat.1),
            ("wechatpad", wechatpad.0, wechatpad.1),
            ("email", email.0, email.1),
            ("seatalk", seatalk.0, seatalk.1),
        ]
    }

    /// Per-bot WeCom status, including disconnect duration and outbox drops.
    pub async fn wecom_bots_status(&self) -> Vec<WeComBotStatusRow> {
        let running = self.running.lock().await;
        let mut out = Vec::new();
        for g in running.wecom.iter() {
            let s = g.get_status().await;
            out.push(WeComBotStatusRow {
                bot_id: g.bot_id().await,
                connected: s.status == WeComGatewayStatus::Connected,
                error: s.error_message,
                last_frame_at: s.last_frame_at,
                disconnected_secs: s.disconnected_secs,
                outbox_pending: s.outbox_pending,
                outbox_dropped_full: s.outbox_dropped_full,
                outbox_dropped_retries: s.outbox_dropped_retries,
            });
        }
        drop(running);
        for b in self.wecom_blocked.lock().await.iter() {
            if !out.iter().any(|row| row.bot_id == b.bot_id) {
                out.push(WeComBotStatusRow {
                    bot_id: b.bot_id.clone(),
                    connected: false,
                    error: Some(b.reason.clone()),
                    last_frame_at: None,
                    disconnected_secs: None,
                    outbox_pending: 0,
                    outbox_dropped_full: 0,
                    outbox_dropped_retries: 0,
                });
            }
        }
        out
    }

    /// Oldest last-frame timestamp among running WeCom bots. A bot that is
    /// still marked connected but has gone silent shows up here.
    pub async fn wecom_last_frame_at(&self) -> Option<String> {
        let running = self.running.lock().await;
        let mut oldest: Option<String> = None;
        for g in running.wecom.iter() {
            let Some(stamp) = g.get_status().await.last_frame_at else {
                continue;
            };
            oldest = Some(match oldest {
                Some(prev) if prev <= stamp => prev,
                _ => stamp,
            });
        }
        oldest
    }

    /// Per-bot SeaTalk status: `(app_id, connected, last_error)`.
    pub async fn seatalk_bots_status(&self) -> Vec<(String, bool, Option<String>)> {
        let running = self.running.lock().await;
        let mut out = Vec::new();
        for g in running.seatalk.iter() {
            let s = g.get_status().await;
            out.push((
                g.app_id().await,
                s.status == SeaTalkGatewayStatus::Connected,
                s.error_message,
            ));
        }
        for (app_id, error) in &running.seatalk_start_errors {
            out.push((app_id.clone(), false, Some(error.clone())));
        }
        out
    }

    /// Stop every running channel. A send that already picked its gateway may
    /// still hold a clone; its socket is gone, so it fails or queues.
    pub async fn shutdown(&self) {
        let mut running = std::mem::take(&mut *self.running.lock().await);
        if let Some(g) = running.discord.take() {
            g.shutdown().await;
        }
        for g in std::mem::take(&mut running.wecom) {
            g.shutdown().await;
        }
        if let Some(g) = running.feishu.take() {
            g.shutdown().await;
        }
        if let Some(g) = running.kook.take() {
            g.shutdown().await;
        }
        if let Some(g) = running.wechat.take() {
            g.shutdown().await;
        }
        if let Some(g) = running.wechatpad.take() {
            g.shutdown().await;
        }
        if let Some(g) = running.email.take() {
            g.shutdown().await;
        }
        for g in std::mem::take(&mut running.seatalk) {
            g.shutdown().await;
        }
    }

    // ----- per-channel constructors -----

    async fn start_discord(&self, c: &DiscordChannel) -> anyhow::Result<DiscordGateway> {
        let gw = DiscordGateway::new(
            self.acp.clone(),
            self.store.clone(),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
        );
        let mut cfg = DiscordConfig {
            enabled: true,
            token: c.bot_token.clone(),
            ..Default::default()
        };
        // Plumb optional default DM username into the DM allow-list when provided
        // so the operator can verify the bot answers DMs from at least themselves
        // without editing teamclu.json directly. Leave alone otherwise.
        if let Some(name) = &c.default_username {
            if !name.is_empty() {
                cfg.dm.allow_from.push(name.clone());
            }
        }
        gw.set_config(cfg).await;
        // Discord gains dedup, commands and long-answer splitting from the
        // core; the inline path had its own tracker and its own filters.
        gw.use_core_pipeline(self.core_sink_for(Arc::new(gw.as_driver().await)))
            .await;
        gw.start().await.map_err(|e| anyhow::anyhow!(e))?;
        Ok(gw)
    }

    /// Boot one `WeComGateway` (one WSS connection) per bot that has
    /// credentials. Per-bot workspace/agent/prompt are applied inside the
    /// shared `AgentHandle` via the bot_configs registry; the gateway itself
    /// only needs bot_id/secret/encoding_aes_key to connect.
    ///
    /// A bot with `enabled = false` still connects. WeCom keeps delivering to
    /// a bot the customer can still open, and dropping the socket only stops
    /// the turn — the next reconnect (or a socket that was never torn down)
    /// writes the DM into the old session and never answers. The driver
    /// refuses those messages before they are stored.
    async fn start_wecom_bots(&self, c: &WeComChannel) -> Vec<WeComGateway> {
        let mut started = Vec::new();
        let blocked = self.wecom_blocked.lock().await;
        for bot in c.resolved_bots() {
            if bot.bot_id.is_empty() || bot.secret.is_empty() {
                continue;
            }
            if let Some(b) = blocked.iter().find(|b| b.bot_id == bot.bot_id.trim()) {
                eprintln!(
                    "[ChannelManager] wecom bot {} not started: {}",
                    bot.bot_id, b.reason
                );
                continue;
            }
            started.extend(self.start_wecom_bot(c, &bot).await);
        }
        started
    }

    async fn start_wecom_bot(&self, c: &WeComChannel, bot: &WeComBot) -> Option<WeComGateway> {
        let gw = WeComGateway::new(
            self.acp.clone(),
            self.store.clone(),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
            self.workspace_path.clone(),
        );
        let cfg = WeComConfig {
            enabled: bot.enabled,
            bot_id: bot.bot_id.clone(),
            secret: bot.secret.clone(),
            encoding_aes_key: bot.encoding_aes_key.clone(),
            owner_id: None,
            bot_name: bot.bot_name.clone(),
            stream_max_secs: c.stream_max_secs,
            progress_frame_gap_secs: c.progress_frame_gap_secs,
            final_max_retries: c.final_max_retries,
            allow_from: c.allow_from.clone(),
            group_allow_from: c.group_allow_from.clone(),
            approval_from: c.approval_from.clone(),
        };
        gw.set_config(cfg).await;
        let outbox_path = crate::config::layout::team_state_dir(&self.team_id)
            .join(format!("wecom-outbox-{}.json", bot.bot_id.trim()));
        gw.set_outbox_path(outbox_path);
        // One pipeline for every channel; the gateway is left with the
        // protocol. Keep the same Arc the sink holds so MCP sends can
        // piggyback on an open stream bubble.
        let driver = Arc::new(gw.as_driver());
        gw.bind_live_driver(Arc::downgrade(&driver)).await;
        gw.use_core_pipeline(
            self.core_sink_for(driver as Arc<dyn teamclu_gateway::driver::ChannelDriver>),
        )
        .await;
        match gw.start().await {
            Ok(()) => {
                if bot.enabled {
                    println!("[ChannelManager] wecom bot {} started", bot.bot_id);
                } else {
                    println!(
                        "[ChannelManager] wecom bot {} connected to refuse inbound (disabled)",
                        bot.bot_id
                    );
                }
                Some(gw)
            }
            Err(e) => {
                eprintln!(
                    "[ChannelManager] wecom bot {} start failed: {e}",
                    bot.bot_id
                );
                None
            }
        }
    }

    async fn start_feishu(&self, c: &FeishuChannel) -> anyhow::Result<FeishuGateway> {
        let gw = FeishuGateway::new(
            self.acp.clone(),
            self.store.clone(),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
        );
        let cfg = FeishuConfig {
            enabled: true,
            app_id: c.app_id.clone(),
            app_secret: c.app_secret.clone(),
            chats: Default::default(),
        };
        gw.set_config(cfg).await;
        // Feishu gains streaming from this: it always could edit a sent
        // message, the inline path just never did.
        gw.use_core_pipeline(self.core_sink_for(Arc::new(gw.as_driver().await)))
            .await;
        gw.start().await.map_err(|e| anyhow::anyhow!(e))?;
        Ok(gw)
    }

    async fn start_kook(&self, c: &KookChannel) -> anyhow::Result<KookGateway> {
        let gw = KookGateway::new(
            self.acp.clone(),
            self.store.clone(),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
            self.workspace_path.clone(),
        );
        let cfg = KookConfig {
            enabled: true,
            token: c.bot_token.clone(),
            // Default DM mode = open; the operator can lock down via the
            // gateway crate's `teamclu.json` if desired. Until the manager
            // is wired to a richer config we let DMs through.
            dm: KookDmConfig {
                enabled: true,
                policy: "open".to_string(),
                allow_from: Vec::new(),
            },
            guilds: Default::default(),
        };
        gw.set_config(cfg).await;
        // KOOK gains dedup, commands and a per-channel turn timeout here; the
        // inline path had its own tracker and its own command handling.
        gw.use_core_pipeline(self.core_sink_for(Arc::new(gw.as_driver().await)))
            .await;
        gw.start().await.map_err(|e| anyhow::anyhow!(e))?;
        Ok(gw)
    }

    async fn start_wechat(&self, c: &WeChatChannel) -> anyhow::Result<WeChatGateway> {
        let gw = WeChatGateway::new(
            self.acp.clone(),
            self.store.clone(),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
            self.workspace_path.clone(),
        );
        let cfg = WeChatConfig {
            enabled: true,
            account_id: c.ilink_account.clone(),
            bot_token: c.ilink_token.clone(),
            ..Default::default()
        };
        gw.set_config(cfg).await;
        // WeChat gains dedup (it had none — iLink redelivery meant a repeat
        // turn), commands and a per-channel turn timeout.
        gw.use_core_pipeline(self.core_sink_for(Arc::new(gw.as_driver().await)))
            .await;
        gw.start().await.map_err(|e| anyhow::anyhow!(e))?;
        Ok(gw)
    }

    async fn start_wechatpad(&self, c: &WeChatPadChannel) -> anyhow::Result<WeChatPadGateway> {
        let mut gw = WeChatPadGateway::new();
        let defaults = WeChatPadConfig::default();
        gw.set_config(WeChatPadConfig {
            enabled: true,
            server_url: if c.server_url.trim().is_empty() {
                defaults.server_url
            } else {
                c.server_url.clone()
            },
            callback_port: if c.callback_port == 0 {
                defaults.callback_port
            } else {
                c.callback_port
            },
            account_wxid: c.account_wxid.clone(),
            login_at: c.login_at,
            dm_policy: c.dm_policy.clone(),
            allow_from: c.allow_from.clone(),
            group_policy: c.group_policy.clone(),
            group_allow_from: c.group_allow_from.clone(),
        })
        .await;
        gw.use_core_pipeline(self.core_sink_for(Arc::new(gw.as_driver().await)))
            .await;
        gw.start().await.map_err(|e| anyhow::anyhow!(e))?;
        Ok(gw)
    }

    async fn start_email(&self, c: &EmailChannel) -> anyhow::Result<EmailGateway> {
        let gw = EmailGateway::new(
            self.acp.clone(),
            self.store.clone(),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
        );
        // EmailGateway's IMAP/SMTP "Custom" provider mode maps directly onto
        // the daemon-side EmailChannel primitive fields. Gmail OAuth flow
        // remains a Tauri-side concern and is not exposed via daemon.toml.
        let cfg = EmailConfig {
            enabled: true,
            provider: EmailProvider::Custom,
            imap_server: c.imap_host.clone(),
            imap_port: c.imap_port,
            smtp_server: c.smtp_host.clone(),
            smtp_port: c.smtp_port,
            username: c.imap_user.clone(),
            password: c.imap_pass.clone(),
            allowed_senders: c.allowed_senders.clone(),
            ..Default::default()
        };
        gw.set_workspace_path(&self.workspace_path).await;
        gw.set_config(cfg).await;
        // Email gains commands, one dedup mechanism instead of its own UID
        // watermark, and a 900s turn timeout — the IM-shaped 180s would abandon
        // a normal mail round trip.
        gw.use_core_pipeline(self.core_sink_for(Arc::new(gw.as_driver().await)))
            .await;
        gw.start().await.map_err(|e| anyhow::anyhow!(e))?;
        Ok(gw)
    }

    /// One `SeaTalkGateway` (one app, one socket) per enabled bot. A bot that
    /// cannot start is logged and skipped so the others still connect.
    async fn start_seatalk_bots(
        &self,
        c: &SeaTalkChannel,
    ) -> (Vec<SeaTalkGateway>, Vec<(String, String)>) {
        let mut started = Vec::new();
        let mut errors = Vec::new();
        let cursors = open_seatalk_cursors();
        for bot in c.resolved_bots().into_iter().filter(|b| b.enabled) {
            if bot.app_id.is_empty() || bot.app_secret.is_empty() {
                let message = "app id and app secret are required".to_string();
                eprintln!(
                    "[ChannelManager] seatalk bot {} skipped: {message}",
                    bot.app_id
                );
                errors.push((bot.app_id.clone(), message));
                continue;
            }
            let gw = SeaTalkGateway::new(
                self.acp.clone(),
                self.store.clone(),
                self.team_id.clone(),
                self.primary_agent_actor_id.clone(),
                self.agent_owner_actor_ids.clone(),
            );
            let cfg = SeaTalkConfig {
                enabled: true,
                app_id: bot.app_id.clone(),
                app_secret: bot.app_secret.clone(),
                mode: if c.mode.is_empty() {
                    "websocket".to_string()
                } else {
                    c.mode.clone()
                },
                dm_policy: if c.dm_policy.is_empty() {
                    "open".to_string()
                } else {
                    c.dm_policy.clone()
                },
                allow_from: c.allow_from.clone(),
                group_policy: if c.group_policy.is_empty() {
                    "open".to_string()
                } else {
                    c.group_policy.clone()
                },
                group_allow_from: c.group_allow_from.clone(),
                ..Default::default()
            };
            let dm_thread = cfg.dm_thread_session;
            let group_thread = cfg.group_thread_session;
            gw.set_config(cfg).await;
            if let Some(cursors) = &cursors {
                gw.set_cursor_store(cursors.clone()).await;
            }
            gw.use_core_pipeline(
                self.core_sink_for(Arc::new(
                    gw.as_driver()
                        .await
                        .with_thread_sessions(dm_thread, group_thread),
                )),
            )
            .await;
            match gw.start().await {
                Ok(()) => {
                    println!("[ChannelManager] seatalk bot {} started", bot.app_id);
                    started.push(gw);
                }
                Err(e) => {
                    eprintln!(
                        "[ChannelManager] seatalk bot {} start failed: {e}",
                        bot.app_id
                    );
                    errors.push((bot.app_id.clone(), e.to_string()));
                }
            }
        }
        (started, errors)
    }
}

fn open_seatalk_cursors() -> Option<Arc<teamclu_gateway::seatalk::CursorStore>> {
    let path = crate::config::layout::active_state_dir().join("seatalk-thread-cursors.json");
    match teamclu_gateway::seatalk::CursorStore::open(&path) {
        Ok(store) => {
            println!(
                "[ChannelManager] seatalk thread cursors at {}",
                path.display()
            );
            Some(Arc::new(store))
        }
        Err(error) => {
            eprintln!(
                "[ChannelManager] seatalk thread cursors unavailable ({}): {error}",
                path.display()
            );
            None
        }
    }
}

/// Choose which bot gateway handles a send. A `bot:<id>/<rest>` prefix pins
/// a specific bot. WeCom falls back to the first running bot; SeaTalk falls
/// back only when exactly one bot is running.
fn select_bot_target(target: &str) -> (Option<&str>, &str) {
    if let Some(rest) = target.strip_prefix("bot:") {
        if let Some((bot_id, rest)) = rest.split_once('/') {
            return (Some(bot_id), rest);
        }
    }
    (None, target)
}

/// Cron and the settings form say `single:` / `group:`. The send path says
/// `user:` / `chat:`. Accept both once the bot prefix is peeled off.
fn normalize_route(target: &str) -> String {
    if let Some(id) = target.strip_prefix("single:") {
        return format!("user:{id}");
    }
    if let Some(id) = target.strip_prefix("group:") {
        return format!("chat:{id}");
    }
    target.to_string()
}

/// Parse a `user:<id>` / `chat:<id>` target string into `(kind, id)`.
///
/// Rejects an empty id as defense-in-depth: `handle_mcp_send` already gates
/// placeholder routes (issue #549), but this is the last hop before the WeCom
/// API and must never forward a `chat:`/`user:` with no id.
fn parse_send_target(target: &str) -> anyhow::Result<(&str, &str)> {
    let (kind, id) = target.split_once(':').ok_or_else(|| {
        anyhow::anyhow!("target must be 'user:<id>' or 'chat:<id>', got: {target}")
    })?;
    if id.trim().is_empty() {
        anyhow::bail!("target '{target}' has an empty id");
    }
    Ok((kind, id))
}

#[cfg(test)]
mod tests {
    use super::{
        normalize_route, parse_send_target, select_bot_target, BlockedBot, LeaseRefusal, LeaseRetry,
    };

    #[test]
    fn a_held_bot_is_asked_for_only_until_a_stale_lease_would_expire() {
        let conflict = BlockedBot::new("b".into(), LeaseRefusal::Conflict("taken".into()));
        assert!(matches!(conflict.retry, LeaseRetry::Until(_)));
        let offline = BlockedBot::new("b".into(), LeaseRefusal::Unavailable("down".into()));
        assert!(matches!(offline.retry, LeaseRetry::UntilAnswered));
    }

    #[test]
    fn select_bot_target_strips_bot_prefix() {
        let (bot, rest) = select_bot_target("bot:botA/user:alice");
        assert_eq!(bot, Some("botA"));
        assert_eq!(parse_send_target(rest).unwrap(), ("user", "alice"));
        let (bot2, rest2) = select_bot_target("user:bob");
        assert_eq!(bot2, None);
        assert_eq!(rest2, "user:bob");
    }

    #[test]
    fn seatalk_route_accepts_cron_single_and_group() {
        assert_eq!(normalize_route("single:E1"), "user:E1");
        assert_eq!(normalize_route("group:g1"), "chat:g1");
        let (bot, rest) = select_bot_target("bot:app-1/group:g1");
        assert_eq!(bot, Some("app-1"));
        assert_eq!(
            parse_send_target(&normalize_route(rest)).unwrap(),
            ("chat", "g1")
        );
    }

    #[test]
    fn parses_user_target() {
        assert_eq!(parse_send_target("user:alice").unwrap(), ("user", "alice"));
    }

    #[test]
    fn parses_chat_target() {
        assert_eq!(
            parse_send_target("chat:wrkgrp_123").unwrap(),
            ("chat", "wrkgrp_123")
        );
    }

    #[test]
    fn rejects_unstructured_target() {
        assert!(parse_send_target("alice").is_err());
    }
}
