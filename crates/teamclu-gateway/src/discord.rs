use serenity::all::{
    async_trait, Client, Command, CommandOptionType, Context, CreateCommand, CreateCommandOption,
    CreateInteractionResponse, CreateInteractionResponseMessage, EditInteractionResponse,
    EventHandler, GatewayIntents, Interaction, Message, Ready,
};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot, RwLock};

use crate::config::{DiscordConfig, GatewayStatus, GatewayStatusResponse};

use crate::{i18n, AgentHandle, ChannelStore, FilterResult};

/// Discord bot handler
pub struct DiscordHandler {
    config: Arc<RwLock<DiscordConfig>>,
    agent: Arc<dyn AgentHandle>,
    store: Arc<dyn ChannelStore>,
    team_id: String,
    primary_agent_actor_id: String,
    agent_owner_actor_ids: Vec<String>,
    status_tx: mpsc::Sender<GatewayStatusResponse>,
    bot_user_id: Arc<RwLock<Option<u64>>>,
    /// Pending question store for question forwarding
    pending_questions: Arc<super::PendingQuestionStore>,
    /// Set once the daemon wires the core pipeline; the inline path is skipped.
    inbound_sink: Option<Arc<dyn crate::driver::InboundSink>>,
}

impl DiscordHandler {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        config: Arc<RwLock<DiscordConfig>>,
        agent: Arc<dyn AgentHandle>,
        store: Arc<dyn ChannelStore>,
        team_id: String,
        primary_agent_actor_id: String,
        agent_owner_actor_ids: Vec<String>,
        status_tx: mpsc::Sender<GatewayStatusResponse>,
        pending_questions: Arc<super::PendingQuestionStore>,
        inbound_sink: Option<Arc<dyn crate::driver::InboundSink>>,
    ) -> Self {
        Self {
            config,
            agent,
            store,
            team_id,
            primary_agent_actor_id,
            agent_owner_actor_ids,
            status_tx,
            bot_user_id: Arc::new(RwLock::new(None)),
            pending_questions,
            inbound_sink,
        }
    }

    /// Update gateway status
    async fn update_status(&self, status: GatewayStatusResponse) {
        let _ = self.status_tx.send(status).await;
    }
}

impl DiscordHandler {
    /// Check if a message should be processed based on config
    async fn should_process_message(&self, msg: &Message) -> FilterResult {
        // Ignore bot messages
        if msg.author.bot {
            return FilterResult::Ignore;
        }

        let config = self.config.read().await;

        // Check if it's a DM
        if msg.guild_id.is_none() {
            return self
                .check_dm_allowed(&config, &msg.author.id.to_string())
                .await;
        }

        // It's a guild message
        let guild_id = msg.guild_id.unwrap().to_string();
        let channel_id = msg.channel_id.to_string();

        self.check_guild_allowed(&config, &guild_id, &channel_id, msg)
            .await
    }

    /// Check if DM is allowed for this user
    async fn check_dm_allowed(&self, config: &DiscordConfig, user_id: &str) -> FilterResult {
        if !config.dm.enabled {
            return FilterResult::Ignore;
        }

        match config.dm.policy.as_str() {
            "open" => FilterResult::Allow,
            "allowlist" => {
                if config.dm.allow_from.contains(&user_id.to_string())
                    || config.dm.allow_from.contains(&"*".to_string())
                {
                    FilterResult::Allow
                } else {
                    FilterResult::UserNotAllowed
                }
            }
            _ => FilterResult::Allow,
        }
    }

    /// Check if guild/channel message is allowed
    async fn check_guild_allowed(
        &self,
        config: &DiscordConfig,
        guild_id: &str,
        channel_id: &str,
        msg: &Message,
    ) -> FilterResult {
        println!(
            "[Discord] check_guild_allowed: guild_id={}, channel_id={}",
            guild_id, channel_id
        );
        println!(
            "[Discord] Available guilds in config: {:?}",
            config.guilds.keys().collect::<Vec<_>>()
        );

        // Check wildcard guild config first
        let guild_config = config
            .guilds
            .get(guild_id)
            .or_else(|| config.guilds.get("*"));

        let guild_config = match guild_config {
            Some(c) => {
                println!("[Discord] Found guild config");
                c
            }
            None => {
                println!("[Discord] No guild config found for {}", guild_id);
                return FilterResult::ChannelNotConfigured;
            }
        };

        // Check if user is in guild allowlist (if specified)
        if !guild_config.users.is_empty() {
            let user_id = msg.author.id.to_string();
            println!(
                "[Discord] Checking user {} against allowlist: {:?}",
                user_id, guild_config.users
            );
            if !guild_config.users.contains(&user_id)
                && !guild_config.users.contains(&"*".to_string())
            {
                println!("[Discord] User not in allowlist");
                return FilterResult::UserNotAllowed;
            }
        }

        // Check channel config
        println!(
            "[Discord] Available channels in config: {:?}",
            guild_config.channels.keys().collect::<Vec<_>>()
        );
        let channel_config = guild_config
            .channels
            .get(channel_id)
            .or_else(|| guild_config.channels.get("*"));

        let (allow, require_mention) = match channel_config {
            Some(c) => {
                println!("[Discord] Found channel config: allow={}", c.allow);
                (
                    c.allow,
                    c.require_mention.unwrap_or(guild_config.require_mention),
                )
            }
            None => {
                println!("[Discord] No channel config found");
                // If no channel config and guild has channels specified, deny
                if !guild_config.channels.is_empty() {
                    println!("[Discord] Guild has channels but none match, denying");
                    return FilterResult::ChannelNotConfigured;
                }
                // Use guild-level require_mention
                (true, guild_config.require_mention)
            }
        };

        if !allow {
            println!("[Discord] Channel not allowed");
            return FilterResult::ChannelNotConfigured;
        }

        // Check if mention is required
        if require_mention {
            let bot_id = self.bot_user_id.read().await;
            if let Some(id) = *bot_id {
                let mentioned = msg.mentions_user_id(id);
                println!(
                    "[Discord] Require mention: bot_id={}, mentioned={}",
                    id, mentioned
                );
                if mentioned {
                    return FilterResult::Allow;
                } else {
                    return FilterResult::Ignore;
                }
            }
            println!("[Discord] Require mention but no bot_id");
            return FilterResult::Ignore;
        }

        println!("[Discord] Message allowed");
        FilterResult::Allow
    }
}

