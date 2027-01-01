//! What the pipeline guarantees, pinned with a fake driver rather than a live
//! bot. Every assertion here corresponds to something that is currently true on
//! exactly one channel, or true nowhere.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use super::*;
use teamclu_gateway::driver::{
    AfterPersisted, BufferedReply, ChannelCaps, ChannelId, ConversationKind, DriverError,
    InboundAttachment, OutboundMessage, Threading,
};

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

#[derive(Default)]
struct FakeRouter {
    bindings: Mutex<Vec<String>>,
}

#[async_trait]
impl SessionRouter for FakeRouter {
    async fn resolve(
        &self,
        binding: &str,
        _title: &str,
        _actor: &str,
    ) -> Result<SessionRef, CoreError> {
        self.bindings.lock().unwrap().push(binding.to_string());
        Ok(SessionRef {
            session_id: format!("session-for-{binding}"),
            acp_session_id: format!("acp-for-{binding}"),
        })
    }
}

#[derive(Default)]
struct FakeIdentity {
    urns: Mutex<Vec<String>>,
    joined: Mutex<Vec<(String, String)>>,
}

#[async_trait]
impl IdentityMapper for FakeIdentity {
    async fn actor_for(&self, urn: &str, _display: &str) -> Result<String, CoreError> {
        self.urns.lock().unwrap().push(urn.to_string());
        Ok(format!("actor-for-{urn}"))
    }
    async fn join(&self, session: &str, actor: &str) -> Result<(), CoreError> {
        self.joined
            .lock()
            .unwrap()
            .push((session.to_string(), actor.to_string()));
        Ok(())
    }
}

#[derive(Default)]
struct FakeWriter {
    inbound: Mutex<Vec<(String, String, usize)>>, // (text, actor, attachment count)
    uploads: Mutex<Vec<(String, String)>>,        // (filename, mime)
    replies: Mutex<Vec<String>>,
    log: Mutex<Vec<&'static str>>,
    /// Every inbound upload fails, the way an unreachable store does.
    fail_uploads: AtomicBool,
    fail_write: AtomicBool,
}

#[async_trait]
impl SessionWriter for FakeWriter {
    async fn write_inbound(
        &self,
        _session: &str,
        actor: &str,
        text: &str,
        attachments: Vec<PendingUpload>,
        _external: &str,
    ) -> Result<WrittenInbound, CoreError> {
        if self.fail_write.load(Ordering::SeqCst) {
            return Err(CoreError::Write("disk".into()));
        }
        self.log.lock().unwrap().push("write_inbound");
        self.inbound
            .lock()
            .unwrap()
            .push((text.to_string(), actor.to_string(), attachments.len()));
        self.uploads.lock().unwrap().extend(
            attachments
                .iter()
                .map(|a| (a.filename.clone(), a.mime.clone())),
        );
        let names = attachments.into_iter().map(|a| a.filename);
        let mut written = WrittenInbound {
            message_id: "msg-in".into(),
            ..Default::default()
        };
        if self.fail_uploads.load(Ordering::SeqCst) {
            written.failed_uploads = names.collect();
        } else {
            written.attachment_urls = names.map(|n| format!("bucket/{n}")).collect();
        }
        Ok(written)
    }

    async fn write_reply(
        &self,
        _session: &str,
        text: &str,
        _attachments: Vec<SessionAttachment>,
    ) -> Result<String, CoreError> {
        self.log.lock().unwrap().push("write_reply");
        self.replies.lock().unwrap().push(text.to_string());
        Ok("msg-out".into())
    }

    async fn upload(
        &self,
        _session: &str,
        upload: &PendingUpload,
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
    reply: &'static str,
    deltas: Vec<&'static str>,
    log: Arc<Mutex<Vec<String>>>,
    /// (prompt, attachment urls) of every turn.
    inputs: Arc<Mutex<Vec<(String, Vec<String>)>>>,
}

#[async_trait]
impl TurnRunner for FakeTurns {
    async fn run(
        &self,
        acp: &str,
        sender_display: &str,
        prompt: &str,
        attachment_urls: &[String],
        on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        self.log
            .lock()
            .unwrap()
            .push(format!("turn:{acp}:{sender_display}"));
        self.inputs
            .lock()
            .unwrap()
            .push((prompt.to_string(), attachment_urls.to_vec()));
        if let Some(tx) = on_delta {
            for d in &self.deltas {
                let _ = tx
                    .send(teamclu_gateway::TurnUpdate::Reply(d.to_string()))
                    .await;
            }
        }
        Ok(self.reply.to_string())
    }

    async fn queue_silent(
        &self,
        acp: &str,
        context: teamclu_gateway::SilentContext,
    ) -> Result<(), CoreError> {
        self.log.lock().unwrap().push(format!(
            "silent:{acp}:{}:{}:{}",
            context.sender_display,
            context.content,
            context.attachment_urls.join(",")
        ));
        Ok(())
    }
}

struct FailingTurns;

#[async_trait]
impl TurnRunner for FailingTurns {
    async fn run(
        &self,
        _acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        Err(CoreError::Turn(
            "agent turn failed: pi extension error".into(),
        ))
    }
}

#[derive(Default)]
struct FakeCommands {
    /// Commands this fake claims to handle, with their canned reply.
    handled: Vec<(&'static str, &'static str)>,
    seen: Mutex<Vec<(String, String)>>, // (name, acp session)
}

#[async_trait]
impl CommandRunner for FakeCommands {
    async fn dispatch(
        &self,
        name: &str,
        _arg: Option<&str>,
        acp: &str,
    ) -> Result<Option<String>, CoreError> {
        self.seen
            .lock()
            .unwrap()
            .push((name.to_string(), acp.to_string()));
        Ok(self
            .handled
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, r)| r.to_string()))
    }
    fn needs_session(&self, name: &str) -> bool {
        name != "help"
    }
    fn unknown_command_text(&self, name: &str) -> String {
        format!("unknown: /{name}")
    }
}

#[derive(Default)]
struct FakeDriver {
    caps: Option<ChannelCaps>,
    /// `ChannelDriver::records_unaddressed`.
    records_unaddressed: bool,
    include_conversation_context: bool,
    delivered: Mutex<Vec<(String, Option<String>)>>, // (text, reply_context)
    /// Choice cards that came with a delivery.
    cards: Mutex<Vec<teamclu_gateway::driver::InteractiveQuestion>>,
    /// Progress steps shown in the open bubble.
    steps: Mutex<Vec<String>>,
    updates: Mutex<Vec<(String, bool)>>,
    /// How each update reported the turn's state — `None` while streaming.
    ends: Mutex<Vec<Option<TurnEnd>>>,
    /// When set, `deliver` fails if the outbound message carries files.
    fail_attachment_deliver: bool,
    /// When set, this non-streaming channel keeps a placeholder and records
    /// each reply preview before the final close.
    preview_log: Option<Arc<Mutex<Vec<String>>>>,
    /// When set, every inbound is refused with this text and not stored.
    decline: Option<String>,
    /// Fail the empty delivery that opens a streaming bubble.
    fail_empty_deliver: bool,
    /// Fail `update`, so a streamed failure has to fall back to a plain send.
    fail_updates: bool,
}

