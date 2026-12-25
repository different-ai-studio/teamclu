//! The daemon's fallback for team agent use policies
//! (docs/specs/2026-12-18-team-agent-access-by-member-and-role-design.md §5.2).
//!
//! The Cloud API refuses a message that mentions a team agent its sender may
//! not use, so this only matters on paths that bypass that check: an old
//! client publishing straight to the broker, or an outbox replay through an
//! FC that predates the policy. A refused sender's message still reaches the
//! agent as silent context, and nothing is posted to the session.
//!
//! A personal agent is outside that policy. Once the directory says this
//! daemon's agent is `personal`, mentions skip the permission lookup.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use tracing::warn;

use crate::backend::{AgentUse, Backend};

/// How long an answer is reused before the Cloud API is asked again, so a
/// rule change reaches a running daemon within a minute.
pub(crate) const AGENT_USE_TTL: Duration = Duration::from_secs(60);

fn lets_through(answer: AgentUse) -> bool {
    !matches!(answer, AgentUse::Denied)
}

/// Answers keyed on `(agent, sender)`. One daemon serves one agent, so this
/// holds at most one entry per person who has mentioned it.
#[derive(Default)]
pub(crate) struct AgentUseCache {
    entries: HashMap<(String, String), (AgentUse, Instant)>,
    /// Agents whose latest answer, for any sender, was `NotGoverned`: a
    /// personal agent or a Cloud API without use policies. That is a fact
    /// about the agent, so it also covers a sender not asked about yet.
    ungoverned: HashSet<String>,
    /// Latest directory visibility for this daemon's own agent, when known.
    own_visibility: Option<String>,
}