#[async_trait]
impl EventHandler for DiscordHandler {
    async fn message(&self, ctx: Context, msg: Message) {
        let message_id = msg.id.get();
        println!(
            "[Discord] Received message {} from {}: {}",
            message_id, msg.author.name, msg.content
        );

        // Check if this is a reply to a pending question
        if let Some(ref referenced) = msg.referenced_message {
            let ref_id = referenced.id.to_string();
            if let Some(entry) = self.pending_questions.take(&ref_id).await {
                let answer_text = msg.content.clone();
                let _ = entry.answer_tx.send(answer_text);
                println!(
                    "[Discord] Question {} answered via reply",
                    entry.question_id
                );
                return;
            }
        }

        // Check for /answer command — routes reply to the most recent pending question
        if let Some(answer_text) = super::PendingQuestionStore::parse_answer_command(&msg.content) {
            let locale = i18n::locale();
            if let Some(qid) = self.pending_questions.try_answer(answer_text).await {
                println!(
                    "[Discord] Question {} answered via /answer: {}",
                    qid, answer_text
                );
                let _ = msg
                    .reply(
                        &ctx.http,
                        &i18n::t(i18n::MsgKey::AnswerSubmitted(answer_text), locale),
                    )
                    .await;
            } else {
                let _ = msg
                    .reply(
                        &ctx.http,
                        &i18n::t(i18n::MsgKey::NoPendingQuestions, locale),
                    )
                    .await;
            }
            return;
        }

        // Everything a session needs happens in the core: dedup, the
        // allowlists that used to be `should_process_message`, commands,
        // writing, and the turn itself.
        // The allowlist stays here, not in the core: it is per-channel config
        // and the core has no policy layer. Dropping it when the inline turn
        // path went away would have quietly opened the bot to everyone.
        match self.should_process_message(&msg).await {
            FilterResult::Allow => {}
            FilterResult::UserNotAllowed => {
                let _ = msg.reply(
                    &ctx.http,
                    "Sorry, you are not authorized to use this bot. Please contact the administrator to request access."
                ).await;
                return;
            }
            FilterResult::ChannelNotConfigured => {
                let _ = msg.reply(
                    &ctx.http,
                    "This channel is not configured for the bot. Please ask the administrator to add this server/channel in TeamClu settings."
                ).await;
                return;
            }
            FilterResult::Ignore => return,
        }

        let Some(sink) = self.inbound_sink.clone() else {
            println!("[Discord] no core pipeline wired; dropping message {message_id}");
            return;
        };
        let bot_id = *self.bot_user_id.read().await;
        match normalize_message(&msg, bot_id) {
            Some(inbound) => sink.accept(inbound).await,
            None => println!("[Discord] message {message_id} carried nothing actionable"),
        }
    }

