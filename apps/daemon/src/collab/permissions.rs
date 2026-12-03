use crate::proto::amux;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// How long a tool approval may wait before the session is told about it.
/// The live `permission_request` reaches only clients that had the session
/// open; after this the daemon writes a system message every client sees.
pub const PERMISSION_NOTICE_AFTER: Duration = Duration::from_secs(60);
/// How long a tool approval may wait before the daemon denies it, so a turn
/// nobody is watching does not hang forever.
pub const PERMISSION_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// How long a question (the agent's `question` tool) may wait before the
/// daemon dismisses it. While one is pending the idle sweep leaves the
/// attachment alone — detaching would destroy the dialog the person is about
/// to answer — so this is what bounds how long such an attachment lives.
/// Longer than [`PERMISSION_TIMEOUT`]: a question asks for a decision, not a
/// yes to a command, and is often left for a while on purpose.
pub const QUESTION_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);

/// A question nobody answered within [`QUESTION_TIMEOUT`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DueQuestion {
    pub request_id: String,
    pub agent_id: String,
    pub session_id: String,
}

/// A tool approval the agent is waiting on, as a client needs it to show the
/// approval again and the sweep needs it to tell the session or time it out.
#[derive(Debug, Clone)]
pub struct PendingRequest {
    pub agent_id: String,
    pub session_id: String,
    pub request: amux::AcpPermissionRequest,
    pub registered_at: Instant,
    pub noticed: bool,
}

pub struct PermissionManager {
    pending: HashSet<String>,
    resolved: HashSet<String>,
    pending_by_session: HashMap<String, HashSet<String>>,
    /// Details of the pending tool approvals, by request id. Only requests
    /// registered through [`Self::register_pending_request`] have one.
    details: HashMap<String, PendingRequest>,
    /// Questions (the agent's `question` tool) waiting on a person, by request
    /// id. Same gap as the approvals: the live `question_asked` reaches only
    /// the clients that had the session open, so the retained snapshot
    /// (`LiveSession.pending_questions`) carries them to the rest.
    questions: HashMap<String, PendingQuestionEntry>,
    /// Set whenever the set of pending approvals or questions changes, so the
    /// retained actor snapshot is republished.
    dirty: bool,
}

/// A question an agent asked and nobody has answered yet.
#[derive(Debug, Clone)]
struct PendingQuestionEntry {
    agent_id: String,
    session_id: String,
    question: amux::PendingQuestion,
    registered_at: Instant,
}

impl PermissionManager {
    pub fn new() -> Self {
        Self {
            pending: HashSet::new(),
            resolved: HashSet::new(),
            pending_by_session: HashMap::new(),
            details: HashMap::new(),
            questions: HashMap::new(),
            dirty: false,
        }
    }

    /// Whether [`Self::check_command_permission`] looks at the caller's role
    /// for this command. The role costs a Cloud API round trip to resolve, so
    /// callers ask this first and skip the lookup when the answer cannot
    /// change the outcome.
    pub fn command_is_role_gated(command: &amux::acp_command::Command) -> bool {
        matches!(
            command,
            amux::acp_command::Command::StartAgent(_) | amux::acp_command::Command::StopAgent(_)
        )
    }

    pub fn check_command_permission(
        &self,
        role: amux::MemberRole,
        command: &amux::acp_command::Command,
    ) -> Result<(), String> {
        if Self::command_is_role_gated(command) && role != amux::MemberRole::Owner {
            return Err("permission denied: owner only".into());
        }
        Ok(())
    }

    pub fn check_agent_busy(&self, status: amux::AgentStatus) -> Result<(), String> {
        if status == amux::AgentStatus::Active {
            return Err("agent is busy".into());
        }
        Ok(())
    }

    pub fn register_pending(&mut self, request_id: &str, session_id: &str) {
        let request_id = request_id.trim();
        let session_id = session_id.trim();
        if request_id.is_empty() || session_id.is_empty() {
            return;
        }
        self.pending.insert(request_id.to_string());
        self.pending_by_session
            .entry(session_id.to_string())
            .or_default()
            .insert(request_id.to_string());
    }

    /// [`Self::register_pending`] plus what a late client and the sweep need:
    /// the request itself, which runtime and session it belongs to, and when.
    pub fn register_pending_request(
        &mut self,
        request: &amux::AcpPermissionRequest,
        agent_id: &str,
        session_id: &str,
        now: Instant,
    ) {
        let request_id = request.request_id.trim();
        let session_id = session_id.trim();
        if request_id.is_empty() || session_id.is_empty() {
            return;
        }
        self.register_pending(request_id, session_id);
        self.details.insert(
            request_id.to_string(),
            PendingRequest {
                agent_id: agent_id.to_string(),
                session_id: session_id.to_string(),
                request: request.clone(),
                registered_at: now,
                noticed: false,
            },
        );
        self.dirty = true;
    }

