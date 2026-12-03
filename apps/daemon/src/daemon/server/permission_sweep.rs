//! Tool approvals nobody answers.
//!
//! A `permission_request` reaches clients as a live event on the session's
//! topic, so only the clients that had the session open when it fired can
//! show it. A turn started by a mention from a phone that has since closed,
//! or cold-started in a session nobody is looking at, would wait forever with
//! nothing in the session to say so (found in the 2026-11-29 self-host E2E).
//!
//! Three things close that gap:
//!
//! * the retained actor snapshot carries each session's pending approvals
//!   (`LiveSession.pending_permissions`), so a client that opens the session
//!   later shows the approval again;
//! * after [`PERMISSION_NOTICE_AFTER`] the daemon writes a system message in
//!   the session, which every client and every later reader sees;
//! * after [`PERMISSION_TIMEOUT`] the daemon denies the request through the
//!   same first-come gate a person's answer goes through, says so in the
//!   session, and the turn moves on.

use tracing::{info, warn};

use super::DaemonServer;
use crate::collab::{
    DueQuestion, PendingRequest, PERMISSION_NOTICE_AFTER, PERMISSION_TIMEOUT, QUESTION_TIMEOUT,
};
use crate::proto::amux;

/// The peer id a timeout resolves as, so clients can tell it from a person.
pub(crate) const TIMEOUT_PEER_ID: &str = "amuxd:timeout";

fn what(request: &amux::AcpPermissionRequest) -> String {
    let tool = request.tool_name.trim();
    let detail: String = request.description.trim().chars().take(160).collect();
    match (tool.is_empty(), detail.is_empty()) {
        (false, false) => format!("{tool}（{detail}）"),
        (false, true) => tool.to_string(),
        (true, false) => detail,
        (true, true) => "一个工具调用".to_string(),
    }
}

pub(crate) fn waiting_notice(request: &amux::AcpPermissionRequest) -> String {
    format!(
        "agent 在等你批准：{}。打开这个会话批准或拒绝，也可以把会话切到完全访问。{} 分钟内没人处理会自动拒绝。",
        what(request),
        PERMISSION_TIMEOUT.as_secs() / 60
    )
}

pub(crate) fn timeout_notice(request: &amux::AcpPermissionRequest) -> String {
    format!(
        "等了 {} 分钟没人处理，已自动拒绝：{}。需要的话重新发一次指令。",
        PERMISSION_TIMEOUT.as_secs() / 60,
        what(request)
    )
}

pub(crate) fn question_timeout_notice() -> String {
    format!(
        "agent 的提问等了 {} 小时没人回答，已自动跳过。需要的话直接在会话里回复。",
        QUESTION_TIMEOUT.as_secs() / 3600
    )
}

impl DaemonServer {
    /// Called from the housekeeping tick (throttled by the caller).
    pub(crate) async fn sweep_pending_permissions(&mut self) {
        let now = std::time::Instant::now();
        for due in self
            .permissions
            .take_due_notices(now, PERMISSION_NOTICE_AFTER)
        {
            self.post_permission_notice(&due, "waiting", &waiting_notice(&due.request))
                .await;
        }
        for due in self.permissions.due_timeouts(now, PERMISSION_TIMEOUT) {
            self.time_out_permission(&due).await;
        }
        for due in self
            .permissions
            .due_question_timeouts(now, QUESTION_TIMEOUT)
        {
            self.time_out_question(&due).await;
        }
        if self.permissions.take_dirty() {
            let _ = self.publish_actor_state().await;
        }
    }

    /// Deny a request nobody answered. Goes through the same gate as a
    /// person's deny, so an answer that lands at the same moment wins or
    /// loses cleanly and is never applied twice.
    async fn time_out_permission(&mut self, due: &PendingRequest) {
        let request_id = due.request.request_id.clone();
        if !self.permissions.try_resolve_permission(&request_id) {
            return;
        }
        let resolved = self
            .agents
            .lock()
            .await
            .resolve_permission_for_topic(&due.agent_id, &request_id, false, None)
            .await
            .inspect_err(|e| {
                warn!(
                    request_id,
                    agent_id = %due.agent_id,
                    error = %e,
                    "permission timeout could not reach the runtime"
                );
            })
            .is_ok();
        info!(
            request_id,
            agent_id = %due.agent_id,
            session_id = %due.session_id,
            resolved,
            "permission timed out; denied"
        );
        self.publish_session_event(
            &due.agent_id,
            amux::SessionEvent {
                event: Some(amux::session_event::Event::PermissionResolved(
                    amux::PermissionResolved {
                        request_id,
                        resolved_by_peer_id: TIMEOUT_PEER_ID.to_string(),
                        granted: false,
                    },
                )),
            },
        )
        .await;
        self.post_permission_notice(due, "timed_out", &timeout_notice(&due.request))
            .await;
    }

