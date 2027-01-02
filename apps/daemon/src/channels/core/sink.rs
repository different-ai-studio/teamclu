//! Where a gateway hands a normalized message to the core.
//!
//! The gateway crate cannot call the daemon (it is a leaf both the daemon and
//! the desktop depend on), so the daemon implements
//! [`teamclu_gateway::driver::InboundSink`] and injects it at boot.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Instant;

use crate::channels::session_queue::{EnqueueResult, QueuedMessage, RejectReason, SessionQueue};
use async_trait::async_trait;
use futures::future::{BoxFuture, Shared};
use futures::FutureExt;
use teamclu_gateway::driver::{
    BufferedReply, ChannelDriver, Conversation, InboundMessage, InboundSink, OutboundMessage,
};
use teamclu_gateway::i18n::{self, MsgKey};
use tokio::sync::{oneshot, Mutex, OwnedMutexGuard};

use super::{Core, CoreError, Outcome};

#[derive(Default)]
struct PreparedReply {
    has_placeholder: bool,
    pending: Mutex<Option<Box<dyn BufferedReply>>>,
}

type PreparingReply = Shared<BoxFuture<'static, Arc<PreparedReply>>>;

/// One channel's inbound edge: its driver plus the shared pipeline.
pub struct CoreSink {
    pub core: Arc<Core>,
    pub driver: Arc<dyn ChannelDriver>,
    /// One turn at a time per conversation.
    ///
    /// Without it every inbound message spawned its own turn, and two messages
    /// in one chat raced for the same runtime: the second waited out the whole
    /// turn timeout and then failed, because single-session runtimes (pi) hold
    /// their child for the turn's duration. Serialising is also what the sender
    /// expects — a chat is a conversation, not a thread pool.
    pub queue: Arc<SessionQueue>,
    /// Serializes only admission/startup of appendable turns. Once Pi is
    /// accepting context the running turn releases the gate, so later input
    /// never waits for its completed reply. Weak entries do not retain chats.
    pub(crate) append_gates: StdMutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl CoreSink {
    /// Run one message through the pipeline, reporting the outcome.
    async fn process(
        core: Arc<Core>,
        driver: Arc<dyn ChannelDriver>,
        msg: InboundMessage,
        prepared: Option<PreparingReply>,
    ) {
        let channel = msg.conversation.channel;
        let external_id = msg.external_message_id.clone();
        let result = match prepared {
            Some(prepared) => {
                let pending = prepared.await.pending.lock().await.take();
                core.handle_prepared(driver.as_ref(), msg, pending).await
            }
            None => core.handle(driver.as_ref(), msg).await,
        };
        Self::report(channel, &external_id, result);
    }

    fn report(channel: &str, external_id: &str, result: Result<Outcome, CoreError>) {
        match result {
            Ok(Outcome::Handled {
                session_id,
                deliveries,
            }) => {
                tracing::info!(channel, session_id, deliveries, "gateway: turn complete");
            }
            Ok(Outcome::ContextAppended { session_id }) => {
                tracing::info!(
                    channel,
                    session_id,
                    external_id,
                    "gateway: context appended to live turn"
                );
            }
            Ok(other) => {
                tracing::debug!(channel, external_id, ?other, "gateway: message not a turn");
            }
            Err(e) => {
                // Loud: the sender is waiting and nothing else reports this.
                tracing::error!(channel, external_id, error = %e, "gateway: message failed");
            }
        }
    }

    fn append_gate(&self, binding: &str) -> Arc<Mutex<()>> {
        let mut gates = self.append_gates.lock().unwrap();
        gates.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = gates.get(binding).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(Mutex::new(()));
        gates.insert(binding.to_string(), Arc::downgrade(&gate));
        gate
    }

    async fn process_appendable(
        core: Arc<Core>,
        driver: Arc<dyn ChannelDriver>,
        msg: InboundMessage,
        guard: OwnedMutexGuard<()>,
    ) {
        let binding = driver.binding(&msg.conversation);
        let initial_turn = core.turns.active_turn(&binding).await;
        let pending = if initial_turn.is_none() {
            core.prepare_buffered_reply(driver.as_ref(), &msg).await
        } else {
            None
        };
        let channel = msg.conversation.channel;
        let external_id = msg.external_message_id.clone();
        let work = core.handle_prepared(driver.as_ref(), msg, pending);
        tokio::pin!(work);
        let mut guard = Some(guard);
        let result = loop {
            tokio::select! {
                biased;
                result = &mut work => break result,
                _ = tokio::time::sleep(std::time::Duration::from_millis(25)), if guard.is_some() => {
                    let current = core.turns.active_turn(&binding).await;
                    if current.is_some() && current != initial_turn {
                        // Keep input ordered through cold startup and context
                        // preparation; release as soon as the new turn can be
                        // steered. The original collector keeps running here.
                        guard.take();
                    }
                }
            }
        };
        Self::report(channel, &external_id, result);
    }

    /// Tell the chat what became of its message. `transient` is for a notice
    /// that means nothing once the running turn ends.
    async fn notify(
        driver: Arc<dyn ChannelDriver>,
        to: Conversation,
        text: String,
        transient: bool,
    ) {
        let out = OutboundMessage {
            text,
            transient,
            ..Default::default()
        };
        if let Err(e) = driver.deliver(&to, None, &out).await {
            tracing::warn!(error = %e, "gateway: queue notice could not be delivered");
        }
    }
}

/// A slash command is an instruction *about* the conversation, not a turn in
/// it. Queueing `/stop` behind the turn it is meant to stop would make it
/// arrive after the thing it was cancelling had already finished.
fn is_command(text: &str) -> bool {
    text.trim_start().starts_with('/')
}

#[async_trait]
impl InboundSink for CoreSink {
    async fn accept(&self, msg: InboundMessage) {
        let core = self.core.clone();
        let driver = self.driver.clone();

        // Before dedup, the placeholder, and the write. A disabled bot must
        // not land in the session queue: that path stores the message and
        // only then discovers it cannot start a turn.
        match core.refuse_declined(driver.as_ref(), &msg).await {
            Ok(Some(_)) => {
                tracing::info!(
                    external_id = %msg.external_message_id,
                    "gateway: inbound refused; bot is not accepting turns"
                );
                return;
            }
            Ok(None) => {}
            Err(error) => {
                tracing::error!(
                    %error,
                    external_id = %msg.external_message_id,
                    "gateway: refused inbound but the notice was not delivered"
                );
                return;
            }
        }

        // Spawned either way so the transport's read loop keeps draining while
        // a turn runs. A turn is minutes on a slow model; holding the websocket
        // loop for it would stall every other conversation on the connection.
        if is_command(&msg.text) {
            tokio::spawn(Self::process(core, driver, msg, None));
            return;
        }

        // Awaited, not spawned: a picture posted just before "@bot what is
        // this" has to be in the silent queue before that turn reads it.
        if !msg.addressed_to_bot && driver.records_unaddressed() {
            match core.record_silent(driver.as_ref(), msg).await {
                Ok(outcome) => tracing::debug!(?outcome, "gateway: recorded without a turn"),
                Err(error) => tracing::warn!(%error, "gateway: unaddressed message not recorded"),
            }
            return;
        }
        if let Some(outcome) = core.claim_message(&msg).await {
            tracing::debug!(external_id = %msg.external_message_id, ?outcome, "gateway: message not a turn");
            return;
        }
        if driver.append_during_turn() {
            let gate = self.append_gate(&driver.binding(&msg.conversation));
            let guard = gate.lock_owned().await;
            tokio::spawn(Self::process_appendable(core, driver, msg, guard));
            return;
        }
        // Start the placeholder at receipt, including for queued messages.
        // The API runs separately so it cannot stall the transport loop or
        // reorder messages in the session queue when one request is slow.
        let (ready, waiting) = oneshot::channel();
        let prepare_driver = driver.clone();
        let to = msg.conversation.clone();
        let context = msg.reply_context.clone();
        tokio::spawn(async move {
            let pending = if !prepare_driver.caps().streaming_edit {
                match prepare_driver
                    .prepare_buffered_reply(&to, context.as_deref())
                    .await
                {
                    Ok(pending) => pending,
                    Err(error) => {
                        tracing::warn!(error = %error, "gateway: placeholder unavailable; using ordinary delivery");
                        None
                    }
                }
            } else {
                None
            };
            let _ = ready.send(Arc::new(PreparedReply {
                has_placeholder: pending.is_some(),
                pending: Mutex::new(pending),
            }));
        });
        let prepared = async move { waiting.await.unwrap_or_default() }
            .boxed()
            .shared();
        let reject_reply = prepared.clone();
        let queued_reply = prepared.clone();
        let key = self.driver.binding(&msg.conversation);
        let conversation = msg.conversation.clone();
        let notify_conversation = conversation.clone();
        let notify_driver = self.driver.clone();
        let queued = self
            .queue
            .enqueue(
                &key,
                QueuedMessage {
                    enqueued_at: Instant::now(),
                    process_fn: Box::new(move || {
                        Box::pin(Self::process(core, driver, msg, Some(prepared)))
                    }),
                    notify_fn: Some(Box::new(move |reason| {
                        Box::pin(async move {
                            let text = match reason {
                                RejectReason::QueueFull => {
                                    i18n::t(MsgKey::QueueFull, i18n::locale())
                                }
                                RejectReason::Timeout => {
                                    i18n::t(MsgKey::QueueTimeout, i18n::locale())
                                }
                                RejectReason::SessionClosed => {
                                    i18n::t(MsgKey::GatewayShuttingDown, i18n::locale())
                                }
                            };
                            let pending = reject_reply.await.pending.lock().await.take();
                            if let Some(mut pending) = pending {
                                let out = OutboundMessage {
                                    text: text.clone(),
                                    ..Default::default()
                                };
                                if pending.finish(&out).await.is_ok() {
                                    return;
                                }
                            }
                            Self::notify(notify_driver, notify_conversation, text, false).await;
                        })
                    })),
                },
            )
            .await;

        match queued {
            EnqueueResult::Processing => {}
            EnqueueResult::Queued { position } => {
                tracing::info!(
                    key,
                    position,
                    "gateway: message queued behind a running turn"
                );
                // Silence here reads as "the bot ignored me", which is what
                // sending again — and making the queue longer — comes from.
                let queued_driver = self.driver.clone();
                tokio::spawn(async move {
                    // The placeholder acknowledges receipt while it waits.
                    // Other channels keep their queue-position notice.
                    if !queued_reply.await.has_placeholder {
                        Self::notify(
                            queued_driver,
                            conversation,
                            i18n::t(MsgKey::QueuedBehind(position), i18n::locale()),
                            true,
                        )
                        .await;
                    }
                });
            }
            // The reject notice was already delivered by `notify_fn`.
            EnqueueResult::Full => {
                tracing::warn!(key, "gateway: queue full; message rejected");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channels::core::{
        CommandRunner, DedupStore, IdentityMapper, SessionRef, SessionRouter, SessionWriter,
        TurnRunner, WrittenInbound,
    };
    use std::sync::Mutex;
    use std::time::Duration;
    use teamclu_gateway::driver::{
        ChannelCaps, ChannelId, ConversationKind, DeliveryId, DriverError, ExternalSender,
        SessionAttachment, Threading,
    };

    #[test]
    fn slash_commands_skip_the_queue() {
        // `/stop` exists to end the turn that is holding the queue. Queueing it
        // behind that turn would deliver it after the thing it cancels is done.
        assert!(is_command("/stop"));
        assert!(is_command("  /new"));
        assert!(is_command("/model deepseek/v4"));
        // Everything else is a turn and waits its go.
        assert!(!is_command("top10 体育新闻"));
        assert!(!is_command("what about /stop"));
        assert!(!is_command(""));
    }

    #[derive(Default)]
    struct FakeDedup {
        seen: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl DedupStore for FakeDedup {
        async fn claim(&self, channel: &str, id: &str) -> bool {
            let key = format!("{channel}:{id}");
            let mut seen = self.seen.lock().unwrap();
            if seen.contains(&key) {
                return false;
            }
            seen.push(key);
            true
        }
    }

    struct FakeRouter;

    #[async_trait]
    impl SessionRouter for FakeRouter {
        async fn resolve(
            &self,
            binding: &str,
            _title: &str,
            _actor: &str,
        ) -> Result<SessionRef, CoreError> {
            Ok(SessionRef {
                session_id: format!("session-for-{binding}"),
                acp_session_id: format!("acp-for-{binding}"),
            })
        }
    }

    struct FakeIdentity;

    #[async_trait]
    impl IdentityMapper for FakeIdentity {
        async fn actor_for(&self, urn: &str, _display: &str) -> Result<String, CoreError> {
            Ok(format!("actor-for-{urn}"))
        }
        async fn join(&self, _session: &str, _actor: &str) -> Result<(), CoreError> {
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeWriter {
        inbound: Mutex<Vec<String>>,
        replies: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl SessionWriter for FakeWriter {
        async fn write_inbound(
            &self,
            _session: &str,
            _actor: &str,
            text: &str,
            _attachments: Vec<crate::channels::core::PendingUpload>,
            _external: &str,
        ) -> Result<WrittenInbound, CoreError> {
            self.inbound.lock().unwrap().push(text.to_string());
            Ok(WrittenInbound {
                message_id: "msg-in".into(),
                ..Default::default()
            })
        }
        async fn write_reply(
            &self,
            _session: &str,
            text: &str,
            _attachments: Vec<SessionAttachment>,
        ) -> Result<String, CoreError> {
            self.replies.lock().unwrap().push(text.to_string());
            Ok("msg-out".into())
        }
        async fn upload(
            &self,
            _session: &str,
            upload: &crate::channels::core::PendingUpload,
        ) -> Result<SessionAttachment, CoreError> {
            Ok(SessionAttachment {
                filename: upload.filename.clone(),
                mime: upload.mime.clone(),
                size: upload.bytes.len(),
                bucket_path: format!("bucket/{}", upload.filename),
                local_path: None,
            })
        }
    }

    struct FakeTurns {
        log: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl TurnRunner for FakeTurns {
        async fn run(
            &self,
            acp: &str,
            _sender: &str,
            prompt: &str,
            _urls: &[String],
            _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
        ) -> Result<String, CoreError> {
            self.log
                .lock()
                .unwrap()
                .push(format!("turn:{acp}:{prompt}"));
            Ok("done".into())
        }
        async fn queue_silent(
            &self,
            acp: &str,
            context: teamclu_gateway::SilentContext,
        ) -> Result<(), CoreError> {
            self.log
                .lock()
                .unwrap()
                .push(format!("silent:{acp}:{}", context.content));
            Ok(())
        }
    }

    struct FakeCommands;

    #[async_trait]
    impl CommandRunner for FakeCommands {
        async fn dispatch(
            &self,
            name: &str,
            _arg: Option<&str>,
            _acp: &str,
        ) -> Result<Option<String>, CoreError> {
            if name == "help" {
                Ok(Some("help text".into()))
            } else {
                Ok(None)
            }
        }
        fn needs_session(&self, name: &str) -> bool {
            name != "help"
        }
        fn unknown_command_text(&self, name: &str) -> String {
            format!("unknown: /{name}")
        }
    }

    struct FakeDriver {
        records_unaddressed: bool,
        decline: Option<String>,
        delivered: Mutex<Vec<String>>,
    }

    impl Default for FakeDriver {
        fn default() -> Self {
            Self {
                records_unaddressed: false,
                decline: None,
                delivered: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl ChannelDriver for FakeDriver {
        fn id(&self) -> ChannelId {
            "wecom"
        }
        fn caps(&self) -> ChannelCaps {
            ChannelCaps {
                streaming_edit: false,
                media_upload: true,
                interactive: false,
                threading: Threading::Inline,
                max_chars: 2048,
                turn_timeout_secs: 180,
            }
        }
        fn records_unaddressed(&self) -> bool {
            self.records_unaddressed
        }
        fn binding(&self, c: &Conversation) -> String {
            format!("wecom://{}", c.id)
        }
        fn sender_urn(&self, _c: &Conversation, s: &ExternalSender) -> String {
            format!("urn:wecom:user:{}", s.external_id)
        }
        fn session_title(&self, c: &Conversation, _s: &ExternalSender) -> String {
            format!("WeCom: {}", c.id)
        }
        async fn deliver(
            &self,
            _to: &Conversation,
            _reply_context: Option<&str>,
            msg: &OutboundMessage,
        ) -> Result<DeliveryId, DriverError> {
            self.delivered.lock().unwrap().push(msg.text.clone());
            Ok(DeliveryId("d-1".into()))
        }
        async fn decline_inbound(&self, _conversation: &Conversation) -> Option<String> {
            self.decline.clone()
        }
    }

    fn inbound(text: &str) -> InboundMessage {
        InboundMessage {
            conversation: Conversation {
                channel: "wecom",
                bot_id: Some("bot-a".into()),
                kind: ConversationKind::Direct,
                id: "u-1".into(),
            },
            sender: ExternalSender {
                external_id: "u-1".into(),
                display_name: "Ada".into(),
                email: None,
            },
            external_message_id: "m-1".into(),
            text: text.into(),
            attachments: Vec::new(),
            addressed_to_bot: true,
            quoted_text: None,
            context_prefix: None,
            after_persisted: None,
            reply_context: Some("req-1".into()),
        }
    }

    fn sink(driver: FakeDriver) -> (CoreSink, Arc<FakeWriter>, Arc<FakeTurns>, Arc<FakeDriver>) {
        let writer = Arc::new(FakeWriter::default());
        let turns = Arc::new(FakeTurns {
            log: Mutex::new(Vec::new()),
        });
        let driver = Arc::new(driver);
        let core = Arc::new(Core {
            dedup: Arc::new(FakeDedup::default()),
            router: Arc::new(FakeRouter),
            identity: Arc::new(FakeIdentity),
            writer: writer.clone(),
            turns: turns.clone(),
            commands: Arc::new(FakeCommands),
            approvals: None,
            turn_start_deadline: Duration::from_secs(5),
        });
        let sink = CoreSink {
            core,
            driver: driver.clone(),
            queue: Arc::new(SessionQueue::new()),
            append_gates: StdMutex::new(HashMap::new()),
        };
        (sink, writer, turns, driver)
    }

    async fn wait_until(mut pred: impl FnMut() -> bool) {
        for _ in 0..50 {
            if pred() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("condition not reached");
    }

    #[tokio::test]
    async fn a_disabled_bot_is_refused_before_the_queue_or_the_store() {
        let (sink, writer, turns, driver) = sink(FakeDriver {
            decline: Some("this bot is paused".into()),
            ..Default::default()
        });
        sink.accept(inbound("hello")).await;
        wait_until(|| !driver.delivered.lock().unwrap().is_empty()).await;
        assert_eq!(
            driver.delivered.lock().unwrap().as_slice(),
            &["this bot is paused".to_string()]
        );
        assert!(writer.inbound.lock().unwrap().is_empty());
        assert!(turns.log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unaddressed_group_chatter_is_recorded_without_a_turn() {
        let (sink, writer, turns, driver) = sink(FakeDriver {
            records_unaddressed: true,
            ..Default::default()
        });
        let mut msg = inbound("humans talking");
        msg.conversation.kind = ConversationKind::Group;
        msg.addressed_to_bot = false;
        sink.accept(msg).await;
        wait_until(|| !writer.inbound.lock().unwrap().is_empty()).await;
        assert_eq!(
            writer.inbound.lock().unwrap().as_slice(),
            &["humans talking".to_string()]
        );
        assert!(turns
            .log
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.starts_with("silent:")));
        assert!(driver.delivered.lock().unwrap().is_empty());
        assert!(!turns
            .log
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.starts_with("turn:")));
    }

    #[tokio::test]
    async fn a_slash_command_is_answered_without_waiting_in_the_queue() {
        let (sink, writer, turns, driver) = sink(FakeDriver::default());
        sink.accept(inbound("/help")).await;
        wait_until(|| !driver.delivered.lock().unwrap().is_empty()).await;
        assert_eq!(
            driver.delivered.lock().unwrap().as_slice(),
            &["help text".to_string()]
        );
        assert!(turns.log.lock().unwrap().is_empty());
        // /help does not need a session, so nothing is stored as a user turn.
        let _ = writer;
    }

    #[tokio::test]
    async fn an_addressed_message_runs_a_turn_and_delivers_the_reply() {
        let (sink, writer, turns, driver) = sink(FakeDriver::default());
        sink.accept(inbound("quote this")).await;
        wait_until(|| !driver.delivered.lock().unwrap().is_empty()).await;
        assert_eq!(
            writer.inbound.lock().unwrap().as_slice(),
            &["quote this".to_string()]
        );
        assert!(turns
            .log
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.contains("quote this")));
        assert_eq!(
            driver.delivered.lock().unwrap().as_slice(),
            &["done".to_string()]
        );
    }
}