    /// The approvals a session's agent is waiting on, oldest first.
    pub fn pending_requests_for_session(
        &self,
        session_id: &str,
    ) -> Vec<amux::AcpPermissionRequest> {
        let mut rows: Vec<&PendingRequest> = self
            .details
            .values()
            .filter(|d| d.session_id == session_id && self.pending.contains(&d.request.request_id))
            .collect();
        rows.sort_by_key(|d| d.registered_at);
        rows.into_iter().map(|d| d.request.clone()).collect()
    }

    /// Whether the pending set changed since the last call.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// Approvals that have waited `after` and have not been announced yet.
    /// Each is returned once: it is marked as announced here.
    pub fn take_due_notices(&mut self, now: Instant, after: Duration) -> Vec<PendingRequest> {
        let mut out = Vec::new();
        for d in self.details.values_mut() {
            if !d.noticed
                && self.pending.contains(&d.request.request_id)
                && now.saturating_duration_since(d.registered_at) >= after
            {
                d.noticed = true;
                out.push(d.clone());
            }
        }
        out.sort_by_key(|d| d.registered_at);
        out
    }

    /// Approvals that have waited `after`. The caller denies them through the
    /// same first-come gate a person would, so they are not removed here.
    pub fn due_timeouts(&self, now: Instant, after: Duration) -> Vec<PendingRequest> {
        let mut out: Vec<PendingRequest> = self
            .details
            .values()
            .filter(|d| {
                self.pending.contains(&d.request.request_id)
                    && now.saturating_duration_since(d.registered_at) >= after
            })
            .cloned()
            .collect();
        out.sort_by_key(|d| d.registered_at);
        out
    }

    pub fn try_resolve_permission(&mut self, request_id: &str) -> bool {
        let request_id = request_id.trim();
        if request_id.is_empty() {
            return false;
        }
        if self.details.remove(request_id).is_some() {
            self.dirty = true;
        }
        self.pending.remove(request_id);
        for ids in self.pending_by_session.values_mut() {
            ids.remove(request_id);
        }
        self.pending_by_session.retain(|_, ids| !ids.is_empty());
        self.resolved.insert(request_id.to_string())
    }

    /// Give the first-come gate back. A runtime call that failed after
    /// [`Self::try_resolve_permission`] took it must not keep a later answer
    /// out, and must not leave the timeout sweep thinking the question was
    /// already settled.
    pub fn release_resolved(&mut self, request_id: &str) -> bool {
        self.resolved.remove(request_id.trim())
    }