    async fn ready(&self, ctx: Context, ready: Ready) {
        println!("Discord bot connected as {}", ready.user.name);

        // Store bot user ID
        {
            let mut bot_id = self.bot_user_id.write().await;
            *bot_id = Some(ready.user.id.get());
        }

        // Register global slash commands
        println!("[Discord] Registering slash commands...");
        let commands = vec![
            CreateCommand::new("reset").description("Reset the current chat session with the AI"),
            CreateCommand::new("model")
                .description("View current model or switch to a different model")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "name",
                        "Model to switch to (format: provider/model)",
                    )
                    .required(false),
                ),
            CreateCommand::new("stop").description("Stop the current session's processing"),
            CreateCommand::new("sessions")
                .description("List recent sessions or switch to a session by number")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::Integer,
                        "number",
                        "Session number to switch to (from the list)",
                    )
                    .required(false),
                ),
            CreateCommand::new("help")
                .description("Show available commands and how to use the bot"),
        ];

        match Command::set_global_commands(&ctx.http, commands).await {
            Ok(cmds) => {
                println!(
                    "[Discord] Registered {} slash commands: {:?}",
                    cmds.len(),
                    cmds.iter().map(|c| &c.name).collect::<Vec<_>>()
                );
            }
            Err(e) => {
                println!("[Discord] Failed to register slash commands: {}", e);
            }
        }

        // Update status
        let guilds: Vec<String> = ready.guilds.iter().map(|g| g.id.to_string()).collect();

        self.update_status(GatewayStatusResponse {
            status: GatewayStatus::Connected,
            discord_connected: true,
            error_message: None,
            connected_guilds: guilds,
            bot_username: Some(ready.user.name.clone()),
        })
        .await;
    }

    async fn interaction_create(&self, ctx: Context, interaction: Interaction) {
        if let Interaction::Command(command) = interaction {
            println!("[Discord] Received slash command: {}", command.data.name);

            // Defer the response first to avoid the 3-second timeout.
            // This shows "Bot is thinking..." to the user.
            let defer = CreateInteractionResponse::Defer(
                CreateInteractionResponseMessage::new().ephemeral(true),
            );
            if let Err(e) = command.create_response(&ctx.http, defer).await {
                println!("[Discord] Failed to defer slash command: {}", e);
                return;
            }

            let locale = i18n::locale();

            // Registered application commands feed the same table as typed
            // ones: the command name is the command, and its single option (if
            // any) is the argument. Nothing here knows which commands exist —
            // that list lives in `commands::parse_meta`.
            let name = command.data.name.as_str();
            let arg = command
                .data
                .options
                .iter()
                .find_map(|opt| match &opt.value {
                    serenity::all::CommandDataOptionValue::String(s) => {
                        let t = s.trim();
                        (!t.is_empty()).then(|| t.to_string())
                    }
                    serenity::all::CommandDataOptionValue::Integer(n) => Some(n.to_string()),
                    _ => None,
                });

            let content = if crate::commands::needs_session(name) {
                // For /stop /reset /model we need a resolved acp_session_id.
                // Build the binding and ensure session exist.
                let bot_id_value = *self.bot_user_id.read().await;
                let application_id = match bot_id_value {
                    Some(id) => id.to_string(),
                    None => match ctx.http.get_current_user().await {
                        Ok(user) => user.id.to_string(),
                        Err(e) => {
                            let edit = EditInteractionResponse::new()
                                .content(format!("Error: bot not ready: {}", e));
                            let _ = command.edit_response(&ctx.http, edit).await;
                            return;
                        }
                    },
                };
                let binding =
                    crate::binding::discord(&application_id, &command.channel_id.to_string());
                let urn = crate::binding::urn_discord_user(&command.user.id.to_string());
                let display = command.user.name.clone();

                let external_actor_id = match self
                    .store
                    .ensure_external_actor(&self.team_id, "discord", &urn, &display)
                    .await
                {
                    Ok(id) => id,
                    Err(e) => {
                        let edit =
                            EditInteractionResponse::new().content(format!("Error (actor): {}", e));
                        let _ = command.edit_response(&ctx.http, edit).await;
                        return;
                    }
                };

                let is_dm = command.guild_id.is_none();
                let session_title = if is_dm {
                    format!("Discord DM: {}", display)
                } else {
                    format!("Discord: #{}", command.channel_id)
                };

                let outcome = match self
                    .store
                    .ensure_session(
                        &self.team_id,
                        &binding,
                        &session_title,
                        &self.primary_agent_actor_id,
                        &self.agent_owner_actor_ids,
                        std::slice::from_ref(&external_actor_id),
                    )
                    .await
                {
                    Ok(o) => o,
                    Err(e) => {
                        let edit = EditInteractionResponse::new()
                            .content(format!("Error (session): {}", e));
                        let _ = command.edit_response(&ctx.http, edit).await;
                        return;
                    }
                };

                crate::commands::run_slash(
                    name,
                    arg.as_deref(),
                    self.agent.as_ref(),
                    self.store.as_ref(),
                    &outcome.acp_session_id,
                    locale,
                )
                .await
                .unwrap_or(None)
                .unwrap_or_else(|| {
                    i18n::t(i18n::MsgKey::UnknownCommand(&format!("/{name}")), locale)
                })
            } else {
                crate::commands::run_slash(
                    name,
                    arg.as_deref(),
                    self.agent.as_ref(),
                    self.store.as_ref(),
                    &String::new(),
                    locale,
                )
                .await
                .unwrap_or(None)
                .unwrap_or_else(|| {
                    i18n::t(i18n::MsgKey::UnknownCommand(&format!("/{name}")), locale)
                })
            };

            // Edit the deferred response with the actual content
            let edit = EditInteractionResponse::new().content(content);
            if let Err(e) = command.edit_response(&ctx.http, edit).await {
                println!("[Discord] Failed to edit slash command response: {}", e);
            }
        }
    }
}

