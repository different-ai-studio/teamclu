//! The core's traits, implemented over what the daemon already has.
//!
//! Nothing new is invented here: `AmuxdChannelStore` already inserts and
//! broadcasts, `AmuxdAgentHandle` already drives turns, `commands::dispatch`
//! already answers slash commands. What changes is that there is now exactly
//! one caller of each, instead of one per channel.

use std::sync::Arc;

use async_trait::async_trait;
use teamclu_gateway::{
    driver::SessionAttachment, AgentHandle, AttachmentRecord, ChannelStore, StoreError,
};

use super::{
    CommandRunner, CoreError, IdentityMapper, PendingUpload, SessionRef, SessionRouter,
    SessionWriter, TurnRunner, WrittenInbound,
};

fn route(e: StoreError) -> CoreError {
    CoreError::Route(e.to_string())
}

/// Team-scoped session resolution: binding → session, created on first contact.
pub struct StoreRouter {
    pub store: Arc<dyn ChannelStore>,
    pub team_id: String,
    pub primary_agent_actor_id: String,
    pub agent_owner_actor_ids: Vec<String>,
}

#[async_trait]
impl SessionRouter for StoreRouter {
    async fn resolve(
        &self,
        binding: &str,
        title: &str,
        external_actor_id: &str,
    ) -> Result<SessionRef, CoreError> {
        let outcome = self
            .store
            .ensure_session(
                &self.team_id,
                binding,
                title,
                &self.primary_agent_actor_id,
                &self.agent_owner_actor_ids,
                std::slice::from_ref(&external_actor_id.to_string()),
            )
            .await
            .map_err(route)?;
        Ok(SessionRef {
            session_id: outcome.session_id,
            acp_session_id: outcome.acp_session_id,
        })
    }
}

pub struct StoreIdentity {
    pub store: Arc<dyn ChannelStore>,
    pub team_id: String,
    /// `"wecom"` / `"feishu"` — the `source` column on the actor.
    pub source: &'static str,
}

#[async_trait]
impl IdentityMapper for StoreIdentity {
    async fn actor_for(&self, urn: &str, display_name: &str) -> Result<String, CoreError> {
        self.store
            .ensure_external_actor(&self.team_id, self.source, urn, display_name)
            .await
            .map_err(|e| CoreError::Identity(e.to_string()))
    }

    async fn join(&self, session_id: &str, actor_id: &str) -> Result<(), CoreError> {
        // A failure here is not fatal: the message still belongs in the
        // session, and the participant list is repaired on the next message.
        if let Err(e) = self.store.add_participant(session_id, actor_id).await {
            tracing::warn!(session_id, error = %e, "gateway: add_participant failed");
        }
        Ok(())
    }
}

/// Writes and broadcasts — the #933 write service, as far as it exists today.
///
/// `AmuxdChannelStore::record_*` already publishes `message.created` after each
/// insert, so "write" and "broadcast" are one call. When the write service
/// lands properly (mention semantics, claim-before-publish), this is the single
/// place that changes.
pub struct StoreWriter {
    pub store: Arc<dyn ChannelStore>,
    /// Who agent replies are attributed to.
    pub agent_actor_id: String,
    pub team_id: String,
}