    /// Dismiss a question nobody answered, as a person's skip would, so the
    /// turn moves on and the idle sweep may detach the attachment again.
    async fn time_out_question(&mut self, due: &DueQuestion) {
        let request_id = due.request_id.clone();
        if !self.permissions.try_resolve_permission(&request_id) {
            // The gate is already taken. A settlement drops the row; a runtime
            // call that failed after taking the gate does not, and that row
            // would keep the idle sweep off this attachment.
            self.permissions.remove_question(&request_id);
            return;
        }
        let dismissed = self
            .agents
            .lock()
            .await
            .answer_question_for_topic(&due.agent_id, &request_id, "[]", true, "")
            .await
            .inspect_err(|e| {
                warn!(
                    request_id,
                    agent_id = %due.agent_id,
                    error = %e,
                    "question timeout could not reach the runtime"
                );
            })
            .is_ok();
        // Not left for the `question_rejected` settlement: if that never
        // comes, the entry would keep the idle sweep off this attachment.
        self.permissions.remove_question(&request_id);
        if !dismissed {
            // The dialog was not reached, so the session must not be told it
            // was skipped. The gate goes back in case the dialog is still
            // open for a later answer; the row is already gone.
            self.permissions.release_resolved(&request_id);
            return;
        }
        info!(
            request_id,
            agent_id = %due.agent_id,
            session_id = %due.session_id,
            "question timed out; dismissed"
        );
        let metadata = serde_json::json!({
            "source": "daemon",
            "question": { "requestId": request_id, "state": "timed_out" },
        });
        self.post_system_notice(&due.session_id, &question_timeout_notice(), &metadata, "")
            .await;
    }

    async fn post_permission_notice(&self, due: &PendingRequest, state: &str, content: &str) {
        let metadata = serde_json::json!({
            "source": "daemon",
            "permission": {
                "requestId": due.request.request_id,
                "toolName": due.request.tool_name,
                "state": state,
            },
        });
        self.post_system_notice(&due.session_id, content, &metadata, "")
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(tool: &str, description: &str) -> amux::AcpPermissionRequest {
        amux::AcpPermissionRequest {
            request_id: "r1".into(),
            tool_name: tool.into(),
            description: description.into(),
            ..Default::default()
        }
    }

    #[test]
    fn the_notices_name_the_tool_and_the_deadline() {
        let n = waiting_notice(&req("bash", "git push origin main"));
        assert!(n.contains("bash（git push origin main）"), "{n}");
        assert!(n.contains("30 分钟"), "{n}");
        assert!(timeout_notice(&req("", "")).contains("一个工具调用"));
        let long = "x".repeat(400);
        assert!(waiting_notice(&req("bash", &long)).chars().count() < 260);
    }
}

#[cfg(test)]
mod sweep_tests {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use crate::backend::mock::MockBackend;
    use crate::collab::{PERMISSION_NOTICE_AFTER, PERMISSION_TIMEOUT, QUESTION_TIMEOUT};
    use crate::daemon::server::tests::test_server_with_cloud_api;
    use crate::proto::amux;

    fn request(id: &str) -> amux::AcpPermissionRequest {
        amux::AcpPermissionRequest {
            request_id: id.into(),
            tool_name: "bash".into(),
            description: "git push origin main".into(),
            ..Default::default()
        }
    }

    /// The 2026-11-29 E2E: an approval nobody is there to answer is
    /// announced once in the session, then denied after the timeout, and the
    /// denial is announced too. Only then is it gone from the ledger.
    #[tokio::test]
    async fn an_unanswered_approval_is_announced_then_denied() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let mut fixture = test_server_with_cloud_api(Arc::new(mock.clone()));
        let now = Instant::now();