/// Split a message into chunks that fit Discord's limit
fn split_message(content: &str, max_len: usize) -> Vec<String> {
    if content.len() <= max_len {
        return vec![content.to_string()];
    }

    let mut chunks = Vec::new();
    let mut current = String::new();

    for line in content.lines() {
        if current.len() + line.len() + 1 > max_len {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
            }
            // If single line is too long, split it
            if line.len() > max_len {
                let mut remaining = line;
                while remaining.len() > max_len {
                    let (chunk, rest) = remaining.split_at(max_len);
                    chunks.push(chunk.to_string());
                    remaining = rest;
                }
                current = remaining.to_string();
            } else {
                current = line.to_string();
            }
        } else {
            if !current.is_empty() {
                current.push('\n');
            }
            current.push_str(line);
        }
    }

    if !current.is_empty() {
        chunks.push(current);
    }

    chunks
}

/// Discord gateway manager
pub struct DiscordGateway {
    config: Arc<RwLock<DiscordConfig>>,
    pub agent: Arc<dyn AgentHandle>,
    pub store: Arc<dyn ChannelStore>,
    pub team_id: String,
    pub primary_agent_actor_id: String,
    pub agent_owner_actor_ids: Vec<String>,
    shutdown_tx: Arc<RwLock<Option<oneshot::Sender<()>>>>,
    status: Arc<RwLock<GatewayStatusResponse>>,
    /// Track if gateway is currently running
    is_running: Arc<RwLock<bool>>,
    /// Pending question store for question forwarding
    pending_questions: Arc<super::PendingQuestionStore>,
    inbound_sink: Arc<RwLock<Option<Arc<dyn crate::driver::InboundSink>>>>,
}

impl DiscordGateway {
    pub fn new(
        agent: Arc<dyn AgentHandle>,
        store: Arc<dyn ChannelStore>,
        team_id: String,
        primary_agent_actor_id: String,
        agent_owner_actor_ids: Vec<String>,
    ) -> Self {
        Self {
            config: Arc::new(RwLock::new(DiscordConfig::default())),
            agent,
            store,
            team_id,
            primary_agent_actor_id,
            agent_owner_actor_ids,
            shutdown_tx: Arc::new(RwLock::new(None)),
            status: Arc::new(RwLock::new(GatewayStatusResponse::default())),
            is_running: Arc::new(RwLock::new(false)),
            pending_questions: Arc::new(super::PendingQuestionStore::new()),
            inbound_sink: Arc::new(RwLock::new(None)),
        }
    }

    /// Hand inbound messages to the core instead of the inline handler.
    pub async fn use_core_pipeline(&self, sink: Arc<dyn crate::driver::InboundSink>) {
        *self.inbound_sink.write().await = Some(sink);
    }

    /// A driver for the core to render replies through.
    pub async fn as_driver(&self) -> DiscordDriver {
        DiscordDriver::new(self.config.read().await.token.clone())
    }

    /// Update the configuration
    pub async fn set_config(&self, config: DiscordConfig) {
        let mut cfg = self.config.write().await;
        *cfg = config;
    }

    /// Get current configuration
    #[allow(dead_code)]
    pub async fn get_config(&self) -> DiscordConfig {
        self.config.read().await.clone()
    }

    /// Get current status
    pub async fn get_status(&self) -> GatewayStatusResponse {
        self.status.read().await.clone()
    }

    /// Start the Discord bot
    pub async fn start(&self) -> Result<(), String> {
        let config = self.config.read().await.clone();

        if !config.enabled {
            return Err("Discord is not enabled".to_string());
        }

        if config.token.is_empty() {
            return Err("Discord bot token is not configured".to_string());
        }

        // Check if already running using is_running flag
        {
            let mut is_running = self.is_running.write().await;
            if *is_running {
                return Err("Discord gateway is already running".to_string());
            }
            // Mark as running immediately to prevent race conditions
            *is_running = true;
        }

        // Update status to connecting
        {
            let mut status = self.status.write().await;
            status.status = GatewayStatus::Connecting;
        }

        // Create status channel
        let (status_tx, mut status_rx) = mpsc::channel::<GatewayStatusResponse>(10);
        let status_clone = Arc::clone(&self.status);

        // Spawn status updater
        tokio::spawn(async move {
            while let Some(new_status) = status_rx.recv().await {
                let mut status = status_clone.write().await;
                *status = new_status;
            }
        });

        // Create handler
        let handler = DiscordHandler::new(
            Arc::clone(&self.config),
            Arc::clone(&self.agent),
            Arc::clone(&self.store),
            self.team_id.clone(),
            self.primary_agent_actor_id.clone(),
            self.agent_owner_actor_ids.clone(),
            status_tx,
            Arc::clone(&self.pending_questions),
            self.inbound_sink.read().await.clone(),
        );

        // Build client
        let intents = GatewayIntents::GUILD_MESSAGES
            | GatewayIntents::DIRECT_MESSAGES
            | GatewayIntents::MESSAGE_CONTENT;

        let mut client = Client::builder(&config.token, intents)
            .event_handler(handler)
            .await
            .map_err(|e| format!("Failed to create Discord client: {}", e))?;

        // Create shutdown channel
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        {
            let mut tx = self.shutdown_tx.write().await;
            *tx = Some(shutdown_tx);
        }

        let status_clone = Arc::clone(&self.status);
        let is_running_clone = Arc::clone(&self.is_running);

        // Clone shard_manager so we can shut down the websocket properly
        let shard_manager = client.shard_manager.clone();

        // Spawn the client
        tokio::spawn(async move {
            tokio::select! {
                result = client.start() => {
                    if let Err(e) = result {
                        eprintln!("Discord client error: {}", e);
                        let mut status = status_clone.write().await;
                        *status = GatewayStatusResponse {
                            status: GatewayStatus::Error,
                            discord_connected: false,
                            error_message: Some(e.to_string()),
                            connected_guilds: Vec::new(),
                            bot_username: None,
                        };
                    }
                }
                _ = &mut shutdown_rx => {
                    println!("[Discord] Gateway shutdown requested, closing shards...");
                    shard_manager.shutdown_all().await;
                    println!("[Discord] All shards shut down");
                    let mut status = status_clone.write().await;
                    *status = GatewayStatusResponse::default();
                }
            }
            // Mark as not running when client stops
            let mut is_running = is_running_clone.write().await;
            *is_running = false;
            println!("[Discord] Gateway stopped, is_running set to false");
        });

        Ok(())
    }

