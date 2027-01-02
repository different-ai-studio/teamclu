//! Idle-runtime eviction, extracted from `manager.rs`.
//!
//! The daemon's idle sweeper stops runtimes that have been quiet past a
//! threshold, buffering their ids on `evicted_pending_publish` so the main
//! event loop can clear the retained `runtime/{id}/state` MQTT topic on its
//! next tick.
//!
//! Child module of `runtime::manager`, so the `impl RuntimeManager` block
//! reaches the private `agents` map and `evicted_pending_publish` buffer.

use tracing::info;

use super::RuntimeManager;

impl RuntimeManager {
    /// Stop every runtime whose `last_active_at` is older than
    /// `now - threshold_secs`. Skips runtimes whose `event_rx` is currently
    /// checked out (a gateway turn is in flight). Returns the list of
    /// agent_ids that were stopped — and also buffers them on
    /// `evicted_pending_publish` so the daemon main loop can clear retained
    /// state. Called by the daemon's idle sweeper task.
    pub async fn evict_idle(&mut self, threshold_secs: i64) -> Vec<String> {
        let now = chrono::Utc::now().timestamp();
        let cutoff = now - threshold_secs;
        let stale: Vec<String> = self
            .agents
            .iter()
            .filter(|(_, h)| h.event_rx.is_some() && h.last_active_at <= cutoff)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &stale {
            info!(
                agent_id = %id,
                threshold_secs,
                "idle sweeper: queued runtime for graceful detach"
            );
        }
        self.idle_evict_pending.extend(stale.iter().cloned());
        stale
    }

    /// Desktop turns are driven by `poll_events`, which has no wait loop.
    /// A bash that declared `timeout: 60`, or omitted timeout and received the
    /// 25-minute default, would otherwise sit Active until the 30-minute idle
    /// sweep. Skip checked-out receivers — gateway/cron already enforce the
    /// same deadline on their wait loop.
    pub async fn release_stuck_tool_turns(&mut self) -> Vec<String> {
        let now = chrono::Utc::now().timestamp();
        let stuck: Vec<String> = self
            .agents
            .iter()
            .filter(|(_, h)| {
                h.event_rx.is_some()
                    && matches!(h.status, crate::proto::amux::AgentStatus::Active)
                    && h.in_flight_tool_deadline
                        .is_some_and(|deadline| now >= deadline)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut released = Vec::with_capacity(stuck.len());
        for id in stuck {
            info!(agent_id = %id, "stuck-tool sweeper: releasing abandoned turn");
            self.release_after_abandoned_turn(&id).await;
            if self.agents.get(&id).is_none() {
                released.push(id);
            }
        }
        self.evicted_pending_publish
            .extend(released.iter().cloned());
        released
    }

    /// Detach least-recently-used attachments until at most `max` remain.
    ///
    /// The idle sweep alone bounds the set only by user behaviour — how many
    /// sessions someone opens inside the timeout — so this is the hard ceiling
    /// behind it (ADR-0004).
    ///
    /// Deliberately WITHOUT the `event_rx.is_some()` guard the idle sweep uses:
    /// that guard exists to protect a turn in flight, but a receiver stranded
    /// by a failed checkout would exempt its attachment forever. Capacity must
    /// hold even then, and `stop_runtime` does not consult `event_rx`.
    pub async fn evict_over_capacity(&mut self, max: usize) -> Vec<String> {
        if self.agents.len() <= max {
            return Vec::new();
        }
        let mut by_age: Vec<(String, i64)> = self
            .agents
            .iter()
            .map(|(id, h)| (id.clone(), h.last_active_at))
            .collect();
        // Oldest first; ties broken by id so the choice is deterministic.
        by_age.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        let excess = self.agents.len() - max;
        let mut evicted = Vec::with_capacity(excess);
        for (id, _) in by_age.into_iter().take(excess) {
            if self.stop_runtime(&id).await.is_some() {
                tracing::info!(agent_id = %id, max, "capacity sweeper: detached LRU attachment");
                evicted.push(id);
            }
        }
        self.evicted_pending_publish.extend(evicted.iter().cloned());
        evicted
    }

    /// Stop one idle attachment so a user-facing `runtimeStart` can retry after
    /// `host_capacity_timeout`. Picks the least-recently-active runtime that:
    /// - is not mid-turn (`turn_lock` free),
    /// - still owns `event_rx` (not checked out),
    /// - is not `exclude_session_id` (the session we are trying to start).
    ///
    /// Goes through [`Self::stop_runtime`] so the OpenCode host is detached,
    /// never killed. Auto-recovery must not call this — only the user RPC path.
    pub async fn evict_one_idle_attachment_for_capacity(
        &mut self,
        exclude_session_id: &str,
    ) -> Option<String> {
        let exclude = exclude_session_id.trim();
        let candidate = self
            .agents
            .iter()
            .filter(|(id, handle)| {
                let excluded =
                    !exclude.is_empty() && (*id == exclude || handle.session_id == exclude);
                !excluded && handle.event_rx.is_some() && handle.turn_lock.try_lock().is_ok()
            })
            .min_by(|(a_id, a), (b_id, b)| {
                a.last_active_at
                    .cmp(&b.last_active_at)
                    .then_with(|| a_id.cmp(b_id))
            })
            .map(|(id, _)| id.clone());
        let id = candidate?;
        if self.stop_runtime(&id).await.is_some() {
            info!(
                agent_id = %id,
                "capacity: evicted idle attachment to free a host slot"
            );
            self.evicted_pending_publish.push(id.clone());
            Some(id)
        } else {
            None
        }
    }

    /// Drain the buffer of idle-evicted agent_ids whose terminal MQTT state
    /// still needs publishing. Called once per main-loop tick.
    pub fn drain_evicted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.evicted_pending_publish)
    }