        fixture.server.permissions.register_pending_request(
            &request("r1"),
            "sess-1",
            "sess-1",
            now - PERMISSION_NOTICE_AFTER - Duration::from_secs(1),
        );
        fixture.server.sweep_pending_permissions().await;
        fixture.server.sweep_pending_permissions().await;
        {
            let st = mock.state();
            assert_eq!(st.messages_inserted.len(), 1, "announced once");
            let m = &st.messages_inserted[0];
            assert_eq!(m.kind, "system");
            assert_eq!(m.sender_actor_id, "agent-actor");
            assert_eq!(m.session_id, "sess-1");
            assert!(
                m.content.contains("bash（git push origin main）"),
                "{}",
                m.content
            );
            let meta: serde_json::Value = serde_json::from_str(&m.metadata_json).unwrap();
            assert_eq!(meta["permission"]["state"], "waiting");
            assert_eq!(meta["permission"]["requestId"], "r1");
        }
        assert_eq!(
            fixture
                .server
                .permissions
                .pending_requests_for_session("sess-1")
                .len(),
            1,
            "still pending after the notice"
        );

        fixture.server.permissions.register_pending_request(
            &request("r2"),
            "sess-1",
            "sess-1",
            now - PERMISSION_TIMEOUT - Duration::from_secs(1),
        );
        fixture.server.sweep_pending_permissions().await;
        let st = mock.state();
        let timed_out: Vec<_> = st
            .messages_inserted
            .iter()
            .filter(|m| m.metadata_json.contains("\"timed_out\""))
            .collect();
        assert_eq!(timed_out.len(), 1);
        assert!(timed_out[0].content.contains("已自动拒绝"));
        drop(st);
        let left: Vec<_> = fixture
            .server
            .permissions
            .pending_requests_for_session("sess-1")
            .into_iter()
            .map(|r| r.request_id)
            .collect();
        assert_eq!(
            left,
            ["r1"],
            "the timed-out one is settled, the other waits"
        );
        // A person answering the timed-out one now finds it already settled.
        assert!(!fixture.server.permissions.try_resolve_permission("r2"));
    }