    /// Stop the Discord bot
    pub async fn stop(&self) -> Result<(), String> {
        // Check if running
        let running = *self.is_running.read().await;
        if !running {
            return Err("Discord gateway is not running".to_string());
        }

        let mut shutdown = self.shutdown_tx.write().await;
        if let Some(tx) = shutdown.take() {
            let _ = tx.send(());

            // Wait for the spawned task to finish (is_running becomes false)
            for _ in 0..50 {
                tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                if !*self.is_running.read().await {
                    break;
                }
            }

            // Force reset state in case the wait timed out
            {
                let mut is_running = self.is_running.write().await;
                *is_running = false;
            }
            {
                let mut status = self.status.write().await;
                *status = GatewayStatusResponse::default();
            }

            println!("[Discord] Gateway fully stopped");
            Ok(())
        } else {
            // Shouldn't happen, but reset state anyway
            let mut is_running = self.is_running.write().await;
            *is_running = false;
            Err("Discord gateway shutdown channel not found".to_string())
        }
    }

    /// Consuming shutdown used by the amuxd channel manager.
    /// Delegates to `stop()`; failures are logged but not propagated since
    /// the manager is tearing the gateway down anyway.
    pub async fn shutdown(self) {
        if let Err(e) = self.stop().await {
            eprintln!("[Discord] shutdown: {e}");
        }
    }
}

impl Clone for DiscordGateway {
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
            pending_questions: Arc::clone(&self.pending_questions),
            inbound_sink: Arc::clone(&self.inbound_sink),
        }
    }
}

// ==================== Transport driver (core pipeline) ====================

fn discord_caps() -> crate::driver::ChannelCaps {
    crate::driver::ChannelCaps {
        // Discord can edit a message it sent, but this driver does not hold the
        // http context needed to do it from `update`. Claiming the capability
        // would stream edits into an error, so it stays false until it is real.
        streaming_edit: false,
        media_upload: false,
        interactive: false,
        threading: crate::driver::Threading::ReplyTo,
        // Discord's hard limit is 2000; `split_message` exists for exactly this.
        max_chars: 2000,
        turn_timeout_secs: 180,
    }
}

/// Normalize a Discord message into the shape the core consumes.
///
/// `bot_id` strips the bot's own mention — it is connection state (set in
/// `ready()`), not a property of the message.
fn normalize_message(msg: &Message, bot_id: Option<u64>) -> Option<crate::driver::InboundMessage> {
    if msg.author.bot {
        return None;
    }
    let mut content = msg.content.clone();
    if let Some(id) = bot_id {
        content = content
            .replace(&format!("<@{id}>",), "")
            .replace(&format!("<@!{id}>"), "")
            .trim()
            .to_string();
    }
    let is_dm = msg.guild_id.is_none();
    // No bot id means `ready()` has not landed yet. The binding is scoped by
    // it, so an empty one would open a *different* session for this channel
    // and every later message would resolve elsewhere — silently. The inline
    // path guarded this explicitly; dropping the message is the same call.
    let Some(application_id) = bot_id.map(|id| id.to_string()) else {
        println!(
            "[Discord] bot id not known yet; dropping message {}",
            msg.id.get()
        );
        return None;
    };

    Some(crate::driver::InboundMessage {
        conversation: crate::driver::Conversation {
            channel: "discord",
            // The application id is what the binding is scoped by, and it is
            // only known once connected — carry it rather than re-fetching.
            bot_id: Some(application_id),
            kind: if is_dm {
                crate::driver::ConversationKind::Direct
            } else {
                crate::driver::ConversationKind::Group
            },
            id: msg.channel_id.get().to_string(),
        },
        sender: crate::driver::ExternalSender {
            external_id: msg.author.id.get().to_string(),
            display_name: msg.author.name.clone(),
            email: None,
        },
        external_message_id: msg.id.get().to_string(),
        text: content,
        attachments: Vec::new(),
        // A DM is addressed by definition; in a guild the gateway only receives
        // what its intents allow, which is what the inline path relied on too.
        addressed_to_bot: true,
        quoted_text: msg
            .referenced_message
            .as_ref()
            .map(|r| r.content.clone())
            .filter(|c| !c.is_empty())
            .map(crate::driver::QuotedText::Ready),
        context_prefix: None,
        after_persisted: None,
        reply_context: Some(msg.id.get().to_string()),
    })
}