#[async_trait]
impl SessionWriter for StoreWriter {
    async fn write_inbound(
        &self,
        session_id: &str,
        actor_id: &str,
        text: &str,
        attachments: Vec<PendingUpload>,
        external_message_id: &str,
    ) -> Result<WrittenInbound, CoreError> {
        let mut records = Vec::with_capacity(attachments.len());
        let mut fragments = Vec::new();
        let mut attachment_urls = Vec::new();
        let mut failed_uploads = Vec::new();
        for upload in &attachments {
            // An upload failure keeps the message: the agent still needs the
            // text and the filename, even if clients cannot download the bytes.
            let record = match self.upload(session_id, upload).await {
                Ok(a) => {
                    // What the store hands back is the download URL.
                    attachment_urls.push(a.bucket_path.clone());
                    AttachmentRecord {
                        filename: a.filename,
                        mime: a.mime,
                        size: upload.bytes.len(),
                        bucket_path: a.bucket_path,
                        local_path: a.local_path,
                    }
                }
                Err(e) => {
                    failed_uploads.push(upload.filename.clone());
                    tracing::warn!(session_id, error = %e, "attachment upload failed; recording metadata only");
                    AttachmentRecord {
                        filename: upload.filename.clone(),
                        mime: upload.mime.clone(),
                        size: upload.bytes.len(),
                        bucket_path: String::new(),
                        local_path: None,
                    }
                }
            };
            fragments.push(attachment_fragment(&record));
            records.push(record);
        }

        // Same rendering convention the desktop's own upload path produces, so
        // an attachment from a channel and one from the app look alike in the
        // message list.
        let content = match (text.trim().is_empty(), fragments.is_empty()) {
            (_, true) => text.to_string(),
            (true, false) => fragments.join("\n"),
            (false, false) => format!("{text}\n{}", fragments.join("\n")),
        };

        let message_id = self
            .store
            .record_message_with_attachments(
                session_id,
                actor_id,
                &content,
                Some(external_message_id),
                records,
            )
            .await
            .map_err(|e| CoreError::Write(e.to_string()))?;
        Ok(WrittenInbound {
            message_id,
            attachment_urls,
            failed_uploads,
        })
    }

    async fn write_reply(
        &self,
        session_id: &str,
        text: &str,
        attachments: Vec<SessionAttachment>,
    ) -> Result<String, CoreError> {
        if attachments.is_empty() {
            return self
                .store
                .record_agent_reply(session_id, &self.agent_actor_id, text, None)
                .await
                .map_err(|e| CoreError::Write(e.to_string()));
        }
        let records = attachments
            .into_iter()
            .map(|a| AttachmentRecord {
                filename: a.filename,
                mime: a.mime,
                size: a.size,
                bucket_path: a.bucket_path,
                local_path: a.local_path,
            })
            .collect();
        self.store
            .record_agent_reply_with_attachments(
                session_id,
                &self.agent_actor_id,
                text,
                None,
                records,
            )
            .await
            .map_err(|e| CoreError::Write(e.to_string()))
    }

    async fn upload(
        &self,
        session_id: &str,
        upload: &PendingUpload,
    ) -> Result<SessionAttachment, CoreError> {
        // Team- and session-scoped, so both directions land in one place.
        let bucket_path = super::attachment_object_key(&self.team_id, session_id, &upload.filename);
        let stored = self
            .store
            .upload_attachment(&bucket_path, upload.bytes.clone(), &upload.mime)
            .await
            .map_err(|e| CoreError::Write(e.to_string()))?;
        Ok(SessionAttachment {
            filename: upload.filename.clone(),
            mime: upload.mime.clone(),
            size: upload.bytes.len(),
            bucket_path: stored,
            // Carried through so a channel that uploads media itself can read
            // the bytes back at delivery time.
            local_path: upload.local_path.clone(),
        })
    }
}

/// How a received file reads in the message text: the markers the desktop
/// writes for its own uploads (`use-chat-send.ts`), which is what lets the
/// message list show a picture instead of an empty bubble. A file that did not
/// upload has no URL, so it is named with its size alone.
fn attachment_fragment(record: &AttachmentRecord) -> String {
    let (name, size) = (&record.filename, human_size(record.size));
    match record.bucket_path.as_str() {
        "" => format!("[Attachment: {name}] ({size})"),
        url if record.mime.starts_with("image/") => format!("[Image: {name}] (url: {url})"),
        url => format!("[Attachment: {name}] (url: {url}, size: {size})"),
    }
}

fn human_size(bytes: usize) -> String {
    const KB: usize = 1024;
    const MB: usize = KB * 1024;
    match bytes {
        b if b >= MB => format!("{:.1} MB", b as f64 / MB as f64),
        b if b >= KB => format!("{:.1} KB", b as f64 / KB as f64),
        b => format!("{b} B"),
    }
}

/// Drives the turn through the agent handle the gateways already share.
pub struct AgentTurns {
    /// The channel's own patience, from its caps. Held here because the core
    /// is built per driver, so there is exactly one value in play per channel.
    pub turn_timeout: std::time::Duration,
    pub agent: Arc<dyn AgentHandle>,
}