struct RecordingReply {
    log: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl BufferedReply for RecordingReply {
    async fn preview(&mut self, text: &str) -> Result<(), DriverError> {
        self.log.lock().unwrap().push(format!("preview:{text}"));
        Ok(())
    }

    async fn finish(&mut self, msg: &OutboundMessage) -> Result<(), DriverError> {
        self.log
            .lock()
            .unwrap()
            .push(format!("finish:{}", msg.text));
        Ok(())
    }
}

#[async_trait]
impl ChannelDriver for FakeDriver {
    fn id(&self) -> ChannelId {
        "wecom"
    }
    fn caps(&self) -> ChannelCaps {
        self.caps.unwrap_or(IM)
    }
    fn records_unaddressed(&self) -> bool {
        self.records_unaddressed
    }
    fn binding(&self, c: &Conversation) -> String {
        format!(
            "wecom://{}/{}/{}",
            c.bot_id.as_deref().unwrap_or("nobot"),
            match c.kind {
                ConversationKind::Group => "group",
                _ => "single",
            },
            c.id
        )
    }
    fn sender_urn(&self, _c: &Conversation, s: &ExternalSender) -> String {
        format!("urn:wecom:user:{}", s.external_id)
    }
    fn session_title(&self, c: &Conversation, _s: &ExternalSender) -> String {
        format!("WeCom: {}", c.id)
    }
    fn conversation_context(&self, c: &Conversation) -> Option<String> {
        self.include_conversation_context
            .then(|| serde_json::json!({ "conversation_id": c.id }).to_string())
    }
    async fn deliver(
        &self,
        _to: &Conversation,
        reply_context: Option<&str>,
        msg: &OutboundMessage,
    ) -> Result<DeliveryId, DriverError> {
        if self.fail_attachment_deliver && !msg.attachments.is_empty() {
            return Err(DriverError::Transport(
                "WeCom gateway is not running. Start the WeCom gateway before sending media."
                    .into(),
            ));
        }
        if self.fail_empty_deliver && msg.text.trim().is_empty() {
            return Err(DriverError::Transport("stream open failed".into()));
        }
        self.delivered
            .lock()
            .unwrap()
            .push((msg.text.clone(), reply_context.map(|s| s.to_string())));
        if let Some(card) = &msg.question {
            self.cards.lock().unwrap().push(card.clone());
        }
        Ok(DeliveryId("d-1".into()))
    }
    async fn add_step(&self, _id: &DeliveryId, step: &str) -> Result<(), DriverError> {
        self.steps.lock().unwrap().push(step.to_string());
        Ok(())
    }
    async fn decline_inbound(
        &self,
        _conversation: &teamclu_gateway::driver::Conversation,
    ) -> Option<String> {
        self.decline.clone()
    }
    async fn update(
        &self,
        _id: &DeliveryId,
        text: &str,
        end: Option<TurnEnd>,
    ) -> Result<(), DriverError> {
        if self.fail_updates {
            return Err(DriverError::Transport("edit failed".into()));
        }
        self.updates
            .lock()
            .unwrap()
            .push((text.to_string(), end.is_some()));
        self.ends.lock().unwrap().push(end);
        Ok(())
    }