/// Discord as a transport driver.
pub struct DiscordDriver {
    token: String,
}

impl DiscordDriver {
    pub fn new(token: String) -> Self {
        Self { token }
    }
}

#[async_trait::async_trait]
impl crate::driver::ChannelDriver for DiscordDriver {
    fn id(&self) -> crate::driver::ChannelId {
        "discord"
    }

    fn caps(&self) -> crate::driver::ChannelCaps {
        discord_caps()
    }

    fn binding(&self, conversation: &crate::driver::Conversation) -> String {
        crate::binding::discord(
            conversation.bot_id.as_deref().unwrap_or_default(),
            &conversation.id,
        )
    }

    fn sender_urn(
        &self,
        _conversation: &crate::driver::Conversation,
        sender: &crate::driver::ExternalSender,
    ) -> String {
        crate::binding::urn_discord_user(&sender.external_id)
    }

    fn session_title(
        &self,
        conversation: &crate::driver::Conversation,
        sender: &crate::driver::ExternalSender,
    ) -> String {
        match conversation.kind {
            crate::driver::ConversationKind::Group => {
                format!("Discord: #{}", conversation.id)
            }
            _ => format!("Discord DM: {}", sender.display_name),
        }
    }

    async fn deliver(
        &self,
        to: &crate::driver::Conversation,
        _reply_context: Option<&str>,
        msg: &crate::driver::OutboundMessage,
    ) -> Result<crate::driver::DeliveryId, crate::driver::DriverError> {
        if msg.text.trim().is_empty() {
            return Ok(crate::driver::DeliveryId(to.id.clone()));
        }
        // Discord rejects anything over 2000 chars outright, so a long answer
        // goes out as several messages rather than being truncated.
        for chunk in split_message(&msg.text, discord_caps().max_chars) {
            send_channel_message(&self.token, &to.id, &chunk)
                .await
                .map_err(crate::driver::DriverError::Transport)?;
        }
        Ok(crate::driver::DeliveryId(to.id.clone()))
    }
}

// ==================== Reusable Send Utilities ====================
// Standalone functions for sending Discord messages via REST API.
// Used by both the gateway handler and cron delivery.

/// Send a message to a Discord channel via REST API.
pub async fn send_channel_message(
    token: &str,
    channel_id: &str,
    content: &str,
) -> Result<(), String> {
    let client = crate::http_client_secs(30);
    let url = format!(
        "https://discord.com/api/v10/channels/{}/messages",
        channel_id
    );
    let body = serde_json::json!({ "content": content });

    let response = client
        .post(&url)
        .header("Authorization", format!("Bot {}", token))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Discord API error: {}", e))?;

    if !response.status().is_success() {
        let err = response.text().await.unwrap_or_default();
        return Err(format!("Discord send failed: {}", err));
    }
    Ok(())
}