#[async_trait]
impl TurnRunner for AgentTurns {
    async fn active_turn(&self, binding: &str) -> Option<String> {
        self.agent.active_turn(binding).await
    }

    async fn append_to_active_turn(
        &self,
        acp_session_id: &str,
        sender_display: &str,
        prompt: &str,
        attachment_urls: &[String],
        message_id: &str,
    ) -> Result<bool, CoreError> {
        self.agent
            .append_to_active_turn(
                &acp_session_id.to_string(),
                sender_display,
                prompt,
                attachment_urls,
                message_id,
            )
            .await
            .map_err(|e| CoreError::Turn(e.to_string()))
    }

    async fn queue_silent(
        &self,
        acp_session_id: &str,
        context: teamclu_gateway::SilentContext,
    ) -> Result<(), CoreError> {
        self.agent
            .queue_silent(&acp_session_id.to_string(), context)
            .await
            .map_err(|e| CoreError::Turn(e.to_string()))
    }

    async fn run(
        &self,
        acp_session_id: &str,
        sender_display: &str,
        prompt: &str,
        attachment_urls: &[String],
        on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
    ) -> Result<String, CoreError> {
        self.run_notifying(
            acp_session_id,
            sender_display,
            prompt,
            attachment_urls,
            on_delta,
            None,
        )
        .await
    }

    async fn run_notifying(
        &self,
        acp_session_id: &str,
        sender_display: &str,
        prompt: &str,
        attachment_urls: &[String],
        on_delta: Option<tokio::sync::mpsc::Sender<teamclu_gateway::TurnUpdate>>,
        on_started: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<String, CoreError> {
        let outcome = self
            .agent
            .send_prompt_reporting_start(
                &acp_session_id.to_string(),
                sender_display,
                prompt,
                attachment_urls,
                on_delta,
                on_started,
                self.turn_timeout,
            )
            .await
            .map_err(|e| CoreError::Turn(e.to_string()))?;
        Ok(outcome.reply_text)
    }
}

/// Slash commands, through the same two-layer dispatch every channel used.
pub struct GatewayCommands {
    pub agent: Arc<dyn AgentHandle>,
    pub store: Arc<dyn ChannelStore>,
}

#[async_trait]
impl CommandRunner for GatewayCommands {
    async fn dispatch(
        &self,
        name: &str,
        arg: Option<&str>,
        acp_session_id: &str,
    ) -> Result<Option<String>, CoreError> {
        use std::sync::Mutex;
        let locale = teamclu_gateway::i18n::locale();
        let cell: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let sink = cell.clone();
        let handled = teamclu_gateway::commands::dispatch(
            name,
            arg,
            self.agent.as_ref(),
            self.store.as_ref(),
            &acp_session_id.to_string(),
            locale,
            move |r| {
                *sink.lock().unwrap() = Some(r);
            },
        )
        .await
        .map_err(|e| CoreError::Turn(e.to_string()))?;

        let reply = cell.lock().unwrap().take();
        Ok(match (handled, reply) {
            // Handled with nothing to say still counts as handled — some
            // commands act and stay quiet.
            (true, r) => Some(r.unwrap_or_default()),
            (false, _) => None,
        })
    }

    fn needs_session(&self, name: &str) -> bool {
        teamclu_gateway::commands::needs_session(name)
    }