    pub fn drain_evicted_session_detachments(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.evicted_session_detachments)
    }

    pub fn drain_idle_evict_pending(&mut self) -> Vec<String> {
        std::mem::take(&mut self.idle_evict_pending)
    }

    /// Snapshot for the main-loop graceful idle detach path.
    pub fn idle_detach_snapshot(&self, agent_id: &str) -> Option<IdleDetachSnapshot> {
        self.agents.get(agent_id).map(|h| IdleDetachSnapshot {
            session_id: h.session_id.clone(),
            acp_session_id: h.acp_session_id.clone(),
        })
    }

    /// Same gate as [`Self::evict_idle`]: do not detach while `event_rx` is
    /// checked out (gateway/cron/desktop turn in flight).
    pub fn can_graceful_idle_detach(&self, agent_id: &str) -> bool {
        self.agents
            .get(agent_id)
            .is_some_and(|h| h.event_rx.is_some())
    }

    /// Idle sweeper only evicts handles that still own `event_rx`, so this
    /// deliberately ignores the checkout (`event_rx == None`) branch of
    /// `runtime_has_active_turn`.
    /// Synthetic Active→Idle + cloud AGENT_REPLY only when idle evict interrupts
    /// real turn work. Warm attach (no prompt, no ACP activity) detaches silently.
    pub fn needs_synthetic_idle_detach(&self, agent_id: &str) -> bool {
        let Some(agg) = self.aggregators.get(agent_id) else {
            return false;
        };
        if !agg.turn_had_activity() {
            return false;
        }
        let handle_active = self
            .agents
            .get(agent_id)
            .is_some_and(|h| matches!(h.status, crate::proto::amux::AgentStatus::Active));
        let turn_open = agg.current_turn_id().is_some();
        handle_active || turn_open
    }

    pub fn prepare_idle_timeout_detach(&mut self, agent_id: &str, approval_pending: bool) {
        if let Some(agg) = self.aggregators.get_mut(agent_id) {
            agg.mark_idle_timeout_detach(approval_pending);
        }
    }

    /// Stop after synthetic Active→Idle; buffer MQTT detached publish like idle evict.
    pub async fn complete_idle_detach_stop(&mut self, agent_id: &str) -> bool {
        if self.stop_runtime(agent_id).await.is_some() {
            self.evicted_pending_publish.push(agent_id.to_string());
            true
        } else {
            false
        }
    }
}

/// Inputs for [`RuntimeManager::prepare_idle_timeout_detach`].
#[derive(Debug, Clone)]
pub struct IdleDetachSnapshot {
    pub session_id: String,
    pub acp_session_id: String,
}