/// Create a DM channel with a Discord user. Returns the DM channel ID.
pub async fn create_dm_channel(token: &str, user_id: &str) -> Result<String, String> {
    let client = crate::http_client_secs(30);
    let url = "https://discord.com/api/v10/users/@me/channels";
    let body = serde_json::json!({ "recipient_id": user_id });

    let response = client
        .post(url)
        .header("Authorization", format!("Bot {}", token))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to create DM channel: {}", e))?;

    let status = response.status();
    if !status.is_success() {
        let err = response.text().await.unwrap_or_default();
        return Err(format!("Failed to create DM (HTTP {}): {}", status, err));
    }

    let data: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse DM response: {}", e))?;

    data["id"]
        .as_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "No channel ID in DM response".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ChannelRule, DiscordConfig, DmConfig, GuildConfig};
    use crate::FilterResult;
    use serenity::all::Message;
    use std::collections::HashMap;
    use std::sync::Arc;
    use tokio::sync::{mpsc, RwLock};

    fn discord_message(json: serde_json::Value) -> Message {
        serde_json::from_value(json).expect("discord message")
    }

    fn base_message(content: &str, guild: Option<&str>, bot: bool) -> Message {
        let mut value = serde_json::json!({
            "id": "100",
            "channel_id": "200",
            "author": {
                "id": "300",
                "username": "alice",
                "discriminator": "0",
                "bot": bot
            },
            "content": content,
            "timestamp": "2026-01-01T00:00:00.000000+00:00",
            "tts": false,
            "mention_everyone": false,
            "mentions": [],
            "mention_roles": [],
            "attachments": [],
            "embeds": [],
            "pinned": false,
            "type": 0
        });
        if let Some(guild_id) = guild {
            value["guild_id"] = serde_json::json!(guild_id);
        }
        discord_message(value)
    }

    fn guild_message_mentioning(bot_id: &str) -> Message {
        let value = serde_json::json!({
            "id": "100",
            "channel_id": "200",
            "guild_id": "9",
            "author": {
                "id": "300",
                "username": "alice",
                "discriminator": "0",
                "bot": false
            },
            "content": "<@400> ping",
            "timestamp": "2026-01-01T00:00:00.000000+00:00",
            "tts": false,
            "mention_everyone": false,
            "mentions": [{
                "id": bot_id,
                "username": "bot",
                "discriminator": "0",
                "bot": true
            }],
            "mention_roles": [],
            "attachments": [],
            "embeds": [],
            "pinned": false,
            "type": 0
        });
        discord_message(value)
    }

    #[test]
    fn caps_do_not_claim_streaming_the_driver_cannot_edit() {
        let caps = discord_caps();
        assert!(!caps.streaming_edit);
        assert!(!caps.media_upload);
        assert_eq!(caps.max_chars, 2000);
        assert_eq!(caps.threading, crate::driver::Threading::ReplyTo);
    }

    #[test]
    fn split_message_respects_discord_limit_and_newlines() {
        assert_eq!(split_message("short", 2000), vec!["short"]);
        let chunks = split_message("aaa\nbbb\nccc", 7);
        assert_eq!(chunks, vec!["aaa\nbbb", "ccc"]);
        let long = "x".repeat(10);
        let chunks = split_message(&long, 4);
        assert_eq!(chunks, vec!["xxxx", "xxxx", "xx"]);
        assert!(chunks.iter().all(|c| c.len() <= 4));
    }

    #[test]
    fn bot_authors_and_unknown_bot_id_are_dropped() {
        assert!(normalize_message(&base_message("hi", None, true), Some(400)).is_none());
        assert!(normalize_message(&base_message("hi", None, false), None).is_none());
    }

    #[test]
    fn mention_is_stripped_and_dm_vs_guild_are_keyed_apart() {
        let dm = normalize_message(&base_message("<@400> hello", None, false), Some(400)).unwrap();
        assert_eq!(dm.text, "hello");
        assert_eq!(
            dm.conversation.kind,
            crate::driver::ConversationKind::Direct
        );
        assert_eq!(dm.conversation.bot_id.as_deref(), Some("400"));
        assert_eq!(dm.sender.external_id, "300");
        assert!(dm.addressed_to_bot);

        let guild =
            normalize_message(&base_message("<@!400> ping", Some("9"), false), Some(400)).unwrap();
        assert_eq!(guild.text, "ping");
        assert_eq!(
            guild.conversation.kind,
            crate::driver::ConversationKind::Group
        );
        assert_eq!(guild.conversation.id, "200");
    }

    struct NopAgent;
    #[async_trait::async_trait]
    impl crate::AgentHandle for NopAgent {
        async fn create_session(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<crate::AmuxSessionId, crate::AgentError> {
            Ok("s".into())
        }
        async fn send_prompt(
            &self,
            _: &crate::AmuxSessionId,
            _: &str,
            _: &str,
            _: &[String],
            _: std::time::Duration,
        ) -> Result<crate::TurnOutcome, crate::AgentError> {
            Ok(crate::TurnOutcome {
                reply_text: String::new(),
                completed: true,
            })
        }
        async fn inject_context(
            &self,
            _: &crate::AmuxSessionId,
            _: &str,
            _: &str,
        ) -> Result<(), crate::AgentError> {
            Ok(())
        }
        async fn cancel(&self, _: &crate::AmuxSessionId) -> Result<(), crate::AgentError> {
            Ok(())
        }
        async fn reset_session(&self, _: &crate::AmuxSessionId) -> Result<(), crate::AgentError> {
            Ok(())
        }
        async fn list_models(
            &self,
            _: &crate::AmuxSessionId,
        ) -> Result<Vec<crate::ModelInfo>, crate::AgentError> {
            Ok(vec![])
        }
        async fn set_model(
            &self,
            _: &crate::AmuxSessionId,
            _: &str,
            _: &str,
        ) -> Result<(), crate::AgentError> {
            Ok(())
        }
        async fn available_commands(
            &self,
            _: &crate::AmuxSessionId,
        ) -> Result<Vec<crate::AgentCommand>, crate::AgentError> {
            Ok(vec![])
        }
        async fn send_slash_command(
            &self,
            _: &crate::AmuxSessionId,
            _: &str,
            _: Option<&str>,
        ) -> Result<crate::TurnOutcome, crate::AgentError> {
            Ok(crate::TurnOutcome {
                reply_text: String::new(),
                completed: true,
            })
        }
        async fn list_sessions(
            &self,
            _: &crate::AmuxSessionId,
        ) -> Result<Vec<crate::SessionInfo>, crate::AgentError> {
            Ok(vec![])
        }
        async fn list_workspaces(
            &self,
            _: &crate::AmuxSessionId,
        ) -> Result<Vec<crate::WorkspaceInfo>, crate::AgentError> {
            Ok(vec![])
        }
        async fn set_workspace(
            &self,
            _: &crate::AmuxSessionId,
            _: &str,
        ) -> Result<(), crate::AgentError> {
            Ok(())
        }
        async fn list_skills(
            &self,
            _: &crate::AmuxSessionId,
        ) -> Result<Vec<(String, String)>, crate::AgentError> {
            Ok(vec![])
        }
    }

    struct NopStore;
    #[async_trait::async_trait]
    impl crate::ChannelStore for NopStore {
        async fn ensure_external_actor(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<String, crate::StoreError> {
            Ok("a".into())
        }
        async fn ensure_session(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &[String],
            _: &[String],
        ) -> Result<crate::EnsureSessionOutcome, crate::StoreError> {
            Ok(crate::EnsureSessionOutcome {
                session_id: "s".into(),
                acp_session_id: "a".into(),
                created: true,
            })
        }
        async fn record_message(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<String, crate::StoreError> {
            Ok("m".into())
        }
        async fn record_agent_reply(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
        ) -> Result<String, crate::StoreError> {
            Ok("r".into())
        }
        async fn record_message_with_attachments(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Vec<crate::AttachmentRecord>,
        ) -> Result<String, crate::StoreError> {
            Ok("m".into())
        }
        async fn upload_attachment(
            &self,
            _: &str,
            _: Vec<u8>,
            _: &str,
        ) -> Result<String, crate::StoreError> {
            Ok("p".into())
        }
        async fn add_participant(&self, _: &str, _: &str) -> Result<(), crate::StoreError> {
            Ok(())
        }
    }

    fn handler(config: DiscordConfig) -> DiscordHandler {
        let (tx, _rx) = mpsc::channel(1);
        DiscordHandler::new(
            Arc::new(RwLock::new(config)),
            Arc::new(NopAgent),
            Arc::new(NopStore),
            "team".into(),
            "agent".into(),
            vec![],
            tx,
            Arc::new(crate::PendingQuestionStore::new()),
            None,
        )
    }

    #[tokio::test]
    async fn dm_allowlist_is_closed_until_the_user_is_listed() {
        let mut config = DiscordConfig {
            dm: DmConfig {
                enabled: true,
                policy: "allowlist".into(),
                allow_from: vec!["300".into()],
                group_enabled: false,
                group_channels: vec![],
            },
            ..Default::default()
        };
        let h = handler(config.clone());
        assert_eq!(
            h.check_dm_allowed(&config, "300").await,
            FilterResult::Allow
        );
        assert_eq!(
            h.check_dm_allowed(&config, "999").await,
            FilterResult::UserNotAllowed
        );

        config.dm.enabled = false;
        assert_eq!(
            h.check_dm_allowed(&config, "300").await,
            FilterResult::Ignore
        );

        config.dm.enabled = true;
        config.dm.policy = "open".into();
        assert_eq!(
            h.check_dm_allowed(&config, "999").await,
            FilterResult::Allow
        );
    }

    #[test]
    fn default_dm_policy_is_allowlist_so_an_empty_list_admits_nobody() {
        let dm = DmConfig::default();
        assert!(dm.enabled);
        assert_eq!(dm.policy, "allowlist");
        assert!(dm.allow_from.is_empty());
        let guild = GuildConfig::default();
        assert!(guild.require_mention);
        assert!(guild.users.is_empty());
    }

    fn guild_config(users: Vec<String>, channels: HashMap<String, ChannelRule>) -> DiscordConfig {
        let mut config = DiscordConfig::default();
        config.guilds.insert(
            "9".into(),
            GuildConfig {
                slug: None,
                require_mention: true,
                users,
                channels,
            },
        );
        config
    }

    #[tokio::test]
    async fn guild_admission_requires_config_allowlist_and_mention() {
        let h = handler(DiscordConfig::default());
        *h.bot_user_id.write().await = Some(400);
        let chatter = base_message("hello humans", Some("9"), false);
        let mentioned = guild_message_mentioning("400");

        assert_eq!(
            h.check_guild_allowed(&DiscordConfig::default(), "9", "200", &mentioned)
                .await,
            FilterResult::ChannelNotConfigured
        );

        let open = guild_config(vec![], HashMap::new());
        assert_eq!(
            h.check_guild_allowed(&open, "9", "200", &chatter).await,
            FilterResult::Ignore
        );
        assert_eq!(
            h.check_guild_allowed(&open, "9", "200", &mentioned).await,
            FilterResult::Allow
        );

        let listed = guild_config(vec!["300".into()], HashMap::new());
        assert_eq!(
            h.check_guild_allowed(&listed, "9", "200", &mentioned).await,
            FilterResult::Allow
        );
        let outsider = {
            let mut msg = guild_message_mentioning("400");
            msg.author.id = serenity::all::UserId::new(999);
            msg
        };
        assert_eq!(
            h.check_guild_allowed(&listed, "9", "200", &outsider).await,
            FilterResult::UserNotAllowed
        );

        let mut channels = HashMap::new();
        channels.insert(
            "200".into(),
            ChannelRule {
                allow: false,
                require_mention: None,
                users: vec![],
                system_prompt: None,
            },
        );
        let denied = guild_config(vec![], channels);
        assert_eq!(
            h.check_guild_allowed(&denied, "9", "200", &mentioned).await,
            FilterResult::ChannelNotConfigured
        );
    }
}