    fn unknown_command_text(&self, name: &str) -> String {
        teamclu_gateway::commands::unknown_command_reply(name, teamclu_gateway::i18n::locale())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;

    fn record(filename: &str, mime: &str, bucket_path: &str) -> AttachmentRecord {
        AttachmentRecord {
            filename: filename.into(),
            mime: mime.into(),
            size: 2048,
            bucket_path: bucket_path.into(),
            local_path: None,
        }
    }

    #[test]
    fn a_received_file_reads_the_way_the_desktop_writes_its_own() {
        assert_eq!(
            attachment_fragment(&record("file.jpg", "image/jpeg", "https://s/a/file.jpg")),
            "[Image: file.jpg] (url: https://s/a/file.jpg)"
        );
        assert_eq!(
            attachment_fragment(&record("a.pdf", "application/pdf", "https://s/a/a.pdf")),
            "[Attachment: a.pdf] (url: https://s/a/a.pdf, size: 2.0 KB)"
        );
        // Nothing to link to when the upload failed.
        assert_eq!(
            attachment_fragment(&record("file.jpg", "image/jpeg", "")),
            "[Attachment: file.jpg] (2.0 KB)"
        );
    }

    #[test]
    fn attachment_sizes_read_as_sizes_not_byte_counts() {
        assert_eq!(human_size(512), "512 B");
        assert_eq!(human_size(2048), "2.0 KB");
        assert_eq!(human_size(3 * 1024 * 1024), "3.0 MB");
    }

    /// What `write_reply` handed the store.
    struct CapturingStore {
        replies: std::sync::Mutex<Vec<AttachmentRecord>>,
    }

    #[async_trait]
    impl ChannelStore for CapturingStore {
        async fn ensure_external_actor(
            &self,
            _team_id: &str,
            _source: &str,
            _source_id: &str,
            _display_name: &str,
        ) -> Result<String, StoreError> {
            Ok("actor".into())
        }

        async fn ensure_session(
            &self,
            _team_id: &str,
            _binding: &str,
            _title: &str,
            _primary_agent_actor_id: &str,
            _owner_member_actor_ids: &[String],
            _participant_actor_ids: &[String],
        ) -> Result<teamclu_gateway::EnsureSessionOutcome, StoreError> {
            Ok(teamclu_gateway::EnsureSessionOutcome {
                session_id: "sess".into(),
                acp_session_id: "acp".into(),
                created: true,
            })
        }

        async fn record_message(
            &self,
            _session_id: &str,
            _sender_actor_id: &str,
            _content: &str,
            _external_message_id: Option<&str>,
        ) -> Result<String, StoreError> {
            Ok("msg".into())
        }

        async fn record_agent_reply(
            &self,
            _session_id: &str,
            _sender_actor_id: &str,
            _content: &str,
            _external_message_id: Option<&str>,
        ) -> Result<String, StoreError> {
            Ok("reply".into())
        }

        async fn record_message_with_attachments(
            &self,
            _session_id: &str,
            _sender_actor_id: &str,
            _content: &str,
            _external_message_id: Option<&str>,
            _attachments: Vec<AttachmentRecord>,
        ) -> Result<String, StoreError> {
            Ok("msg".into())
        }

        async fn record_agent_reply_with_attachments(
            &self,
            _session_id: &str,
            _sender_actor_id: &str,
            _content: &str,
            _external_message_id: Option<&str>,
            attachments: Vec<AttachmentRecord>,
        ) -> Result<String, StoreError> {
            self.replies.lock().unwrap().extend(attachments);
            Ok("reply".into())
        }

        async fn upload_attachment(
            &self,
            bucket_path: &str,
            _bytes: Vec<u8>,
            _mime: &str,
        ) -> Result<String, StoreError> {
            Ok(bucket_path.to_string())
        }

        async fn add_participant(
            &self,
            _session_id: &str,
            _actor_id: &str,
        ) -> Result<(), StoreError> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_channel_reply_records_the_attachment_byte_length() {
        let bytes = b"poem body".to_vec();
        let store = Arc::new(CapturingStore {
            replies: std::sync::Mutex::new(Vec::new()),
        });
        let writer = StoreWriter {
            store: store.clone(),
            agent_actor_id: "agent".into(),
            team_id: "team".into(),
        };
        let uploaded = writer
            .upload(
                "sess",
                &PendingUpload {
                    filename: "poem.md".into(),
                    mime: "text/markdown".into(),
                    bytes: bytes.clone(),
                    local_path: None,
                },
            )
            .await
            .unwrap();
        writer
            .write_reply("sess", "here", vec![uploaded])
            .await
            .unwrap();
        let saved = store.replies.lock().unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].size, bytes.len());
        assert_eq!(saved[0].filename, "poem.md");
    }
}
