//! In-memory outbox for WeCom proactive sends that got no ack. Flushed after
//! a successful subscribe, and on a timer while the link stays up — a send can
//! time out on a connection that never drops.
//!
//! Process crash is intentionally not covered: `write_reply` already
//! persisted the session, so the user can read the answer in the app.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Enough for a long outage; past it the oldest message goes first.
const MAX_PENDING: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSend {
    pub chatid: String,
    pub chat_type: u32,
    pub text: String,
    pub retry_count: u32,
}

#[derive(Clone, Default)]
pub struct WeComOutbox {
    inner: Arc<Mutex<VecDeque<PendingSend>>>,
    retrying: Arc<AtomicBool>,
}

impl WeComOutbox {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enqueue(&self, item: PendingSend) {
        let mut inner = self.inner.lock().expect("wecom outbox mutex");
        if inner.len() >= MAX_PENDING {
            if let Some(dropped) = inner.pop_front() {
                eprintln!(
                    "[WeCom] outbox full; dropping the oldest pending send to {}",
                    dropped.chatid
                );
            }
        }
        inner.push_back(item);
    }

    /// Claim the retry timer. False when one is already running.
    pub fn begin_retry(&self) -> bool {
        !self.retrying.swap(true, Ordering::SeqCst)
    }

    pub fn end_retry(&self) {
        self.retrying.store(false, Ordering::SeqCst);
    }

    pub fn drain(&self) -> Vec<PendingSend> {
        self.inner
            .lock()
            .expect("wecom outbox mutex")
            .drain(..)
            .collect()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.inner.lock().expect("wecom outbox mutex").len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.lock().expect("wecom outbox mutex").is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enqueue_preserves_order_and_drain_clears() {
        let box_ = WeComOutbox::new();
        box_.enqueue(PendingSend {
            chatid: "a".into(),
            chat_type: 1,
            text: "one".into(),
            retry_count: 0,
        });
        box_.enqueue(PendingSend {
            chatid: "b".into(),
            chat_type: 2,
            text: "two".into(),
            retry_count: 1,
        });
        assert_eq!(box_.len(), 2);
        let items = box_.drain();
        assert_eq!(items[0].chatid, "a");
        assert_eq!(items[1].text, "two");
        assert!(box_.is_empty());
    }

    #[test]
    fn a_full_outbox_drops_the_oldest() {
        let box_ = WeComOutbox::new();
        for i in 0..=MAX_PENDING {
            box_.enqueue(PendingSend {
                chatid: "a".into(),
                chat_type: 1,
                text: i.to_string(),
                retry_count: 0,
            });
        }
        assert_eq!(box_.len(), MAX_PENDING);
        assert_eq!(box_.drain()[0].text, "1");
    }

    #[test]
    fn only_one_retry_timer_runs() {
        let box_ = WeComOutbox::new();
        assert!(box_.begin_retry());
        assert!(!box_.begin_retry());
        box_.end_retry();
        assert!(box_.begin_retry());
    }

    #[test]
    fn drain_of_empty_is_empty() {
        let box_ = WeComOutbox::new();
        assert!(box_.drain().is_empty());
    }
}