    async fn prepare_buffered_reply(
        &self,
        _to: &Conversation,
        _reply_context: Option<&str>,
    ) -> Result<Option<Box<dyn BufferedReply>>, DriverError> {
        let Some(log) = &self.preview_log else {
            return Ok(None);
        };
        Ok(Some(Box::new(RecordingReply { log: log.clone() })))
    }
}

const IM: ChannelCaps = ChannelCaps {
    streaming_edit: true,
    media_upload: true,
    interactive: true,
    threading: Threading::Inline,
    max_chars: 2048,
    turn_timeout_secs: 180,
};

const MAIL: ChannelCaps = ChannelCaps {
    streaming_edit: false,
    media_upload: true,
    interactive: false,
    threading: Threading::MailHeaders,
    max_chars: 100_000,
    // A mail round trip is minutes, not the IM-shaped 180s in session_queue.rs.
    turn_timeout_secs: 900,
};

struct Fixture {
    core: Core,
    writer: Arc<FakeWriter>,
    identity: Arc<FakeIdentity>,
    router: Arc<FakeRouter>,
    commands: Arc<FakeCommands>,
    turn_log: Arc<Mutex<Vec<String>>>,
    turn_inputs: Arc<Mutex<Vec<(String, Vec<String>)>>>,
}

fn fixture(reply: &'static str, deltas: Vec<&'static str>, commands: FakeCommands) -> Fixture {
    let writer = Arc::new(FakeWriter::default());
    let identity = Arc::new(FakeIdentity::default());
    let router = Arc::new(FakeRouter::default());
    let commands = Arc::new(commands);
    let turn_log = Arc::new(Mutex::new(Vec::new()));
    let turn_inputs = Arc::new(Mutex::new(Vec::new()));
    Fixture {
        core: Core {
            dedup: Arc::new(FakeDedup::default()),
            router: router.clone(),
            identity: identity.clone(),
            writer: writer.clone(),
            turns: Arc::new(FakeTurns {
                reply,
                deltas,
                log: turn_log.clone(),
                inputs: turn_inputs.clone(),
            }),
            commands: commands.clone(),
            approvals: None,
            turn_start_deadline: TURN_START_DEADLINE,
        },
        writer,
        identity,
        router,
        commands,
        turn_log,
        turn_inputs,
    }
}

fn plain(reply: &'static str) -> Fixture {
    fixture(reply, vec![], FakeCommands::default())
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
            display_name: String::new(),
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

/// `inbound` for a specific chat, so a test can own its session id.
fn inbound_from(chat: &str, text: &str) -> InboundMessage {
    let mut msg = inbound(text);
    msg.conversation.id = chat.to_string();
    msg.sender.external_id = chat.to_string();
    msg
}

fn driver(caps: ChannelCaps) -> FakeDriver {
    FakeDriver {
        caps: Some(caps),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_buffered_placeholder_streams_each_reply_before_the_turn_ends() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let f = fixture(
        "final answer",
        vec!["先看一下日志", "先看一下日志\n\n有三处报错"],
        FakeCommands::default(),
    );
    let d = FakeDriver {
        caps: Some(MAIL),
        preview_log: Some(log.clone()),
        ..Default::default()
    };
    f.core.handle(&d, inbound("go")).await.unwrap();

    assert_eq!(
        log.lock().unwrap().as_slice(),
        &[
            "preview:先看一下日志".to_string(),
            "preview:先看一下日志\n\n有三处报错".to_string(),
            "finish:final answer".to_string(),
        ]
    );
    assert!(
        d.delivered.lock().unwrap().is_empty(),
        "the placeholder owns the reply; a second send would duplicate it"
    );
}

#[tokio::test]
async fn the_inbound_message_is_written_before_the_turn_runs() {
    // The symptom this prevents: a three-minute turn during which the user's
    // own message exists nowhere, then both rows land 39ms apart.
    let f = plain("done");
    let d = driver(MAIL);
    f.core.handle(&d, inbound("hi")).await.unwrap();

    let writes = f.writer.log.lock().unwrap().clone();
    assert_eq!(writes, vec!["write_inbound", "write_reply"]);
    assert_eq!(f.turn_log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_redelivered_message_produces_no_second_turn() {
    let f = plain("done");
    let d = driver(IM);
    let first = f.core.handle(&d, inbound("hi")).await.unwrap();
    let second = f.core.handle(&d, inbound("hi")).await.unwrap();

    assert!(matches!(first, Outcome::Handled { .. }));
    assert_eq!(second, Outcome::Duplicate);
    assert_eq!(f.turn_log.lock().unwrap().len(), 1, "exactly one turn");
}

#[tokio::test]
async fn a_group_message_that_does_not_address_the_bot_is_ignored() {
    let f = plain("done");
    let d = driver(IM);
    let mut msg = inbound("chatter between humans");
    msg.conversation.kind = ConversationKind::Group;
    msg.addressed_to_bot = false;

    assert_eq!(f.core.handle(&d, msg).await.unwrap(), Outcome::NotAddressed);
    assert!(f.turn_log.lock().unwrap().is_empty(), "no turn, no write");
    assert!(f.writer.log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_channel_that_follows_the_room_records_chatter_without_a_turn() {
    let f = plain("done");
    let d = FakeDriver {
        records_unaddressed: true,
        ..driver(IM)
    };
    let mut msg = inbound("小布丁喜欢吃 pizza");
    msg.conversation.kind = ConversationKind::Group;
    msg.sender.display_name = "Liz".into();
    msg.addressed_to_bot = false;
    msg.attachments.push(InboundAttachment {
        filename: "wall.jpg".into(),
        mime: "image/jpeg".into(),
        size_hint: None,
        source: AttachmentSource::Ready(vec![1, 2, 3]),
    });

    let outcome = f.core.handle(&d, msg).await.unwrap();
    assert!(
        matches!(outcome, Outcome::Recorded { .. }),
        "got {outcome:?}"
    );
    // Written like any inbound message, files included...
    assert_eq!(*f.writer.log.lock().unwrap(), vec!["write_inbound"]);
    // ...and queued for the next turn instead of starting one.
    let log = f.turn_log.lock().unwrap().clone();
    assert_eq!(log.len(), 1, "{log:?}");
    assert!(log[0].starts_with("silent:acp-for-"), "{log:?}");
    assert!(
        log[0].contains(":Liz:小布丁喜欢吃 pizza:bucket/wall.jpg"),
        "{log:?}"
    );
    assert!(
        d.delivered.lock().unwrap().is_empty(),
        "nothing is said back"
    );
}

#[tokio::test]
async fn a_recorded_message_is_recorded_once() {
    let f = plain("done");
    let d = FakeDriver {
        records_unaddressed: true,
        ..driver(IM)
    };
    let mut msg = inbound("again");
    msg.addressed_to_bot = false;
    let mut again = inbound("again");
    again.addressed_to_bot = false;
    f.core.handle(&d, msg).await.unwrap();
    assert_eq!(f.core.handle(&d, again).await.unwrap(), Outcome::Duplicate);
    assert_eq!(f.writer.log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_bare_mention_says_nothing_and_starts_nothing() {
    let f = plain("done");
    let d = driver(IM);
    assert_eq!(
        f.core.handle(&d, inbound("   ")).await.unwrap(),
        Outcome::Empty
    );
}

#[tokio::test]
async fn conversation_metadata_alone_does_not_start_a_turn() {
    let f = plain("done");
    let d = FakeDriver {
        include_conversation_context: true,
        ..driver(IM)
    };
    assert_eq!(
        f.core.handle(&d, inbound("")).await.unwrap(),
        Outcome::Empty
    );
    assert!(f.writer.inbound.lock().unwrap().is_empty());
    assert!(f.turn_inputs.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_bare_mention_with_thread_history_starts_a_turn() {
    let f = plain("done");
    let d = driver(IM);
    let mut msg = inbound("");
    msg.context_prefix = Some("[Thread history]\na@b.com: wdqdqwdqw\n[End thread history]".into());

    let outcome = f.core.handle(&d, msg).await.unwrap();
    assert!(matches!(outcome, Outcome::Handled { .. }));
    assert!(f.writer.inbound.lock().unwrap()[0].0.contains("wdqdqwdqw"));
}

#[tokio::test]
async fn a_channel_that_cannot_edit_gets_exactly_one_delivery() {
    // Email. The turn still streams internally — the session and the desktop
    // see deltas — the channel just receives the finished text once.
    let f = fixture(
        "the whole answer",
        vec!["the", "the whole"],
        FakeCommands::default(),
    );
    let d = driver(MAIL);

    let outcome = f.core.handle(&d, inbound("hi")).await.unwrap();
    assert!(matches!(outcome, Outcome::Handled { deliveries: 1, .. }));
    let delivered = d.delivered.lock().unwrap();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].0, "the whole answer");
    assert!(d.updates.lock().unwrap().is_empty(), "nothing to edit");
}

#[tokio::test]
async fn a_turn_that_produced_nothing_closes_as_empty_and_writes_no_message() {
    // A turn that finished with no text is not a cancellation. Closing on
    // "已停止" told the user they had stopped a turn they never stopped.
    let f = fixture("", vec![], FakeCommands::default());
    let d = driver(IM);

    f.core.handle(&d, inbound("top10 体育新闻")).await.unwrap();

    let ends = d.ends.lock().unwrap();
    assert_eq!(
        ends.last().copied().flatten(),
        Some(TurnEnd::Empty),
        "an empty finished turn must not close as cancelled"
    );
    assert!(
        f.writer.replies.lock().unwrap().is_empty(),
        "nothing was said, so nothing belongs in the session"
    );
}

struct AbortingTurns;

#[async_trait]
impl TurnRunner for AbortingTurns {
    async fn run(
        &self,
        _acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        Err(CoreError::Turn("agent turn failed: MessageAborted".into()))
    }
}

#[tokio::test]
async fn a_user_abort_closes_as_cancelled() {
    let writer = Arc::new(FakeWriter::default());
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: writer.clone(),
        turns: Arc::new(AbortingTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = driver(IM);
    core.handle(&d, inbound("停一下")).await.unwrap();
    let ends = d.ends.lock().unwrap();
    assert_eq!(ends.last().copied().flatten(), Some(TurnEnd::NoAnswer));
}

struct CreditFailTurns;

#[async_trait]
impl TurnRunner for CreditFailTurns {
    async fn run(
        &self,
        _acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        Err(CoreError::Turn(
            r#"agent turn failed: 402: {"code":"insufficient_credits","message":"the team's credit balance is exhausted"}"#
                .into(),
        ))
    }
}

#[tokio::test]
async fn a_402_failure_keeps_the_credit_reason() {
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: Arc::new(FakeWriter::default()),
        turns: Arc::new(CreditFailTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = driver(IM);
    let err = core.handle(&d, inbound("继续")).await.unwrap_err();
    assert!(err.to_string().contains("402") || err.to_string().contains("insufficient"));
    let last = d.updates.lock().unwrap().last().cloned();
    let notice = last.map(|u| u.0).unwrap_or_default();
    assert!(
        !notice.contains("已停止") && !notice.to_lowercase().contains("no_final_reply"),
        "{notice}"
    );
    assert_eq!(
        d.ends.lock().unwrap().last().copied().flatten(),
        Some(TurnEnd::Answered)
    );
}

#[tokio::test]
async fn a_failed_turn_closes_the_stream_bubble_with_the_real_error() {
    // WeCom opens a progress bubble before the turn. If the wait loop
    // returns Err, that bubble used to stay "thinking…" forever even
    // though desktop already had the (failed) reply.
    let writer = Arc::new(FakeWriter::default());
    let identity = Arc::new(FakeIdentity::default());
    let router = Arc::new(FakeRouter::default());
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: router.clone(),
        identity: identity.clone(),
        writer: writer.clone(),
        turns: Arc::new(FailingTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = driver(IM);

    let err = core.handle(&d, inbound("今天的数据")).await.unwrap_err();
    assert!(
        err.to_string().contains("pi extension error"),
        "the turn error must still surface: {err}"
    );
    let ends = d.ends.lock().unwrap();
    assert_eq!(
        ends.last().copied().flatten(),
        Some(TurnEnd::Answered),
        "a failure is an answer to the sender, not a cancellation"
    );
    assert!(
        d.updates
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .0
            .contains("pi extension error"),
        "the sender receives the actual turn error"
    );
    assert!(
        d.delivered
            .lock()
            .unwrap()
            .iter()
            .all(|(text, _)| !text.contains("pi extension error")),
        "a stream that accepted the failure frame is not followed by a second copy"
    );
}

#[tokio::test]
async fn a_buffered_gateway_receives_the_real_turn_error() {
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: Arc::new(FakeWriter::default()),
        turns: Arc::new(FailingTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = driver(MAIL);

    let err = core.handle(&d, inbound("今天的数据")).await.unwrap_err();
    assert!(err.to_string().contains("pi extension error"));
    assert_eq!(d.delivered.lock().unwrap().len(), 1);
    assert!(
        d.delivered.lock().unwrap()[0]
            .0
            .contains("pi extension error"),
        "non-streaming gateways receive the actual turn error too"
    );
}

#[tokio::test]
async fn a_disabled_bot_replies_and_stores_nothing() {
    let f = plain("should not run");
    let d = FakeDriver {
        caps: Some(IM),
        decline: Some("该机器人已停用，请联系管理员。".into()),
        ..Default::default()
    };

    let outcome = f.core.handle(&d, inbound("hello")).await.unwrap();

    assert_eq!(outcome, Outcome::Declined);
    assert!(
        f.writer.inbound.lock().unwrap().is_empty(),
        "a refused bot must not write the message into a session"
    );
    assert!(f.turn_log.lock().unwrap().is_empty());
    assert_eq!(
        d.delivered.lock().unwrap()[0].0,
        "该机器人已停用，请联系管理员。"
    );
}

#[tokio::test]
async fn a_stream_that_never_opens_still_tells_the_sender() {
    // WeCom writes the inbound row, then opens a progress bubble. If that
    // open fails, streaming_edit used to skip the plain failure notice, so
    // the session had the message and the chat had nothing.
    let writer = Arc::new(FakeWriter::default());
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: writer.clone(),
        turns: Arc::new(FailingTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = FakeDriver {
        caps: Some(IM),
        fail_empty_deliver: true,
        ..Default::default()
    };

    let err = core.handle(&d, inbound("今天的数据")).await.unwrap_err();
    assert!(err.to_string().contains("stream open failed"), "{err}");
    assert_eq!(writer.inbound.lock().unwrap().len(), 1);
    assert!(
        d.delivered
            .lock()
            .unwrap()
            .iter()
            .any(|(text, _)| text.contains("stream open failed")),
        "the sender is told even though the stream never opened"
    );
}

#[tokio::test]
async fn a_stream_that_rejects_the_failure_frame_falls_back_to_a_plain_send() {
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: Arc::new(FakeWriter::default()),
        turns: Arc::new(FailingTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = FakeDriver {
        caps: Some(IM),
        fail_updates: true,
        ..Default::default()
    };

    let err = core.handle(&d, inbound("今天的数据")).await.unwrap_err();
    assert!(err.to_string().contains("pi extension error"), "{err}");
    assert!(
        d.delivered
            .lock()
            .unwrap()
            .iter()
            .any(|(text, _)| text.contains("pi extension error")),
        "when the bubble cannot be closed, the notice goes out as its own message"
    );
}

struct LateStart;

#[async_trait]
impl TurnRunner for LateStart {
    async fn run(
        &self,
        _acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        Ok("done".into())
    }

    async fn run_notifying(
        &self,
        _acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
        on_started: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<String, CoreError> {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        if let Some(tx) = on_started {
            let _ = tx.send(());
        }
        Ok("done".into())
    }
}

#[tokio::test]
async fn a_stored_message_with_no_turn_start_tells_the_sender() {
    let writer = Arc::new(FakeWriter::default());
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: writer.clone(),
        turns: Arc::new(LateStart),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: std::time::Duration::from_millis(20),
    };
    let d = driver(IM);
    let notice = teamclu_gateway::i18n::t(
        teamclu_gateway::i18n::MsgKey::TurnNotStarted,
        teamclu_gateway::i18n::locale(),
    );

    let outcome = core.handle(&d, inbound("hello")).await.unwrap();

    assert!(matches!(outcome, Outcome::Handled { .. }));
    assert_eq!(writer.inbound.lock().unwrap().len(), 1);
    assert!(
        d.delivered
            .lock()
            .unwrap()
            .iter()
            .any(|(text, _)| text == &notice),
        "the sender is told when the stored message does not start a turn"
    );
    assert!(
        d.updates
            .lock()
            .unwrap()
            .iter()
            .any(|(text, _)| text == "done"),
        "the late turn still finishes"
    );
}

#[tokio::test]
async fn a_channel_that_can_edit_sees_every_delta_and_a_final_edit() {
    let f = fixture(
        "Hello world",
        vec!["He", "Hello", "Hello wo"],
        FakeCommands::default(),
    );
    let d = driver(IM);

    f.core.handle(&d, inbound("hi")).await.unwrap();

    let updates = d.updates.lock().unwrap();
    assert_eq!(updates.len(), 4, "3 deltas + the final");
    assert_eq!(updates.last().unwrap().0, "Hello world");
    assert!(updates.last().unwrap().1, "the last edit is marked final");
    // The opening delivery is what the streaming edits then replace.
    assert_eq!(d.delivered.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn the_reply_context_travels_back_to_the_driver_untouched() {
    // WeCom's reply path is bound to the websocket request that delivered the
    // message. Losing this means the reply has nowhere to go.
    let f = plain("done");
    let d = driver(MAIL);
    f.core.handle(&d, inbound("hi")).await.unwrap();
    assert_eq!(d.delivered.lock().unwrap()[0].1.as_deref(), Some("req-1"));
}

#[tokio::test]
async fn two_bots_in_one_chat_resolve_to_different_sessions() {
    let f = plain("done");
    let d = driver(IM);

    let mut a = inbound("hi");
    a.conversation.kind = ConversationKind::Group;
    a.conversation.id = "chat-1".into();
    let mut b = inbound("hi");
    b.conversation.kind = ConversationKind::Group;
    b.conversation.id = "chat-1".into();
    b.conversation.bot_id = Some("bot-b".into());
    b.external_message_id = "m-2".into();

    f.core.handle(&d, a).await.unwrap();
    f.core.handle(&d, b).await.unwrap();

    let bindings = f.router.bindings.lock().unwrap();
    assert_ne!(bindings[0], bindings[1]);
}

#[tokio::test]
async fn quoted_context_is_prepended_once_for_every_channel() {
    let f = plain("done");
    let d = driver(MAIL);
    let mut msg = inbound("yes");
    msg.quoted_text = Some(QuotedText::Ready("pick one: a or b".into()));

    f.core.handle(&d, msg).await.unwrap();

    let written = f.writer.inbound.lock().unwrap();
    assert!(written[0].0.contains("[Quoted message]"));
    assert!(written[0].0.ends_with("yes"));
}

#[tokio::test]
async fn conversation_metadata_reaches_storage_and_the_agent_before_history_and_quote() {
    let f = plain("done");
    let d = FakeDriver {
        include_conversation_context: true,
        ..driver(IM)
    };
    let mut msg = inbound("thread link?");
    msg.context_prefix = Some("[Thread history]\nearlier\n[End thread history]".into());
    msg.quoted_text = Some(QuotedText::Ready("quoted".into()));
    f.core.handle(&d, msg).await.unwrap();

    let written = f.writer.inbound.lock().unwrap()[0].0.clone();
    let prompt = f.turn_inputs.lock().unwrap()[0].0.clone();
    // The turn may add its outbox instruction before the persisted content.
    assert!(prompt.ends_with(&written));
    assert_eq!(prompt.matches("[Channel conversation metadata]").count(), 1);
    assert!(
        prompt.find("[End channel conversation metadata]").unwrap()
            < prompt.find("[Thread history]").unwrap()
    );
    assert!(prompt.find("[Thread history]").unwrap() < prompt.find("[Quoted message]").unwrap());
    assert!(prompt.ends_with("thread link?"));
}

#[test]
fn seatalk_prompt_uses_the_current_thread_even_when_threads_share_a_session() {
    let driver = teamclu_gateway::seatalk::SeaTalkDriver::new("app".into(), "secret".into())
        .with_thread_sessions(false, false);
    let mut msg = inbound("current thread link?");
    msg.conversation.channel = "seatalk";
    msg.conversation.kind = ConversationKind::Group;
    let mut shared_binding = None;
    for (root, other) in [
        ("full-root-one", "full-root-two"),
        ("full-root-two", "full-root-one"),
    ] {
        msg.conversation.id = format!("group-1#t={root}");
        let binding = driver.binding(&msg.conversation);
        if let Some(previous) = &shared_binding {
            assert_eq!(previous, &binding);
        }
        shared_binding = Some(binding);
        let prompt = compose_prompt(&driver, &msg, None);
        assert!(prompt.contains(&format!("\"thread_id\":\"{root}\"")));
        assert!(prompt.contains(&format!(
            "https://link.seatalk.io/message/open?message_id={root}"
        )));
        assert!(!prompt.contains(other));
    }
}

struct MarkPersisted(Arc<AtomicBool>);

#[async_trait]
impl AfterPersisted for MarkPersisted {
    async fn persisted(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn thread_history_is_written_ahead_of_the_quote() {
    let f = plain("done");
    let d = driver(MAIL);
    let mut msg = inbound("yes");
    msg.context_prefix = Some("[Thread history]\na@b.com: earlier\n[End thread history]".into());
    msg.quoted_text = Some(QuotedText::Ready("the quote".into()));

    f.core.handle(&d, msg).await.unwrap();

    let written = f.writer.inbound.lock().unwrap()[0].0.clone();
    let history = written.find("[Thread history]").unwrap();
    let quote = written.find("[Quoted message]").unwrap();
    let question = written.rfind("yes").unwrap();
    assert!(history < quote && quote < question);
}

#[tokio::test]
async fn the_read_cursor_advances_only_after_the_inbound_row_is_written() {
    let flag = Arc::new(AtomicBool::new(false));
    let f = plain("done");
    let d = driver(MAIL);
    let mut msg = inbound("hi");
    msg.after_persisted = Some(Arc::new(MarkPersisted(flag.clone())));
    f.core.handle(&d, msg).await.unwrap();
    assert!(flag.load(Ordering::SeqCst));

    let flag = Arc::new(AtomicBool::new(false));
    let f = plain("done");
    f.writer.fail_write.store(true, Ordering::SeqCst);
    let d = driver(MAIL);
    let mut msg = inbound("hi");
    msg.after_persisted = Some(Arc::new(MarkPersisted(flag.clone())));
    assert!(f.core.handle(&d, msg).await.is_err());
    assert!(!flag.load(Ordering::SeqCst));
}

#[tokio::test]
async fn attachments_are_resolved_and_written_with_the_message() {
    // Inbound attachments exist on WeCom today and nowhere else. Here they are
    // a property of the pipeline, so a channel gets them by having them.
    let f = plain("done");
    let d = driver(MAIL);
    let mut msg = inbound("see attached");
    msg.attachments.push(InboundAttachment {
        filename: "report.pdf".into(),
        mime: "application/pdf".into(),
        size_hint: Some(3),
        source: AttachmentSource::Ready(vec![1, 2, 3]),
    });

    f.core.handle(&d, msg).await.unwrap();
    assert_eq!(f.writer.inbound.lock().unwrap()[0].2, 1);
}

fn pdf(filename: &str) -> InboundAttachment {
    InboundAttachment {
        filename: filename.into(),
        mime: "application/pdf".into(),
        size_hint: Some(3),
        source: AttachmentSource::Ready(vec![1, 2, 3]),
    }
}

#[tokio::test]
async fn an_untyped_attachment_is_typed_and_named_from_its_bytes() {
    // WeCom declares neither. An empty type was refused by the store, and a
    // bare `file` reached the agent as a path rather than as a picture.
    let f = plain("done");
    let d = driver(MAIL);
    let mut msg = inbound("这是什么");
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    png.extend_from_slice(&[0; 16]);
    msg.attachments.push(InboundAttachment {
        filename: "file".into(),
        mime: String::new(),
        size_hint: None,
        source: AttachmentSource::Ready(png),
    });

    f.core.handle(&d, msg).await.unwrap();

    assert_eq!(
        *f.writer.uploads.lock().unwrap(),
        [("file.png".to_string(), "image/png".to_string())]
    );
}

#[tokio::test]
async fn uploaded_attachments_reach_the_turn() {
    // The agent used to get the question and none of the files.
    let f = plain("done");
    let d = driver(MAIL);
    let mut msg = inbound("compare these");
    msg.attachments.push(pdf("a.pdf"));
    msg.attachments.push(pdf("b.pdf"));

    f.core.handle(&d, msg).await.unwrap();

    let inputs = f.turn_inputs.lock().unwrap();
    assert_eq!(inputs[0].1, ["bucket/a.pdf", "bucket/b.pdf"]);
    assert!(!inputs[0].0.contains("could not be retrieved"));
}

#[tokio::test]
async fn an_attachment_that_did_not_upload_is_named_to_the_agent_only() {
    let f = plain("done");
    f.writer.fail_uploads.store(true, Ordering::SeqCst);
    let d = driver(MAIL);
    let mut msg = inbound("see attached");
    msg.attachments.push(pdf("report.pdf"));

    f.core.handle(&d, msg).await.unwrap();

    let inputs = f.turn_inputs.lock().unwrap();
    assert!(inputs[0].1.is_empty());
    assert!(inputs[0]
        .0
        .contains("[1 attachment(s) the user sent could not be retrieved: report.pdf]"));
    // The stored message is what the user sent, not a note to the agent.
    let written = f.writer.inbound.lock().unwrap();
    assert!(!written[0].0.contains("could not be retrieved"));
}

/// A turn that attaches a file part-way through, the way `send` does.
struct AttachingTurns {
    session_id: String,
    filename: &'static str,
    reply: &'static str,
}

#[async_trait]
impl TurnRunner for AttachingTurns {
    async fn run(
        &self,
        _acp: &str,
        _display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        let attached = super::turn_attachments::attach(
            &self.session_id,
            SessionAttachment {
                filename: self.filename.into(),
                mime: "text/markdown".into(),
                size: 1,
                bucket_path: format!("bucket/{}", self.filename),
                local_path: Some(format!("/tmp/{}", self.filename)),
            },
        );
        assert!(attached, "the window must be open while the turn runs");
        Ok(self.reply.to_string())
    }
}

fn attaching_fixture(
    chat: &'static str,
    filename: &'static str,
    reply: &'static str,
) -> (Core, Arc<FakeWriter>) {
    let writer = Arc::new(FakeWriter::default());
    (
        Core {
            dedup: Arc::new(FakeDedup::default()),
            router: Arc::new(FakeRouter::default()),
            identity: Arc::new(FakeIdentity::default()),
            writer: writer.clone(),
            turns: Arc::new(AttachingTurns {
                // Matches what FakeRouter builds for `inbound_from(chat)`.
                // Distinct per test: the registry is process-global, so a
                // shared id would let parallel tests close each other's
                // windows.
                session_id: format!("session-for-wecom://bot-a/single/{chat}"),
                filename,
                reply,
            }),
            commands: Arc::new(FakeCommands::default()),
            approvals: None,
            turn_start_deadline: TURN_START_DEADLINE,
        },
        writer,
    )
}

#[tokio::test]
async fn a_streamed_reply_is_written_even_when_the_file_delivery_fails() {
    // WeCom: the stream finish already sent the text; uploading the attached
    // file then looked up a process-global gateway holder that a reload had
    // cleared. Failing that send used to skip write_reply, so the desktop
    // session never got the answer the chat already showed.
    let (core, writer) = attaching_fixture("u-att-fail", "hello.txt", "created /tmp/hello.txt");
    let d = FakeDriver {
        caps: Some(IM),
        fail_attachment_deliver: true,
        ..Default::default()
    };

    let outcome = core
        .handle(&d, inbound_from("u-att-fail", "create hello.txt"))
        .await
        .expect("the session reply must not depend on the file send");

    assert!(matches!(outcome, Outcome::Handled { .. }));
    assert_eq!(
        writer.replies.lock().unwrap().as_slice(),
        ["created /tmp/hello.txt"]
    );
    // The reply names a file the chat never got, so the chat is told.
    let delivered = d.delivered.lock().unwrap();
    assert!(delivered.last().unwrap().0.contains("not running"));
}

/// A link that has expired by the time it is fetched.
struct DeadLink;

#[async_trait]
impl teamclu_gateway::driver::FetchAttachment for DeadLink {
    async fn fetch(&self) -> Result<Vec<u8>, DriverError> {
        Err(DriverError::Transport("410 Gone".into()))
    }
}

fn dead(filename: &str) -> InboundAttachment {
    InboundAttachment {
        source: AttachmentSource::Deferred(Arc::new(DeadLink)),
        ..pdf(filename)
    }
}

#[tokio::test]
async fn a_question_is_answered_without_the_attachment_that_failed() {
    let f = plain("done");
    let mut msg = inbound("compare these");
    msg.attachments.push(dead("a.pdf"));
    msg.attachments.push(pdf("b.pdf"));

    f.core.handle(&driver(MAIL), msg).await.unwrap();

    let inputs = f.turn_inputs.lock().unwrap();
    assert_eq!(inputs[0].1, ["bucket/b.pdf"]);
    assert!(inputs[0].0.contains("could not be retrieved: a.pdf]"));
}

#[tokio::test]
async fn a_lone_attachment_that_failed_is_asked_for_again() {
    let f = plain("done");
    let mut msg = inbound("");
    msg.attachments.push(dead("a.pdf"));

    let error = f.core.handle(&driver(MAIL), msg).await.unwrap_err();

    assert!(f.turn_inputs.lock().unwrap().is_empty());
    let notice = gateway_turn_failure_notice(&error);
    assert!(notice.contains("a.pdf"), "{notice}");
    assert!(!notice.contains("410"), "{notice}");
}

#[tokio::test]
async fn a_file_sent_during_the_turn_rides_out_with_the_reply() {
    // The duplicate this removes: `send` used to push the file and record its
    // own message, and then the turn's reply — usually a paragraph describing
    // the file it had just sent — arrived as a second message.
    let (core, writer) = attaching_fixture("u-att-1", "poem.md", "wrote you a poem");
    let d = driver(MAIL);

    core.handle(&d, inbound_from("u-att-1", "write me a poem"))
        .await
        .unwrap();

    let delivered = d.delivered.lock().unwrap();
    assert_eq!(delivered.len(), 1, "one message, not one per file");
    // And exactly one row in the session, carrying both.
    assert_eq!(writer.replies.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_channel_that_cannot_upload_still_names_the_file() {
    // Feishu today. Dropping the attachment silently is what happens now; the
    // reader has to at least learn that a file exists.
    let (core, _w) = attaching_fixture("u-att-2", "poem.md", "wrote you a poem");
    let no_media = ChannelCaps {
        media_upload: false,
        ..MAIL
    };
    let d = driver(no_media);

    core.handle(&d, inbound_from("u-att-2", "write me a poem"))
        .await
        .unwrap();

    let delivered = d.delivered.lock().unwrap();
    assert!(
        delivered[0].0.contains("poem.md"),
        "got: {}",
        delivered[0].0
    );
}

#[tokio::test]
async fn the_attachment_window_is_closed_after_the_turn() {
    // Left open, the next `send` on this session would attach to a reply that
    // has already gone out, and the file would never appear anywhere.
    let (core, _w) = attaching_fixture("u-att-3", "poem.md", "done");
    let d = driver(MAIL);
    core.handle(&d, inbound_from("u-att-3", "write me a poem"))
        .await
        .unwrap();

    assert!(!super::turn_attachments::is_open(
        "session-for-wecom://bot-a/single/u-att-3"
    ));
}

#[tokio::test]
async fn the_sender_is_the_human_and_falls_back_to_their_id() {
    // WeCom callbacks carry no display name; "" would reach the agent as an
    // anonymous speaker.
    let f = plain("done");
    let d = driver(MAIL);
    f.core.handle(&d, inbound("hi")).await.unwrap();

    assert_eq!(f.identity.urns.lock().unwrap()[0], "urn:wecom:user:u-1");
    assert_eq!(
        f.writer.inbound.lock().unwrap()[0].1,
        "actor-for-urn:wecom:user:u-1"
    );
    assert!(
        f.turn_log.lock().unwrap()[0].ends_with(":u-1"),
        "display falls back to the id"
    );
}

#[tokio::test]
async fn a_help_command_is_answered_without_creating_a_session() {
    // Asking for help in a chat the bot has never seen must not leave a
    // session behind as a side effect.
    let f = fixture(
        "unused",
        vec![],
        FakeCommands {
            handled: vec![("help", "here is help")],
            ..Default::default()
        },
    );
    let d = driver(IM);

    let outcome = f.core.handle(&d, inbound("/help")).await.unwrap();

    assert_eq!(outcome, Outcome::Command { handled: true });
    assert!(
        f.router.bindings.lock().unwrap().is_empty(),
        "no session made"
    );
    assert!(f.turn_log.lock().unwrap().is_empty(), "no turn run");
    assert_eq!(d.delivered.lock().unwrap()[0].0, "here is help");
}

#[tokio::test]
async fn a_session_command_runs_against_the_resolved_session() {
    let f = fixture(
        "unused",
        vec![],
        FakeCommands {
            handled: vec![("compact", "compacted")],
            ..Default::default()
        },
    );
    let d = driver(IM);

    let outcome = f.core.handle(&d, inbound("/compact")).await.unwrap();

    assert_eq!(outcome, Outcome::Command { handled: true });
    let seen = f.commands.seen.lock().unwrap();
    assert_eq!(seen[0].0, "compact");
    assert!(seen[0].1.starts_with("acp-for-"), "got a real session id");
    assert!(
        f.turn_log.lock().unwrap().is_empty(),
        "a command is not a turn"
    );
}

#[tokio::test]
async fn an_unknown_command_says_so_instead_of_starting_a_turn() {
    let f = plain("unused");
    let d = driver(IM);

    let outcome = f.core.handle(&d, inbound("/nonsense")).await.unwrap();

    assert_eq!(outcome, Outcome::Command { handled: false });
    assert_eq!(d.delivered.lock().unwrap()[0].0, "unknown: /nonsense");
    assert!(f.turn_log.lock().unwrap().is_empty());
}

// ── Tool approvals put to the chat ──────────────────────────────────────────

use crate::channels::approvals::{
    ApprovalDesk, ApprovalKind, ApprovalRequest, ChatAction, ChatDecision, QuestionOption,
    QuestionSpec, Settled,
};
use teamclu_gateway::i18n::{self as gw_i18n, MsgKey as GwMsgKey};

/// The session the fake router gives `inbound(..)`.
const ACP_FOR_U1: &str = "acp-for-wecom://bot-a/single/u-1";

fn ask(id: &str) -> ApprovalRequest {
    ApprovalRequest {
        request_id: id.into(),
        agent_id: "agent-1".into(),
        summary: "bash: date".into(),
        kind: ApprovalKind::Permission {
            offers_always: true,
        },
    }
}

fn question(id: &str) -> ApprovalRequest {
    ApprovalRequest {
        request_id: id.into(),
        agent_id: "agent-1".into(),
        summary: "去哪个城市？".into(),
        kind: ApprovalKind::Question {
            questions: vec![QuestionSpec {
                question: "去哪个城市？".into(),
                header: String::new(),
                options: vec![
                    QuestionOption {
                        label: "北京".into(),
                        description: String::new(),
                    },
                    QuestionOption {
                        label: "上海".into(),
                        description: String::new(),
                    },
                ],
                multiple: false,
            }],
        },
    }
}

/// A desk whose run loop settles every decision with `answer`, recording
/// `(request_id, granted, approver)`.
fn desk_answering(
    answer: Settled,
) -> (
    Arc<ApprovalDesk>,
    Arc<Mutex<Vec<(String, ChatAction, String)>>>,
) {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<ChatDecision>(8);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Some(d) = rx.recv().await {
            log.lock()
                .unwrap()
                .push((d.request_id.clone(), d.action.clone(), d.approver.clone()));
            let _ = d.reply.send(answer);
        }
    });
    (Arc::new(ApprovalDesk::new(tx)), seen)
}

fn granted_once() -> ChatAction {
    ChatAction::Permission {
        granted: true,
        option_id: Some("once".into()),
    }
}

/// A turn that stops on a request, the way a real one does, then finishes.
struct AskingTurns {
    desk: Arc<ApprovalDesk>,
    request: ApprovalRequest,
}

#[async_trait]
impl TurnRunner for AskingTurns {
    async fn run(
        &self,
        acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        _on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        self.desk.raise(acp, self.request.clone());
        // Long enough for the core to put the request to the chat.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        Ok("done".into())
    }
}

fn asking_core(desk: Arc<ApprovalDesk>) -> (Core, Arc<FakeWriter>) {
    asking_core_with(desk, ask("r1"))
}

fn asking_core_with(desk: Arc<ApprovalDesk>, request: ApprovalRequest) -> (Core, Arc<FakeWriter>) {
    let writer = Arc::new(FakeWriter::default());
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: writer.clone(),
        turns: Arc::new(AskingTurns {
            desk: desk.clone(),
            request,
        }),
        commands: Arc::new(FakeCommands::default()),
        approvals: Some(desk),
        turn_start_deadline: TURN_START_DEADLINE,
    };
    (core, writer)
}

fn approval_notice() -> String {
    gw_i18n::t(
        GwMsgKey::ApprovalRequested("bash: date", true),
        gw_i18n::locale(),
    )
}

#[tokio::test]
async fn a_permission_request_mid_turn_is_put_to_the_chat() {
    for caps in [IM, MAIL] {
        let (desk, _) = desk_answering(Settled::Resolved);
        let (core, _) = asking_core(desk);
        let d = driver(caps);
        core.handle(&d, inbound("run the report")).await.unwrap();

        let delivered = d.delivered.lock().unwrap().clone();
        assert!(
            delivered.contains(&(approval_notice(), None)),
            "streaming_edit={}: the chat was never asked; got {delivered:?}",
            caps.streaming_edit
        );
    }
}

#[tokio::test]
async fn a_permission_comes_with_buttons_that_name_it() {
    let (desk, _) = desk_answering(Settled::Resolved);
    let (core, _) = asking_core(desk);
    let d = driver(IM);
    core.handle(&d, inbound("run the report")).await.unwrap();

    let cards = d.cards.lock().unwrap().clone();
    assert_eq!(cards.len(), 1);
    let replies: Vec<&str> = cards[0].choices.iter().map(|c| c.reply.as_str()).collect();
    assert_eq!(replies, ["/allow #r1", "/always #r1", "/deny #r1"]);
    assert_eq!(cards[0].prompt, "bash: date");
}

#[tokio::test]
async fn a_question_comes_with_one_button_per_option() {
    let (desk, _) = desk_answering(Settled::Resolved);
    let (core, _) = asking_core_with(desk, question("q1"));
    let d = driver(IM);
    core.handle(&d, inbound("plan my trip")).await.unwrap();

    let cards = d.cards.lock().unwrap().clone();
    assert_eq!(cards.len(), 1);
    let choices: Vec<(&str, &str)> = cards[0]
        .choices
        .iter()
        .map(|c| (c.label.as_str(), c.reply.as_str()))
        .collect();
    assert_eq!(
        choices,
        [("北京", "/answer #q1 1"), ("上海", "/answer #q1 2")]
    );
    // The text is the fallback: it lists the options for typing an answer.
    let text = &d.delivered.lock().unwrap()[1].0;
    assert!(
        text.contains("1) 北京") && text.contains("2) 上海"),
        "{text}"
    );
}

/// A turn that reports the tool calls it starts.
struct SteppingTurns;

#[async_trait]
impl TurnRunner for SteppingTurns {
    async fn run(
        &self,
        _acp: &str,
        _sender_display: &str,
        _prompt: &str,
        _attachment_urls: &[String],
        on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        if let Some(tx) = on_delta {
            let _ = tx
                .send(teamclu_gateway::TurnUpdate::Step("bash: date".into()))
                .await;
            let _ = tx
                .send(teamclu_gateway::TurnUpdate::Reply("half".into()))
                .await;
        }
        Ok("done".into())
    }
}

#[tokio::test]
async fn steps_reach_the_driver_and_do_not_count_as_reply_edits() {
    let core = Core {
        dedup: Arc::new(FakeDedup::default()),
        router: Arc::new(FakeRouter::default()),
        identity: Arc::new(FakeIdentity::default()),
        writer: Arc::new(FakeWriter::default()),
        turns: Arc::new(SteppingTurns),
        commands: Arc::new(FakeCommands::default()),
        approvals: None,
        turn_start_deadline: TURN_START_DEADLINE,
    };
    let d = driver(IM);
    core.handle(&d, inbound("go")).await.unwrap();

    assert_eq!(
        d.steps.lock().unwrap().as_slice(),
        &["bash: date".to_string()]
    );
    let updates = d.updates.lock().unwrap().clone();
    assert_eq!(updates.first().map(|u| u.0.as_str()), Some("half"));
}

#[tokio::test]
async fn allow_settles_the_request_and_records_who_answered() {
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, writer) = asking_core(desk.clone());
    desk.raise(ACP_FOR_U1, ask("r1"));
    let d = driver(IM);

    let outcome = core.handle(&d, inbound("/allow")).await.unwrap();

    assert_eq!(outcome, Outcome::Command { handled: true });
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        &[("r1".to_string(), granted_once(), "u-1".to_string())]
    );
    let locale = gw_i18n::locale();
    assert_eq!(
        d.delivered.lock().unwrap().as_slice(),
        &[(
            gw_i18n::t(GwMsgKey::ApprovalAllowedOnce("u-1", "bash: date"), locale),
            Some("req-1".to_string())
        )]
    );
    // The record is the approver's own message in the session.
    assert_eq!(
        writer.inbound.lock().unwrap().as_slice(),
        &[(
            gw_i18n::t(GwMsgKey::ApprovalRecordAllowedOnce("bash: date"), locale),
            "actor-for-urn:wecom:user:u-1".to_string(),
            0
        )]
    );
}

#[tokio::test]
async fn deny_in_chinese_is_a_denial() {
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, _) = asking_core(desk.clone());
    desk.raise(ACP_FOR_U1, ask("r1"));
    let d = driver(IM);

    core.handle(&d, inbound("/拒绝")).await.unwrap();

    assert!(matches!(
        seen.lock().unwrap()[0].1,
        ChatAction::Permission { granted: false, .. }
    ));
}

#[tokio::test]
async fn a_group_passer_by_cannot_settle_someone_elses_approval() {
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, _) = asking_core(desk.clone());
    let acp = "acp-for-wecom://bot-a/group/g-1";
    desk.note_requester(acp, "alice", true);
    desk.raise(acp, ask("r1"));
    let d = driver(IM);

    let mut msg = inbound("/allow");
    msg.conversation.kind = ConversationKind::Group;
    msg.conversation.id = "g-1".into();
    msg.sender.external_id = "bob".into();
    core.handle(&d, msg).await.unwrap();

    assert!(seen.lock().unwrap().is_empty());
    assert!(
        d.delivered.lock().unwrap()[0].0.contains("发起")
            || d.delivered.lock().unwrap()[0]
                .0
                .to_lowercase()
                .contains("approver")
            || d.delivered.lock().unwrap()[0].0.contains("asked"),
        "{:?}",
        d.delivered.lock().unwrap()
    );
}

#[tokio::test]
async fn a_card_press_settles_the_request_it_names() {
    // A button sends `/allow #<id>`; with two requests waiting, that is the
    // one settled, not the oldest.
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, _) = asking_core(desk.clone());
    desk.raise(ACP_FOR_U1, ask("r1"));
    desk.raise(ACP_FOR_U1, ask("r2"));
    let d = driver(IM);

    core.handle(&d, inbound("/allow #r2")).await.unwrap();

    assert_eq!(seen.lock().unwrap()[0].0, "r2");
}

#[tokio::test]
async fn answer_settles_a_question_and_records_the_answer() {
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, writer) = asking_core(desk.clone());
    desk.raise(ACP_FOR_U1, question("q1"));
    let d = driver(IM);

    core.handle(&d, inbound("/answer 2")).await.unwrap();

    assert_eq!(
        seen.lock().unwrap()[0].1,
        ChatAction::Question {
            answers_json: r#"[["上海"]]"#.into(),
            reject: false,
        }
    );
    let locale = gw_i18n::locale();
    assert_eq!(
        d.delivered.lock().unwrap()[0].0,
        gw_i18n::t(GwMsgKey::QuestionAnswered("u-1", "上海"), locale)
    );
    assert_eq!(
        writer.inbound.lock().unwrap()[0].0,
        gw_i18n::t(GwMsgKey::QuestionRecordAnswered("上海"), locale)
    );
}

#[tokio::test]
async fn allow_on_a_question_points_at_answer() {
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, _) = asking_core(desk.clone());
    desk.raise(ACP_FOR_U1, question("q1"));
    let d = driver(IM);

    core.handle(&d, inbound("/allow")).await.unwrap();

    assert!(seen.lock().unwrap().is_empty());
    assert_eq!(
        d.delivered.lock().unwrap()[0].0,
        gw_i18n::t(
            GwMsgKey::UseAnswerForQuestion("去哪个城市？"),
            gw_i18n::locale()
        )
    );
}

#[tokio::test]
async fn allow_with_nothing_pending_says_so_and_records_nothing() {
    let (desk, seen) = desk_answering(Settled::Resolved);
    let (core, writer) = asking_core(desk);
    let d = driver(IM);

    core.handle(&d, inbound("/allow")).await.unwrap();

    assert!(seen.lock().unwrap().is_empty());
    assert!(writer.inbound.lock().unwrap().is_empty());
    assert_eq!(
        d.delivered.lock().unwrap()[0].0,
        gw_i18n::t(GwMsgKey::ApprovalNothingPending, gw_i18n::locale())
    );
}

#[tokio::test]
async fn allow_after_the_desktop_answered_is_told_so() {
    let (desk, _) = desk_answering(Settled::AlreadyHandled);
    let (core, writer) = asking_core(desk.clone());
    desk.raise(ACP_FOR_U1, ask("r1"));
    let d = driver(IM);

    core.handle(&d, inbound("/allow")).await.unwrap();

    assert!(writer.inbound.lock().unwrap().is_empty());
    assert_eq!(
        d.delivered.lock().unwrap()[0].0,
        gw_i18n::t(GwMsgKey::ApprovalAlreadyHandled, gw_i18n::locale())
    );
}

#[cfg(test)]
mod object_key_tests {
    use crate::channels::core::safe_object_name;

    #[test]
    fn a_non_ascii_name_survives_as_a_usable_key() {
        // The store rejects non-ASCII keys outright: `诗一首.md` came back
        // `validation_failed: Invalid key`, so the chat got the file and the
        // session copy had no download.
        assert_eq!(safe_object_name("诗一首.md"), "file.md");
        assert_eq!(safe_object_name("报告 final.pdf"), "final.pdf");
    }

    #[test]
    fn an_ascii_name_is_left_alone() {
        assert_eq!(safe_object_name("report-v2.pdf"), "report-v2.pdf");
        assert_eq!(safe_object_name("a_b.c-d.txt"), "a_b.c-d.txt");
    }

    #[test]
    fn a_name_with_nothing_usable_still_yields_a_key() {
        // Never empty: an empty segment would make the key end in `-`.
        assert!(!safe_object_name("中文").is_empty());
        assert!(!safe_object_name("...").is_empty());
        assert_eq!(safe_object_name("中文"), "file");
    }
}

#[test]
fn credit_refusals_reach_the_channel_as_a_readable_notice() {
    let empty_wallet = CoreError::Turn(
        r#"agent turn failed: 402: {"code":"insufficient_credits","message":"the team's credit balance is exhausted"}"#
            .into(),
    );
    let notice = gateway_turn_failure_notice(&empty_wallet);
    assert_eq!(
        notice,
        gw_i18n::t(GwMsgKey::TeamCreditsExhausted, gw_i18n::locale())
    );
    assert!(!notice.contains("insufficient_credits"));

    let quota = CoreError::Turn(
        r#"agent turn failed: 402: {"code":"quota_exceeded","message":"member quota reached"}"#
            .into(),
    );
    assert_eq!(
        gateway_turn_failure_notice(&quota),
        gw_i18n::t(GwMsgKey::MemberQuotaExceeded, gw_i18n::locale())
    );

    // Anything else keeps the runtime's own words.
    let other = CoreError::Turn("agent turn failed: 400 You're out of extra usage.".into());
    assert!(gateway_turn_failure_notice(&other).contains("out of extra usage"));
}

#[test]
fn moderation_blocks_reach_the_channel_as_a_readable_notice() {
    let blocked = CoreError::Turn(
        "agent turn failed: 400 Output data may contain inappropriate content.".into(),
    );
    assert_eq!(
        gateway_turn_failure_notice(&blocked),
        gw_i18n::t(GwMsgKey::ContentModerationBlocked, gw_i18n::locale())
    );
}

/// #2378: prod serves public attachment URLs only for
/// `<uuid>/<uuid>/<uuid>/<name>`; a `<uuid>-<name>` key is a 404 there.
#[test]
fn attachment_keys_put_the_filename_in_its_own_segment() {
    let key = super::attachment_object_key("team-1", "sess-1", "诗 一首.jpg");
    let parts: Vec<&str> = key.split('/').collect();
    assert_eq!(parts.len(), 4, "{key}");
    assert_eq!(&parts[..2], &["team-1", "sess-1"]);
    assert!(uuid::Uuid::parse_str(parts[2]).is_ok(), "{key}");
    assert_eq!(parts[3], super::safe_object_name("诗 一首.jpg"));
}