    fn asked(id: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "id": id,
            "questions": [{"question": "Which one?", "options": [{"label": "a"}]}],
        }))
        .unwrap()
    }

    /// Detaching closes the pi session and its dialog with it, so the idle
    /// sweep keeps an attachment whose agent is waiting on an answer.
    #[tokio::test]
    async fn the_idle_sweep_keeps_an_attachment_with_a_pending_question() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let mut fixture = test_server_with_cloud_api(Arc::new(mock.clone()));
        fixture.server.permissions.register_question(
            "session-1",
            "session-1",
            &asked("ui_1"),
            Instant::now(),
        );

        fixture
            .server
            .graceful_detach_idle_timeout("session-1", false)
            .await;
        assert!(
            fixture
                .server
                .agents
                .lock()
                .await
                .get_handle("session-1")
                .is_some(),
            "kept while the question waits"
        );

        fixture.server.permissions.remove_question("ui_1");
        fixture
            .server
            .graceful_detach_idle_timeout("session-1", false)
            .await;
        assert!(
            fixture
                .server
                .agents
                .lock()
                .await
                .get_handle("session-1")
                .is_none(),
            "detached once nothing waits"
        );
    }

    /// A question left past the timeout is dismissed once, announced once,
    /// and no longer holds the attachment against the idle sweep.
    #[tokio::test]
    async fn an_unanswered_question_is_dismissed_after_the_timeout() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let mut fixture = test_server_with_cloud_api(Arc::new(mock.clone()));
        let now = Instant::now();
        let permissions = &mut fixture.server.permissions;
        // session-1 is the live test runtime, so the dismiss reaches it.
        permissions.register_question(
            "session-1",
            "session-1",
            &asked("ui_old"),
            now - QUESTION_TIMEOUT - Duration::from_secs(1),
        );
        permissions.register_question("session-1", "session-1", &asked("ui_new"), now);

        fixture.server.sweep_pending_permissions().await;
        fixture.server.sweep_pending_permissions().await;

        let pending: Vec<_> = fixture
            .server
            .permissions
            .pending_questions_for_session("session-1")
            .into_iter()
            .map(|q| q.request_id)
            .collect();
        assert_eq!(pending, ["ui_new"], "only the overdue one is dismissed");
        let st = mock.state();
        let notices: Vec<_> = st
            .messages_inserted
            .iter()
            .filter(|m| m.metadata_json.contains("\"question\""))
            .collect();
        assert_eq!(notices.len(), 1, "announced once");
        assert_eq!(notices[0].kind, "system");
        assert!(
            notices[0].content.contains("已自动跳过"),
            "{}",
            notices[0].content
        );
        drop(st);
        // A person answering it now finds it already settled.
        assert!(!fixture.server.permissions.try_resolve_permission("ui_old"));
    }

    /// The dismiss never reached a runtime, so the row goes and the idle
    /// sweep can detach, but the session is not told the question was skipped.
    #[tokio::test]
    async fn a_question_the_runtime_never_got_is_dropped_without_a_notice() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let mut fixture = test_server_with_cloud_api(Arc::new(mock.clone()));
        // Two live runtimes, so a missing id is not retargeted at the only one.
        fixture
            .server
            .agents
            .lock()
            .await
            .add_test_runtime("session-2");
        fixture.server.permissions.register_question(
            "ghost",
            "sess-ghost",
            &asked("ui_gone"),
            Instant::now() - QUESTION_TIMEOUT - Duration::from_secs(1),
        );

        fixture.server.sweep_pending_permissions().await;

        assert!(fixture
            .server
            .permissions
            .pending_questions_for_session("sess-ghost")
            .is_empty());
        assert!(
            fixture.server.permissions.try_resolve_permission("ui_gone"),
            "the gate goes back when the runtime was not reached"
        );
        let st = mock.state();
        assert!(
            st.messages_inserted
                .iter()
                .all(|m| !m.metadata_json.contains("\"question\"")),
            "no skip notice for a dismiss that never landed"
        );
    }

    /// A failed answer takes the gate and leaves the row. The timeout must
    /// drop that row so the next idle pass can detach.
    #[tokio::test]
    async fn a_taken_gate_with_the_row_still_present_is_dropped() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let mut fixture = test_server_with_cloud_api(Arc::new(mock.clone()));
        fixture.server.permissions.register_question(
            "session-1",
            "session-1",
            &asked("ui_stuck"),
            Instant::now() - QUESTION_TIMEOUT - Duration::from_secs(1),
        );
        assert!(fixture
            .server
            .permissions
            .try_resolve_permission("ui_stuck"));

        fixture.server.sweep_pending_permissions().await;

        assert!(fixture
            .server
            .permissions
            .pending_questions_for_session("session-1")
            .is_empty());
        let st = mock.state();
        assert!(st
            .messages_inserted
            .iter()
            .all(|m| !m.content.contains("已自动跳过")));
        drop(st);

        fixture
            .server
            .graceful_detach_idle_timeout("session-1", false)
            .await;
        assert!(fixture
            .server
            .agents
            .lock()
            .await
            .get_handle("session-1")
            .is_none());
    }

    /// The desktop answer path: the runtime call fails, so the gate and the
    /// row must both be released. Otherwise the attachment never detaches.
    #[tokio::test]
    async fn a_failed_answer_releases_the_gate_and_the_question() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let mock = MockBackend::with_identity("team-test", "agent-actor");
        let mut fixture = test_server_with_cloud_api(Arc::new(mock));
        fixture
            .server
            .agents
            .lock()
            .await
            .add_test_runtime("session-2");
        fixture.server.permissions.register_question(
            "ghost",
            "session-1",
            &asked("ui_fail"),
            Instant::now(),
        );

        fixture
            .server
            .handle_agent_command(
                "ghost",
                amux::RuntimeCommandEnvelope {
                    peer_id: "peer".into(),
                    sender_actor_id: "member".into(),
                    acp_command: Some(amux::AcpCommand {
                        command: Some(amux::acp_command::Command::AnswerQuestion(
                            amux::AcpAnswerQuestion {
                                request_id: "ui_fail".into(),
                                answers_json: "[]".into(),
                                reject: true,
                            },
                        )),
                    }),
                    ..Default::default()
                },
            )
            .await;

        assert!(
            !fixture
                .server
                .permissions
                .session_has_pending_question("session-1"),
            "the row is gone, so the idle sweep can detach"
        );
        assert!(
            fixture.server.permissions.try_resolve_permission("ui_fail"),
            "a later answer is not told this one already landed"
        );
    }
}
