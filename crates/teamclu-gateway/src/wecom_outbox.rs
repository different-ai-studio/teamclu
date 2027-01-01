//! Outbox for WeCom proactive sends that got no ack. Flushed after a
//! successful subscribe, and on a timer while the link stays up — a send can
//! time out on a connection that never drops.
//!
//! When a persist path is set, queued items survive a daemon restart. A full
//! queue or exhausted retries increment drop counters instead of vanishing
//! with only a log line.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Enough for a long outage; past it the oldest message goes first.
const MAX_PENDING: usize = 500;
/// Files are larger than text. Past this the oldest queued file is dropped.
const MAX_PENDING_FILES: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingSend {
    pub chatid: String,
    pub chat_type: u32,
    pub text: String,
    pub retry_count: u32,
    /// Present when a file send was parked because the socket was down.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_filename: Option<String>,
    /// File bytes, base64 in the persist file. Absent for text-only items.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_base64: Option<String>,
}

impl PendingSend {
    pub fn text(chatid: String, chat_type: u32, text: String) -> Self {
        Self {
            chatid,
            chat_type,
            text,
            retry_count: 0,
            media_filename: None,
            media_base64: None,
        }
    }

    pub fn has_media(&self) -> bool {
        self.media_base64
            .as_ref()
            .is_some_and(|bytes| !bytes.is_empty())
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxStats {
    pub pending: usize,
    pub dropped_full: u64,
    pub dropped_retries: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistFile {
    #[serde(default)]
    items: Vec<PendingSend>,
    #[serde(default)]
    dropped_full: u64,
    #[serde(default)]
    dropped_retries: u64,
}

#[derive(Clone, Default)]
pub struct WeComOutbox {
    inner: Arc<Mutex<VecDeque<PendingSend>>>,
    retrying: Arc<AtomicBool>,
    persist_path: Arc<Mutex<Option<PathBuf>>>,
    dropped_full: Arc<AtomicU64>,
    dropped_retries: Arc<AtomicU64>,
}

impl WeComOutbox {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_persist_path(&self, path: PathBuf) {
        *self
            .persist_path
            .lock()
            .expect("wecom outbox persist mutex") = Some(path.clone());
        self.load_from(&path);
    }

    /// Queue `item`. Returns the item evicted because the queue was full, if any.
    pub fn enqueue(&self, item: PendingSend) -> Option<PendingSend> {
        let dropped = {
            let mut inner = self.inner.lock().expect("wecom outbox mutex");
            let mut dropped = None;
            if item.has_media() {
                let files = inner.iter().filter(|p| p.has_media()).count();
                if files >= MAX_PENDING_FILES {
                    if let Some(index) = inner.iter().position(|p| p.has_media()) {
                        dropped = inner.remove(index);
                    }
                }
            }
            if inner.len() >= MAX_PENDING {
                dropped = inner.pop_front().or(dropped);
            }
            if dropped.is_some() {
                self.dropped_full.fetch_add(1, Ordering::SeqCst);
            }
            inner.push_back(item);
            dropped
        };
        if let Some(ref dropped) = dropped {
            eprintln!(
                "[WeCom] outbox full; dropping the oldest pending send (chat_type={})",
                dropped.chat_type
            );
        }
        self.persist();
        dropped
    }

    pub fn note_retry_drop(&self) {
        self.dropped_retries.fetch_add(1, Ordering::SeqCst);
        self.persist();
    }

    /// Claim the retry timer. False when one is already running.
    pub fn begin_retry(&self) -> bool {
        !self.retrying.swap(true, Ordering::SeqCst)
    }

    pub fn end_retry(&self) {
        self.retrying.store(false, Ordering::SeqCst);
    }

    pub fn drain(&self) -> Vec<PendingSend> {
        let items: Vec<PendingSend> = self
            .inner
            .lock()
            .expect("wecom outbox mutex")
            .drain(..)
            .collect();
        self.persist();
        items
    }

    pub fn stats(&self) -> OutboxStats {
        OutboxStats {
            pending: self.inner.lock().expect("wecom outbox mutex").len(),
            dropped_full: self.dropped_full.load(Ordering::SeqCst),
            dropped_retries: self.dropped_retries.load(Ordering::SeqCst),
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.inner.lock().expect("wecom outbox mutex").len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.lock().expect("wecom outbox mutex").is_empty()
    }

    fn load_from(&self, path: &Path) {
        let Ok(bytes) = std::fs::read(path) else {
            return;
        };
        let Ok(file) = serde_json::from_slice::<PersistFile>(&bytes) else {
            eprintln!("[WeCom] outbox persist file unreadable; starting empty");
            return;
        };
        {
            let mut inner = self.inner.lock().expect("wecom outbox mutex");
            inner.clear();
            inner.extend(file.items);
        }
        self.dropped_full.store(file.dropped_full, Ordering::SeqCst);
        self.dropped_retries
            .store(file.dropped_retries, Ordering::SeqCst);
    }

    fn persist(&self) {
        let path = self
            .persist_path
            .lock()
            .expect("wecom outbox persist mutex")
            .clone();
        let Some(path) = path else {
            return;
        };
        let items: Vec<PendingSend> = self
            .inner
            .lock()
            .expect("wecom outbox mutex")
            .iter()
            .cloned()
            .collect();
        let file = PersistFile {
            items,
            dropped_full: self.dropped_full.load(Ordering::SeqCst),
            dropped_retries: self.dropped_retries.load(Ordering::SeqCst),
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match serde_json::to_vec(&file) {
            Ok(bytes) => {
                if let Err(e) = std::fs::write(&path, bytes) {
                    eprintln!("[WeCom] outbox persist failed: {e}");
                }
            }
            Err(e) => eprintln!("[WeCom] outbox persist encode failed: {e}"),
        }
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
            media_filename: None,
            media_base64: None,
        });
        box_.enqueue(PendingSend {
            chatid: "b".into(),
            chat_type: 2,
            text: "two".into(),
            retry_count: 1,
            media_filename: None,
            media_base64: None,
        });
        assert_eq!(box_.len(), 2);
        let items = box_.drain();
        assert_eq!(items[0].chatid, "a");
        assert_eq!(items[1].text, "two");
        assert!(box_.is_empty());
    }

    #[test]
    fn a_full_outbox_drops_the_oldest_and_counts_it() {
        let box_ = WeComOutbox::new();
        for i in 0..=MAX_PENDING {
            box_.enqueue(PendingSend::text("a".into(), 1, i.to_string()));
        }
        assert_eq!(box_.len(), MAX_PENDING);
        assert_eq!(box_.drain()[0].text, "1");
        assert_eq!(box_.stats().dropped_full, 1);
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

    #[test]
    fn persist_round_trips_across_instances() {
        let dir = tempfile_dir();
        let path = dir.join("outbox.json");
        let first = WeComOutbox::new();
        first.set_persist_path(path.clone());
        first.enqueue(PendingSend::text("alice".into(), 1, "hello".into()));
        first.note_retry_drop();
        drop(first);

        let second = WeComOutbox::new();
        second.set_persist_path(path);
        assert_eq!(second.len(), 1);
        assert_eq!(second.drain()[0].text, "hello");
        assert_eq!(second.stats().dropped_retries, 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn tempfile_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wecom-outbox-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
