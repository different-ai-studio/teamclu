//! End iOS Live Activities for agent turns that finished without a cloud
//! `agent_reply`.
//!
//! FC ends a session's agent-turn Live Activities when the turn's
//! `agent_reply` row lands (`endLiveActivities` in `push-dispatch.ts`). A turn
//! that ends with no such row — the runtime stopped mid-turn, or the reply
//! insert failed — never triggers that, so the activity sat at "running" on
//! the lock screen forever. For those turns the daemon asks FC directly via
//! `POST /v1/sessions/{id}/live-activity/end`.
//!
//! Best-effort cleanup: spawned, bounded by a timeout, logged on failure, and
//! never allowed to block or fail the turn.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use crate::backend::{Backend, BackendError};
use crate::proto::amux;

/// Upper bound on one end call. Cleanup, not a correctness path.
const END_TIMEOUT: Duration = Duration::from_secs(10);

/// True when this ACP event closes a turn: a top-level `Active → Idle` or
/// `Active → Stopped`. A `Stopped` from `Idle` closes nothing.
pub fn is_turn_end(event: &amux::AcpEvent, is_child_event: bool) -> bool {
    if is_child_event {
        return false;
    }
    matches!(
        event.event.as_ref(),
        Some(amux::acp_event::Event::StatusChange(sc))
            if sc.old_status == amux::AgentStatus::Active as i32
                && (sc.new_status == amux::AgentStatus::Idle as i32
                    || sc.new_status == amux::AgentStatus::Stopped as i32)
    )
}

/// The sessions whose Live Activities the daemon must end itself: every
/// session the turn ran in that did not get a cloud `agent_reply` row
/// (FC already ends those on insert, so they are not called twice).
pub fn sessions_needing_end(
    turn_ended: bool,
    sessions: &[String],
    replied: &HashSet<String>,
) -> Vec<String> {
    if !turn_ended {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    sessions
        .iter()
        .filter(|sid| !sid.is_empty() && !replied.contains(*sid) && seen.insert(sid.as_str()))
        .cloned()
        .collect()
}

/// Fire-and-forget one end call per session.
pub fn spawn_end_live_activities(
    backend: Arc<dyn Backend>,
    sessions: Vec<String>,
    agent_actor_id: String,
) -> Option<tokio::task::JoinHandle<()>> {
    if sessions.is_empty() || agent_actor_id.is_empty() {
        return None;
    }
    Some(tokio::spawn(async move {
        for session_id in sessions {
            end_one(backend.as_ref(), &session_id, &agent_actor_id).await;
        }
    }))
}

async fn end_one(backend: &dyn Backend, session_id: &str, agent_actor_id: &str) {
    match tokio::time::timeout(
        END_TIMEOUT,
        backend.end_live_activities(session_id, agent_actor_id),
    )
    .await
    {
        Ok(Ok(())) => {
            tracing::debug!(session_id, "ended live activities for reply-less turn");
        }
        // An FC that predates the endpoint answers 404; nothing to do there.
        Ok(Err(BackendError::NotFound(e))) => {
            tracing::debug!(session_id, error = %e, "live-activity end not available");
        }
        Ok(Err(e)) => {
            tracing::warn!(session_id, error = %e, "live-activity end failed");
        }
        Err(_) => {
            tracing::warn!(session_id, "live-activity end timed out");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::mock::MockBackend;

    fn status(old: amux::AgentStatus, new: amux::AgentStatus) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::StatusChange(
                amux::AcpStatusChange {
                    old_status: old as i32,
                    new_status: new as i32,
                },
            )),
            model: String::new(),
        }
    }

    #[test]
    fn turn_end_is_active_to_idle_or_stopped_on_the_top_level_session() {
        use amux::AgentStatus::*;
        assert!(is_turn_end(&status(Active, Idle), false));
        assert!(is_turn_end(&status(Active, Stopped), false));
        assert!(!is_turn_end(&status(Idle, Stopped), false));
        assert!(!is_turn_end(&status(Idle, Active), false));
        assert!(!is_turn_end(&status(Active, Idle), true));
    }

    #[test]
    fn only_sessions_without_a_cloud_reply_need_an_end() {
        let sessions = vec!["s1".to_string(), "s2".to_string(), "s1".to_string()];
        let replied: HashSet<String> = ["s2".to_string()].into();
        assert_eq!(sessions_needing_end(true, &sessions, &replied), vec!["s1"]);
        assert!(sessions_needing_end(false, &sessions, &HashSet::new()).is_empty());
        let all: HashSet<String> = ["s1".to_string(), "s2".to_string()].into();
        assert!(sessions_needing_end(true, &sessions, &all).is_empty());
    }

    /// Drives the real aggregator through a turn and applies the same rule the
    /// event loop does: a reply that is persisted suppresses the end call; a
    /// turn that ends with nothing persisted makes exactly one.
    async fn run_turn(events: &[amux::AcpEvent], insert_succeeds: bool) -> Vec<(String, String)> {
        use crate::runtime::turn_aggregator::TurnAggregator;
        let mock = Arc::new(MockBackend::default());
        let backend: Arc<dyn Backend> = mock.clone();
        let sessions = vec!["sess-1".to_string()];
        let mut agg = TurnAggregator::new();
        let mut handle = None;
        for ev in events {
            let mut replied = HashSet::new();
            for msg in agg.ingest(ev) {
                if TurnAggregator::cloud_persistent(&msg) && insert_succeeds {
                    replied.insert("sess-1".to_string());
                }
            }
            let need = sessions_needing_end(is_turn_end(ev, false), &sessions, &replied);
            if let Some(h) = spawn_end_live_activities(backend.clone(), need, "agent-1".into()) {
                handle = Some(h);
            }
        }
        if let Some(h) = handle {
            h.await.unwrap();
        }
        let ends = mock.state.lock().unwrap().live_activity_ends.clone();
        ends
    }

    fn output(text: &str) -> amux::AcpEvent {
        amux::AcpEvent {
            event: Some(amux::acp_event::Event::Output(amux::AcpOutput {
                text: text.into(),
                is_complete: false,
            })),
            model: String::new(),
        }
    }

    #[tokio::test]
    async fn text_finish_makes_no_end_call() {
        use amux::AgentStatus::*;
        let ends = run_turn(
            &[status(Idle, Active), output("done"), status(Active, Idle)],
            true,
        )
        .await;
        assert!(ends.is_empty(), "got {ends:?}");
    }

    #[tokio::test]
    async fn turn_stopped_without_reply_makes_exactly_one_end_call() {
        use amux::AgentStatus::*;
        let ends = run_turn(&[status(Idle, Active), status(Active, Stopped)], true).await;
        assert_eq!(ends, vec![("sess-1".to_string(), "agent-1".to_string())]);
    }

    #[tokio::test]
    async fn textless_finish_whose_reply_insert_failed_makes_exactly_one_end_call() {
        use amux::AgentStatus::*;
        let ends = run_turn(&[status(Idle, Active), status(Active, Idle)], false).await;
        assert_eq!(ends, vec![("sess-1".to_string(), "agent-1".to_string())]);
    }

    #[tokio::test]
    async fn not_found_from_an_older_fc_is_swallowed() {
        let mock = Arc::new(MockBackend::default());
        mock.state.lock().unwrap().live_activity_end_not_found = true;
        let backend: Arc<dyn Backend> = mock.clone();
        spawn_end_live_activities(backend, vec!["s".into()], "a".into())
            .unwrap()
            .await
            .unwrap();
        assert_eq!(mock.state.lock().unwrap().live_activity_ends.len(), 1);
    }
}
