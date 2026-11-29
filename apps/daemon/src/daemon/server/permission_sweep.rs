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
use crate::collab::{PendingRequest, PERMISSION_NOTICE_AFTER, PERMISSION_TIMEOUT};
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
    use crate::collab::{PERMISSION_NOTICE_AFTER, PERMISSION_TIMEOUT};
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
}