impl AgentUseCache {
    /// Record this daemon agent's directory visibility. `personal` skips the
    /// later permission lookup; any other value, including unknown, keeps it.
    pub(crate) fn observe_own_visibility(&mut self, visibility: Option<&str>) {
        self.own_visibility = visibility
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_ascii_lowercase());
    }

    fn is_personal(&self) -> bool {
        self.own_visibility.as_deref() == Some("personal")
    }

    /// Whether `sender` may start a turn on `agent`. A failed lookup falls
    /// back to the last answer however old it is. With none, the sender is
    /// refused, as `resolve_role` refuses on a failed lookup — unless the
    /// agent is known to be ungoverned, so an outage never silences a
    /// personal agent that was answering before.
    pub(crate) async fn permits(
        &mut self,
        backend: &dyn Backend,
        agent: &str,
        sender: &str,
        now: Instant,
    ) -> bool {
        if self.is_personal() {
            return true;
        }
        let key = (agent.to_string(), sender.to_string());
        if let Some((answer, at)) = self.entries.get(&key) {
            if now.saturating_duration_since(*at) < AGENT_USE_TTL {
                return lets_through(*answer);
            }
        }
        match backend.agent_use(agent, sender).await {
            Ok(answer) => {
                if answer == AgentUse::NotGoverned {
                    self.ungoverned.insert(agent.to_string());
                } else {
                    self.ungoverned.remove(agent);
                }
                self.entries.insert(key, (answer, now));
                lets_through(answer)
            }
            Err(e) => match self.entries.get(&key) {
                Some((answer, _)) => {
                    warn!(%e, agent_id = %agent, sender_actor_id = %sender, "agent use lookup failed; using the last answer");
                    lets_through(*answer)
                }
                None if self.ungoverned.contains(agent) => {
                    warn!(%e, agent_id = %agent, sender_actor_id = %sender, "agent use lookup failed; the agent was ungoverned at the last answer");
                    true
                }
                None => {
                    warn!(%e, agent_id = %agent, sender_actor_id = %sender, "agent use lookup failed with no earlier answer; refusing");
                    false
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::mock::MockBackend;

    fn backend_answering(answer: AgentUse) -> MockBackend {
        let b = MockBackend::new();
        b.state()
            .agent_uses
            .insert(("agent-1".into(), "member-1".into()), answer);
        b
    }

    #[tokio::test]
    async fn an_answer_is_reused_for_sixty_seconds_then_asked_again() {
        let b = backend_answering(AgentUse::Denied);
        let mut cache = AgentUseCache::default();
        let t0 = Instant::now();
        assert!(!cache.permits(&b, "agent-1", "member-1", t0).await);
        assert!(
            !cache
                .permits(&b, "agent-1", "member-1", t0 + Duration::from_secs(59))
                .await
        );
        assert_eq!(
            b.state().agent_use_lookups.len(),
            1,
            "cached inside the TTL"
        );

        b.state()
            .agent_uses
            .insert(("agent-1".into(), "member-1".into()), AgentUse::Permitted);
        assert!(
            cache
                .permits(&b, "agent-1", "member-1", t0 + AGENT_USE_TTL)
                .await,
            "a grant reaches the daemon once the answer expires"
        );
        assert_eq!(b.state().agent_use_lookups.len(), 2);
    }

    #[tokio::test]
    async fn a_failed_lookup_uses_the_last_answer_even_when_stale() {
        let b = backend_answering(AgentUse::Permitted);
        let mut cache = AgentUseCache::default();
        let t0 = Instant::now();
        assert!(cache.permits(&b, "agent-1", "member-1", t0).await);
        b.state().agent_use_error = Some("cloud api down".into());
        assert!(
            cache
                .permits(&b, "agent-1", "member-1", t0 + Duration::from_secs(600))
                .await
        );
        assert_eq!(
            b.state().agent_use_lookups.len(),
            2,
            "the stale answer was re-asked first"
        );
    }

    #[tokio::test]
    async fn a_failed_lookup_with_no_answer_refuses() {
        let b = backend_answering(AgentUse::Permitted);
        b.state().agent_use_error = Some("cloud api down".into());
        let mut cache = AgentUseCache::default();
        assert!(
            !cache
                .permits(&b, "agent-1", "member-1", Instant::now())
                .await
        );
    }

    #[tokio::test]
    async fn an_outage_does_not_silence_an_agent_last_seen_ungoverned() {
        // A personal agent: whoever is asked about, the answer is NotGoverned.
        let b = MockBackend::new();
        let mut cache = AgentUseCache::default();
        let now = Instant::now();
        assert!(cache.permits(&b, "agent-1", "member-1", now).await);
        b.state().agent_use_error = Some("cloud api down".into());
        assert!(
            cache.permits(&b, "agent-1", "member-2", now).await,
            "a sender not asked about before still gets through"
        );
    }

    #[tokio::test]
    async fn an_agent_shared_with_a_policy_is_governed_again() {
        let b = MockBackend::new();
        let mut cache = AgentUseCache::default();
        let now = Instant::now();
        assert!(cache.permits(&b, "agent-1", "member-1", now).await);
        b.state()
            .agent_uses
            .insert(("agent-1".into(), "member-1".into()), AgentUse::Permitted);
        assert!(
            cache
                .permits(&b, "agent-1", "member-1", now + AGENT_USE_TTL)
                .await
        );
        b.state().agent_use_error = Some("cloud api down".into());
        assert!(
            !cache
                .permits(&b, "agent-1", "member-2", now + AGENT_USE_TTL)
                .await,
            "once the agent answers as a team agent, an unknown sender is refused on failure"
        );
    }

    #[tokio::test]
    async fn a_known_personal_agent_is_not_asked_about() {
        let b = backend_answering(AgentUse::Denied);
        let mut cache = AgentUseCache::default();
        cache.observe_own_visibility(Some("personal"));
        assert!(
            cache
                .permits(&b, "agent-1", "member-1", Instant::now())
                .await
        );
        assert!(
            b.state().agent_use_lookups.is_empty(),
            "a personal agent is outside the use policy"
        );
    }

    #[tokio::test]
    async fn a_known_personal_agent_still_passes_when_the_lookup_would_fail() {
        let b = backend_answering(AgentUse::Permitted);
        b.state().agent_use_error = Some("cloud api down".into());
        let mut cache = AgentUseCache::default();
        cache.observe_own_visibility(Some("personal"));
        assert!(
            cache
                .permits(&b, "agent-1", "member-1", Instant::now())
                .await
        );
        assert!(b.state().agent_use_lookups.is_empty());
    }

    #[tokio::test]
    async fn answers_are_kept_per_sender() {
        let b = backend_answering(AgentUse::Denied);
        let mut cache = AgentUseCache::default();
        let now = Instant::now();
        assert!(!cache.permits(&b, "agent-1", "member-1", now).await);
        assert!(
            cache.permits(&b, "agent-1", "member-2", now).await,
            "an ungoverned answer for another sender is its own"
        );
        assert_eq!(b.state().agent_use_lookups.len(), 2);
    }
}