    pub fn session_has_pending(&self, session_id: &str) -> bool {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return false;
        }
        self.pending_by_session
            .get(session_id)
            .is_some_and(|ids| !ids.is_empty())
    }

    /// Record a question the agent asked. `payload` is the body of the live
    /// `question_asked` event; its `id` is the request id an answer names.
    pub fn register_question(
        &mut self,
        agent_id: &str,
        session_id: &str,
        payload: &[u8],
        now: Instant,
    ) {
        let session_id = session_id.trim();
        let request_id = serde_json::from_slice::<serde_json::Value>(payload)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_str()).map(str::to_string))
            .unwrap_or_default();
        if request_id.is_empty() || session_id.is_empty() {
            return;
        }
        self.questions.insert(
            request_id.clone(),
            PendingQuestionEntry {
                agent_id: agent_id.to_string(),
                session_id: session_id.to_string(),
                question: amux::PendingQuestion {
                    request_id,
                    payload_json: String::from_utf8_lossy(payload).into_owned(),
                },
                registered_at: now,
            },
        );
        self.dirty = true;
    }

    /// A question was answered or dismissed (`question_replied` /
    /// `question_rejected`, whose body carries the request id as `id`).
    pub fn settle_question(&mut self, payload: &[u8]) {
        let request_id = serde_json::from_slice::<serde_json::Value>(payload)
            .ok()
            .and_then(|v| {
                v.get("id")
                    .or_else(|| v.get("requestID"))
                    .and_then(|id| id.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default();
        if self.questions.remove(request_id.trim()).is_some() {
            self.dirty = true;
        }
    }

    /// The agent's turn ended (or its runtime stopped): whatever it asked is
    /// no longer waited on — pi cancels the dialog with the turn and sends no
    /// settlement of its own.
    pub fn drop_questions_for_agent(&mut self, agent_id: &str) {
        let before = self.questions.len();
        self.questions.retain(|_, q| q.agent_id != agent_id);
        if self.questions.len() != before {
            self.dirty = true;
        }
    }

    /// Whether an agent in this session is waiting on a person's answer.
    pub fn session_has_pending_question(&self, session_id: &str) -> bool {
        let session_id = session_id.trim();
        !session_id.is_empty() && self.questions.values().any(|q| q.session_id == session_id)
    }

    /// Questions that have waited `after`, oldest first. Like
    /// [`Self::due_timeouts`], the caller dismisses them through the
    /// first-come gate, so they are not removed here.
    pub fn due_question_timeouts(&self, now: Instant, after: Duration) -> Vec<DueQuestion> {
        let mut rows: Vec<&PendingQuestionEntry> = self
            .questions
            .values()
            .filter(|q| now.saturating_duration_since(q.registered_at) >= after)
            .collect();
        rows.sort_by_key(|q| q.registered_at);
        rows.into_iter()
            .map(|q| DueQuestion {
                request_id: q.question.request_id.clone(),
                agent_id: q.agent_id.clone(),
                session_id: q.session_id.clone(),
            })
            .collect()
    }

    /// Forget one question without waiting for its settlement event.
    pub fn remove_question(&mut self, request_id: &str) {
        if self.questions.remove(request_id.trim()).is_some() {
            self.dirty = true;
        }
    }

    /// How many questions are waiting, to tell whether an event changed them.
    pub fn question_count(&self) -> usize {
        self.questions.len()
    }

    /// The questions a session's agents are waiting on, oldest first.
    pub fn pending_questions_for_session(&self, session_id: &str) -> Vec<amux::PendingQuestion> {
        let mut rows: Vec<&PendingQuestionEntry> = self
            .questions
            .values()
            .filter(|q| q.session_id == session_id)
            .collect();
        rows.sort_by_key(|q| q.registered_at);
        rows.into_iter().map(|q| q.question.clone()).collect()
    }

    /// Pending permission ids for a session when its attachment is torn down.
    pub fn take_pending_for_session(&mut self, session_id: &str) -> Vec<String> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return Vec::new();
        }
        let before = self.questions.len();
        self.questions.retain(|_, q| q.session_id != session_id);
        if self.questions.len() != before {
            self.dirty = true;
        }
        let Some(ids) = self.pending_by_session.remove(session_id) else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if self.details.remove(&id).is_some() {
                self.dirty = true;
            }
            if self.pending.remove(&id) {
                out.push(id);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::amux;

    fn start_agent_cmd() -> amux::acp_command::Command {
        amux::acp_command::Command::StartAgent(amux::AcpStartAgent {
            workspace_id: "ws".into(),
            ..Default::default()
        })
    }

    fn stop_agent_cmd() -> amux::acp_command::Command {
        amux::acp_command::Command::StopAgent(amux::AcpStopAgent {})
    }

    fn send_prompt_cmd() -> amux::acp_command::Command {
        amux::acp_command::Command::SendPrompt(amux::AcpSendPrompt {
            text: "hi".into(),
            ..Default::default()
        })
    }

    #[test]
    fn owner_can_start_agent() {
        let pm = PermissionManager::new();
        assert!(pm
            .check_command_permission(amux::MemberRole::Owner, &start_agent_cmd())
            .is_ok());
    }

    #[test]
    fn member_cannot_start_agent() {
        let pm = PermissionManager::new();
        assert!(pm
            .check_command_permission(amux::MemberRole::Member, &start_agent_cmd())
            .is_err());
    }

    #[test]
    fn member_cannot_stop_agent() {
        let pm = PermissionManager::new();
        assert!(pm
            .check_command_permission(amux::MemberRole::Member, &stop_agent_cmd())
            .is_err());
    }

    #[test]
    fn member_can_send_prompt() {
        let pm = PermissionManager::new();
        assert!(pm
            .check_command_permission(amux::MemberRole::Member, &send_prompt_cmd())
            .is_ok());
    }

    /// The gate and the "is it gated" question must agree, or a caller that
    /// skips the role lookup would let a gated command through as a Member.
    #[test]
    fn only_start_and_stop_are_role_gated() {
        let pm = PermissionManager::new();
        for cmd in [start_agent_cmd(), stop_agent_cmd(), send_prompt_cmd()] {
            let gated = PermissionManager::command_is_role_gated(&cmd);
            let member_refused = pm
                .check_command_permission(amux::MemberRole::Member, &cmd)
                .is_err();
            assert_eq!(gated, member_refused);
        }
        assert!(PermissionManager::command_is_role_gated(&start_agent_cmd()));
        assert!(!PermissionManager::command_is_role_gated(&send_prompt_cmd()));
    }

    #[test]
    fn active_agent_is_busy() {
        let pm = PermissionManager::new();
        assert!(pm.check_agent_busy(amux::AgentStatus::Active).is_err());
    }

    #[test]
    fn idle_agent_not_busy() {
        let pm = PermissionManager::new();
        assert!(pm.check_agent_busy(amux::AgentStatus::Idle).is_ok());
    }

    #[test]
    fn pending_and_resolve_flow() {
        let mut pm = PermissionManager::new();
        pm.register_pending("req-1", "sess-1");
        assert!(pm.try_resolve_permission("req-1"));
        assert!(!pm.try_resolve_permission("req-1"));
        assert!(pm.release_resolved("req-1"));
        assert!(pm.try_resolve_permission("req-1"));
    }

    #[test]
    fn take_pending_for_session_drains_only_that_session() {
        let mut pm = PermissionManager::new();
        pm.register_pending("req-1", "sess-1");
        pm.register_pending("req-2", "sess-2");
        let drained = pm.take_pending_for_session("sess-1");
        assert_eq!(drained, vec!["req-1".to_string()]);
        assert_eq!(pm.take_pending_for_session("sess-1"), Vec::<String>::new());
        assert_eq!(
            pm.take_pending_for_session("sess-2"),
            vec!["req-2".to_string()]
        );
    }

    fn request(id: &str) -> amux::AcpPermissionRequest {
        amux::AcpPermissionRequest {
            request_id: id.into(),
            tool_name: "bash".into(),
            description: "git push".into(),
            ..Default::default()
        }
    }

    #[test]
    fn a_pending_request_is_listed_until_it_is_settled() {
        let mut pm = PermissionManager::new();
        let t0 = Instant::now();
        pm.register_pending_request(&request("r1"), "agent-1", "s1", t0);
        pm.register_pending_request(&request("r2"), "agent-1", "s1", t0 + Duration::from_secs(1));
        pm.register_pending_request(&request("r3"), "agent-2", "s2", t0);
        assert!(pm.take_dirty());
        assert!(!pm.take_dirty(), "dirty is taken once");
        let ids: Vec<_> = pm
            .pending_requests_for_session("s1")
            .into_iter()
            .map(|r| r.request_id)
            .collect();
        assert_eq!(ids, ["r1", "r2"], "oldest first, this session only");

        assert!(pm.try_resolve_permission("r1"));
        assert!(pm.take_dirty(), "settling one changes the snapshot");
        assert_eq!(pm.pending_requests_for_session("s1").len(), 1);

        assert_eq!(pm.take_pending_for_session("s2"), vec!["r3".to_string()]);
        assert!(pm.take_dirty());
        assert!(pm.pending_requests_for_session("s2").is_empty());
    }

    #[test]
    fn a_request_is_announced_once_after_the_notice_delay() {
        let mut pm = PermissionManager::new();
        let t0 = Instant::now();
        pm.register_pending_request(&request("r1"), "agent-1", "s1", t0);
        assert!(pm
            .take_due_notices(t0 + Duration::from_secs(59), PERMISSION_NOTICE_AFTER)
            .is_empty());
        let due = pm.take_due_notices(t0 + Duration::from_secs(60), PERMISSION_NOTICE_AFTER);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].agent_id, "agent-1");
        assert!(pm
            .take_due_notices(t0 + Duration::from_secs(120), PERMISSION_NOTICE_AFTER)
            .is_empty());
    }

    #[test]
    fn only_requests_still_pending_time_out() {
        let mut pm = PermissionManager::new();
        let t0 = Instant::now();
        pm.register_pending_request(&request("r1"), "agent-1", "s1", t0);
        pm.register_pending_request(&request("r2"), "agent-1", "s1", t0);
        pm.try_resolve_permission("r2");
        let late = t0 + PERMISSION_TIMEOUT;
        let due: Vec<_> = pm
            .due_timeouts(late, PERMISSION_TIMEOUT)
            .into_iter()
            .map(|d| d.request.request_id)
            .collect();
        assert_eq!(due, ["r1"]);
        assert!(pm
            .due_timeouts(late - Duration::from_secs(1), PERMISSION_TIMEOUT)
            .is_empty());
    }

    #[test]
    fn resolve_unknown_id_returns_true_first_time() {
        let mut pm = PermissionManager::new();
        assert!(pm.try_resolve_permission("unknown"));
    }

    fn asked(id: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "id": id,
            "questions": [{"question": "Which one?", "options": [{"label": "a"}]}],
            "tool": {"callID": "call-1"},
        }))
        .unwrap()
    }

    /// A phone that opens the session after `question_asked` went by gets the
    /// question from the snapshot, with the same body the live event carried.
    #[test]
    fn a_pending_question_is_carried_for_its_session() {
        let mut pm = PermissionManager::new();
        let t0 = Instant::now();
        pm.register_question("agent-1", "s1", &asked("ui_1"), t0);
        pm.register_question("agent-1", "s1", &asked("ui_2"), t0 + Duration::from_secs(1));
        pm.register_question("agent-2", "s2", &asked("ui_3"), t0);
        let ids: Vec<_> = pm
            .pending_questions_for_session("s1")
            .into_iter()
            .map(|q| q.request_id)
            .collect();
        assert_eq!(ids, ["ui_1", "ui_2"]);
        let q = &pm.pending_questions_for_session("s2")[0];
        let body: serde_json::Value = serde_json::from_str(&q.payload_json).unwrap();
        assert_eq!(body["questions"][0]["question"], "Which one?");
        assert!(pm.take_dirty());
    }

    #[test]
    fn an_answer_or_a_dismissal_clears_the_question() {
        let mut pm = PermissionManager::new();
        pm.register_question("agent-1", "s1", &asked("ui_1"), Instant::now());
        pm.register_question("agent-1", "s1", &asked("ui_2"), Instant::now());
        pm.take_dirty();
        pm.settle_question(br#"{"id":"ui_1","requestID":"ui_1","answers":[]}"#);
        pm.settle_question(br#"{"requestID":"ui_2","rejected":true}"#);
        assert!(pm.pending_questions_for_session("s1").is_empty());
        assert!(pm.take_dirty());
    }

    /// pi cancels the dialog with the turn and sends nothing, so the turn's
    /// end is what clears it — only for the agent whose turn ended.
    #[test]
    fn the_end_of_the_turn_drops_that_agents_questions() {
        let mut pm = PermissionManager::new();
        pm.register_question("agent-1", "s1", &asked("ui_1"), Instant::now());
        pm.register_question("agent-2", "s1", &asked("ui_2"), Instant::now());
        pm.drop_questions_for_agent("agent-1");
        let ids: Vec<_> = pm
            .pending_questions_for_session("s1")
            .into_iter()
            .map(|q| q.request_id)
            .collect();
        assert_eq!(ids, ["ui_2"]);
    }

    #[test]
    fn tearing_down_the_session_drops_its_questions() {
        let mut pm = PermissionManager::new();
        pm.register_question("agent-1", "s1", &asked("ui_1"), Instant::now());
        pm.take_pending_for_session("s1");
        assert!(pm.pending_questions_for_session("s1").is_empty());
    }

    #[test]
    fn a_question_without_an_id_or_session_is_ignored() {
        let mut pm = PermissionManager::new();
        pm.register_question("agent-1", "s1", br#"{"questions":[]}"#, Instant::now());
        pm.register_question("agent-1", "", &asked("ui_1"), Instant::now());
        assert_eq!(pm.question_count(), 0);
    }

    #[test]
    fn a_pending_question_is_visible_per_session_until_removed() {
        let mut pm = PermissionManager::new();
        pm.register_question("agent-1", "s1", &asked("ui_1"), Instant::now());
        assert!(pm.session_has_pending_question("s1"));
        assert!(!pm.session_has_pending_question("s2"));
        assert!(!pm.session_has_pending("s1"), "questions are not approvals");
        pm.take_dirty();
        pm.remove_question("ui_1");
        assert!(!pm.session_has_pending_question("s1"));
        assert!(pm.take_dirty());
    }

    #[test]
    fn question_timeouts_are_due_only_after_the_deadline() {
        let mut pm = PermissionManager::new();
        let t0 = Instant::now();
        pm.register_question("agent-1", "s1", &asked("ui_old"), t0);
        pm.register_question(
            "agent-1",
            "s1",
            &asked("ui_new"),
            t0 + Duration::from_secs(60),
        );
        let late = t0 + QUESTION_TIMEOUT;
        assert_eq!(
            pm.due_question_timeouts(late, QUESTION_TIMEOUT),
            [DueQuestion {
                request_id: "ui_old".into(),
                agent_id: "agent-1".into(),
                session_id: "s1".into(),
            }]
        );
        assert!(pm
            .due_question_timeouts(late - Duration::from_secs(1), QUESTION_TIMEOUT)
            .is_empty());
        assert_eq!(pm.question_count(), 2, "listing does not remove");
    }
}
