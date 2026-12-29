//! Local sync state — `{meta}/sync/state.json` schema (spec §4.2).
//!
//! NOTE: `LocalSyncState` load/save/new and `FileState::upsert` are reserved for
//! the OSS pull/push pipeline; not yet called from the sync dispatcher.
#![allow(dead_code, clippy::too_many_arguments)]

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const SCHEMA_VERSION: u32 = 1;

/// Per-file state entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileState {
    /// Version number at which we last synced this file from the server.
    pub synced_version: i32,
    /// sha256(blob bytes) as of last completed sync — matches `content_hash` on wire.
    pub synced_cipher_hash: String,
    /// sha256(plaintext) as of last completed sync — local only, never sent.
    pub synced_plain_hash: String,
    /// sha256(current local plaintext) — updated on every scan.
    pub local_plain_hash: String,
    /// Last modified time (unix seconds) at last scan.
    pub mtime: u64,
    /// File size in bytes at last scan.
    pub size: u64,
    /// True if local file differs from `synced_plain_hash`.
    pub dirty: bool,
    /// True if the file was locally deleted but the deletion not yet pushed.
    #[serde(default)]
    pub deleted_local: bool,
}

/// A file the server offered that this device could not decode or write.
///
/// Kept so the pull can move PAST it — the sync cursor used to be held at the
/// first unreadable file, which stopped every later document in the team from
/// ever arriving. The entry is retried on every tick, so this is a "keep
/// trying" list, not a "give up" list: dropping it instead would lose the file
/// permanently, since the manifest is queried by `afterSeq`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuarantinedPull {
    /// Blob hash to re-fetch (also what the FC download endpoint takes).
    pub cipher_hash: String,
    /// Server version this blob belongs to.
    pub version: i32,
    /// Why it failed last time, for the log and for support.
    pub reason: String,
    /// How many ticks have tried. Never used to stop trying — a key can be
    /// delivered, or a bad blob re-uploaded, long after the first failure.
    pub attempts: u32,
}

/// A local change the push could not send.
///
/// The other direction's [`QuarantinedPull`]. Without it a push the server or
/// OSS refused was a `warn!` and nothing else: the tick still reported
/// `failed=0`, the file stayed dirty, and the panel had nothing to show — which
/// is how every 0-byte file sat un-uploaded (OSS answered 411) unnoticed.
///
/// Carries no hash or version: the push re-reads the file every tick, so the
/// only thing worth keeping is why the last attempt failed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedPush {
    /// Why the last attempt failed.
    pub reason: String,
    /// How many ticks have tried. Informational — the push never stops trying.
    pub attempts: u32,
}

/// A path the server refuses to serve this device: the team restricted the
/// directory and this actor is not granted it.
///
/// Not an error and not a quarantine. A quarantined pull is "try again every
/// tick, something might have changed"; this is "stop asking". A restricted
/// directory only opens when an administrator grants access, which no amount of
/// retrying brings closer, and retrying it every tick would hold the file dirty
/// and keep a red count in front of the user forever.
///
/// It is retried, rarely, because a grant CAN arrive: see
/// `FORBIDDEN_RETRY_SECS`. There is deliberately no push notification for a
/// grant — one would have to name the directory, and telling someone a
/// restricted directory exists is the thing the design withholds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForbiddenPath {
    /// Unix seconds of the last attempt. Retry is time-based, not count-based.
    pub last_tried_at: u64,
    /// Server's message, kept for the log and for support.
    pub reason: String,
}

/// The directory part of a sync path, or `None` for a bare filename.
fn parent_dir(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(dir, _)| dir)
}

/// A read-only view of [`LocalSyncState::forbidden`], for callers that want to
/// know whether a write will reach the team without taking ownership of the
/// state file. Built by [`LocalSyncState::peek_forbidden`].
#[derive(Debug, Default)]
pub struct ForbiddenPaths(HashMap<String, ForbiddenPath>);

impl ForbiddenPaths {
    /// Whether the server is currently refusing this path — or the directory
    /// it sits in.
    ///
    /// Directory-level because the ACL is: a page written for the first time
    /// has no refusal of its own yet, so the one recorded against a sibling is
    /// the only evidence there is. Exact-path only would answer "fine" for
    /// every new file in a restricted directory — which is precisely the case
    /// worth reporting.
    ///
    /// Same expiry as [`LocalSyncState::is_forbidden_now`], so a later grant
    /// stops being reported without anyone being told anything.
    pub fn blocks(&self, path: &str, now_secs: u64) -> bool {
        let fresh =
            |p: &ForbiddenPath| now_secs.saturating_sub(p.last_tried_at) < FORBIDDEN_RETRY_SECS;
        if self.0.get(path).is_some_and(fresh) {
            return true;
        }
        // Same directory, compared exactly — NOT a prefix match. A prefix would
        // make one refusal under `knowledge/hr/` report the whole of
        // `knowledge/` as blocked, because every knowledge path starts with it.
        //
        // Descendants are left out for the opposite reason: the server's rules
        // are prefixes at any depth, so a refusal on `knowledge/hr/salary.md`
        // could come from a rule on `knowledge/hr/` or on that one file, and
        // the recorded refusal does not say which. Reporting only the directory
        // we have direct evidence for keeps this to what was observed.
        let Some(dir) = parent_dir(path) else {
            return false;
        };
        self.0
            .iter()
            .any(|(known, entry)| parent_dir(known) == Some(dir) && fresh(entry))
    }

    /// Whether anything is known at all — an empty set means "no evidence",
    /// not "everything is fine".
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Build from explicit entries, for a caller that already holds the state
    /// (or a test that wants a specific one) rather than the file on disk.
    pub fn from_entries(entries: impl IntoIterator<Item = (String, ForbiddenPath)>) -> Self {
        Self(entries.into_iter().collect())
    }
}

/// How long to leave a forbidden path alone before trying once more.
///
/// A day, because the only thing that changes the answer is an administrator
/// action, and an admin who has just granted access can tell the person to
/// restart the app rather than wait. Polling more often would be a request per
/// file per interval, buying nothing.
pub const FORBIDDEN_RETRY_SECS: u64 = 24 * 60 * 60;

/// A file the manifest lists that this device has NOT fetched.
///
/// # Why this is not a flag on `FileState`
///
/// The engine decides a file was deleted locally from `in state.files, absent
/// from the scan` (`engine::locally_deleted_paths`) — and "known but not
/// downloaded" is exactly that shape. A `materialized: bool` on `FileState`
/// would work only as long as every one of the dozen call sites that read that
/// map remembers to check it, and the cost of one forgetting is a tombstone
/// broadcast to the whole team.
///
/// Keeping these in their own map makes it a property of the type instead: a
/// path that is not in `files` can never become a tombstone candidate, and that
/// holds without anyone remembering anything.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownFile {
    /// Server version this entry describes.
    pub version: i32,
    /// Blob hash — what the download endpoint takes.
    pub cipher_hash: String,
    /// Size on the server, for showing a cost before fetching.
    pub size: u64,
}

/// Full local sync state file (schema v1).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSyncState {
    pub schema_version: u32,
    pub team_id: String,
    /// The highest `change_seq` whose full page has been processed.
    pub last_server_seq: i64,
    pub last_sync_at: String,
    /// Map from relative path (e.g. "skills/foo.md") to per-file state.
    pub files: HashMap<String, FileState>,
    /// Files the pull could not apply, by path. `serde(default)` so a state file
    /// written by an older daemon still loads — the schema version is unchanged
    /// on purpose, since old daemons can read the new file too (they ignore it).
    #[serde(default)]
    pub quarantined: HashMap<String, QuarantinedPull>,
    /// Paths the server has refused as restricted, by path. `serde(default)` so
    /// a state file written by an older daemon still loads, and an older daemon
    /// still reads a newer file — the schema version is unchanged on purpose,
    /// exactly as it was when `quarantined` was added.
    #[serde(default)]
    pub forbidden: HashMap<String, ForbiddenPath>,
    /// Unix seconds of the last FULL manifest drain (from seq 0).
    ///
    /// The ordinary tick asks for `afterSeq = last_server_seq`, which can only
    /// ever tell us about changes. Losing access to a directory is not a change
    /// the server can send us — the rows simply stop being returned — so it is
    /// invisible to an incremental sync. Periodically widening the window to the
    /// whole manifest is what makes revocation observable at all.
    #[serde(default)]
    pub last_reconcile_at: u64,
    /// Manifest entries this device knows about but has not fetched.
    ///
    /// Only ever `documents/` paths: `knowledge/` is fetched eagerly because
    /// every member is meant to hold the same copy of it.
    ///
    /// `serde(default)` so an older state file still loads, and an older daemon
    /// still reads a newer one — same treatment `quarantined` and `forbidden`
    /// got, and for the same reason.
    #[serde(default)]
    pub known: HashMap<String, KnownFile>,
    /// Local changes the push could not send, by path. `serde(default)` for the
    /// same reason as `quarantined`: an older state file still loads, and an
    /// older daemon still reads a newer one.
    #[serde(default)]
    pub push_failures: HashMap<String, FailedPush>,
    /// Prefixes this device may read and must not upload, modify, or delete.
    ///
    /// Replaced from the manifest each tick. Unlike [`Self::forbidden`], these
    /// names are not secret: the caller already has the files. `serde(default)`
    /// so an older state file still loads.
    #[serde(default)]
    pub write_denied_prefixes: Vec<String>,
    /// The team ceiling last observed on an upload, when one is in force.
    ///
    /// Held so the next ticks do not prepare every pending file again. The
    /// server's answer does not change until somebody deletes files or an
    /// operator raises the limit. `serde(default)` so an older state file
    /// still loads, and an older daemon still reads a newer one.
    #[serde(default)]
    pub quota_block: Option<QuotaBlock>,
    /// Whether the documents starter template has already been laid down (or
    /// deliberately skipped) for this team.
    ///
    /// Set on the first full-manifest tick, so a template file the team later
    /// deletes is never put back. `serde(default)` so an older state file still
    /// loads and an older daemon still reads a newer one, without bumping the
    /// schema version — the same treatment `quarantined` and `known` got.
    #[serde(default)]
    pub documents_template_seeded: bool,
}

/// How long to wait before asking the server about uploads again.
///
/// A quota answer changes when someone deletes files or an operator raises
/// the limit. Asking every tick — and once per pending file — is what filled
/// the log. A quarter hour stops that, and a manual sync probes immediately
/// rather than waiting it out.
pub const QUOTA_RETRY_SECS: u64 = 15 * 60;

/// A team ceiling remembered across ticks. The status endpoint and the
/// knowledge-write reply both read this; only the engine writes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBlock {
    pub kind: crate::sync::oss::error::QuotaKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    /// Unix seconds of the observation.
    pub observed_at: u64,
    /// Do not probe uploads before this instant, unless a person asked.
    pub retry_at: u64,
}

/// See [`LocalSyncState::peek_documents`].
#[derive(Debug, Default)]
pub struct DocumentsView {
    /// Listed for the team, but not downloaded to this device.
    pub cloud_only: HashSet<String>,
    /// Prefixes this member may read but not change.
    pub write_denied: Vec<String>,
}

impl QuotaBlock {
    pub fn snapshot(&self) -> crate::sync::oss::error::QuotaExceeded {
        crate::sync::oss::error::QuotaExceeded {
            kind: self.kind,
            used: self.used,
            limit: self.limit,
        }
    }
}

/// Split paths the server will not accept a write for.
///
/// A stored prefix ends in `/`, so `documents/hr/` does not cover
/// `documents/hr-public/`. An exact path (no trailing slash) matches only itself,
/// which is how a one-off refusal is remembered until the next manifest.
pub fn is_write_denied_path(path: &str, prefixes: &[String]) -> bool {
    prefixes
        .iter()
        .any(|prefix| write_deny_covers(prefix, path))
}

pub fn split_write_denied(paths: Vec<String>, prefixes: &[String]) -> (Vec<String>, Vec<String>) {
    if prefixes.is_empty() {
        return (paths, Vec::new());
    }
    let mut keep = Vec::new();
    let mut held = Vec::new();
    for path in paths {
        if is_write_denied_path(&path, prefixes) {
            held.push(path);
        } else {
            keep.push(path);
        }
    }
    (keep, held)
}

fn write_deny_covers(prefix: &str, path: &str) -> bool {
    if prefix.is_empty() {
        return false;
    }
    if prefix.ends_with('/') {
        path.starts_with(prefix)
    } else {
        path == prefix
    }
}

impl LocalSyncState {
    /// Load from `{meta}/sync/state.json` inside `workspace_path`.
    /// Returns a default empty state if the file doesn't exist.
    pub fn load(workspace_path: &str, team_id: &str) -> Result<Self, String> {
        let path = state_read_path(workspace_path);
        if !path.exists() {
            return Ok(Self::new(team_id));
        }
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| format!("state: read {}: {e}", path.display()))?;
        let state: Self = serde_json::from_str(&raw)
            .map_err(|e| format!("state: parse {}: {e}", path.display()))?;
        if state.schema_version != SCHEMA_VERSION {
            return Err(format!(
                "state: unsupported schemaVersion {} (expected {})",
                state.schema_version, SCHEMA_VERSION
            ));
        }
        Ok(state)
    }

    /// Persist state to `{meta}/sync/state.json` (brand-canonical write path).
    pub fn save(&self, workspace_path: &str) -> Result<(), String> {
        let path = state_write_path(workspace_path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("state: create dir {}: {e}", parent.display()))?;
        }
        let json =
            serde_json::to_string_pretty(self).map_err(|e| format!("state: serialize: {e}"))?;
        std::fs::write(&path, json).map_err(|e| format!("state: write {}: {e}", path.display()))?;
        Ok(())
    }

    /// The refusals recorded for a team, read WITHOUT [`Self::load_at`]'s
    /// recovery behaviour.
    ///
    /// `load_at` renames an unparseable state file to `.corrupt` so the next
    /// tick rebuilds from scratch. That is correct for the sync engine, which
    /// owns this file — and wrong for a passing reader: a tool asking "would
    /// this path reach my team?" must not be able to reset sync state as a
    /// side effect of asking. Anything unreadable here answers "nothing
    /// known", which degrades to today's behaviour rather than to a surprise.
    pub fn peek_forbidden(team_id: &str) -> ForbiddenPaths {
        let path = crate::config::global_team_store::global_sync_state_path(team_id);
        let parsed = std::fs::read_to_string(&path)
            .ok()
            .and_then(|body| serde_json::from_str::<Self>(&body).ok());
        ForbiddenPaths(parsed.map(|s| s.forbidden).unwrap_or_default())
    }

    /// Load OSS sync state for a team from the daemon global location
    /// `~/.amuxd/teams/<team_id>/sync/state.json`.
    pub fn load_at(team_id: &str) -> Result<Self, String> {
        let path = crate::config::global_team_store::global_sync_state_path(team_id);
        let default = || Self {
            schema_version: SCHEMA_VERSION,
            team_id: team_id.to_string(),
            last_server_seq: 0,
            last_sync_at: String::new(),
            files: HashMap::new(),
            quarantined: HashMap::new(),
            forbidden: HashMap::new(),
            last_reconcile_at: 0,
            known: HashMap::new(),
            push_failures: HashMap::new(),
            write_denied_prefixes: Vec::new(),
            quota_block: None,
            documents_template_seeded: false,
        };
        let body = match std::fs::read_to_string(&path) {
            Ok(body) => body,
            // Missing file (or unreadable) → fresh state, sync bootstraps normally.
            Err(_) => return Ok(default()),
        };
        match serde_json::from_str(&body) {
            Ok(state) => Ok(state),
            Err(e) => {
                // A torn/partial write (e.g. crash mid-save on the old non-atomic
                // path) used to fail every tick, bricking sync permanently.
                // Quarantine the corrupt file and recover with default state so
                // the next sync rebuilds it. Deterministic `.corrupt` suffix
                // (overwrite) avoids clock/random in this module.
                let corrupt = path.with_extension("json.corrupt");
                let _ = std::fs::rename(&path, &corrupt);
                tracing::warn!(
                    error = %e,
                    quarantined = %corrupt.display(),
                    "sync state.json failed to parse; quarantined and reset to default"
                );
                Ok(default())
            }
        }
    }

    /// Persist to the daemon global location. Writes atomically (temp sibling +
    /// rename) so a crash mid-write can never leave a torn `state.json` that
    /// bricks sync — the old file survives until the rename completes.
    pub fn save_at(&self, team_id: &str) -> Result<(), String> {
        let path = crate::config::global_team_store::global_sync_state_path(team_id);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir sync state: {e}"))?;
        }
        let body = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, body).map_err(|e| format!("write sync state tmp: {e}"))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("rename sync state: {e}"))
    }

    /// An empty state, for tests that need one without touching the disk.
    #[cfg(test)]
    pub fn new_for_test(team_id: &str) -> Self {
        Self::new(team_id)
    }

    fn new(team_id: &str) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            team_id: team_id.to_string(),
            last_server_seq: 0,
            last_sync_at: "".to_string(),
            files: HashMap::new(),
            quarantined: HashMap::new(),
            forbidden: HashMap::new(),
            last_reconcile_at: 0,
            known: HashMap::new(),
            push_failures: HashMap::new(),
            write_denied_prefixes: Vec::new(),
            quota_block: None,
            documents_template_seeded: false,
        }
    }

    /// The quota block on disk, read WITHOUT [`Self::load_at`]'s recovery.
    ///
    /// Same reason as [`Self::peek_forbidden`]: a tool asking whether a page
    /// will reach the team must not quarantine a corrupt state file.
    pub fn peek_quota(team_id: &str) -> Option<QuotaBlock> {
        let path = crate::config::global_team_store::global_sync_state_path(team_id);
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|body| serde_json::from_str::<Self>(&body).ok())
            .and_then(|s| s.quota_block)
    }

    /// What a write into `documents/` has to know about the sync state, read
    /// WITHOUT [`Self::load_at`]'s recovery for the reason
    /// [`Self::peek_forbidden`] gives.
    pub fn peek_documents(team_id: &str) -> DocumentsView {
        let path = crate::config::global_team_store::global_sync_state_path(team_id);
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|body| serde_json::from_str::<Self>(&body).ok())
            .map(|state| DocumentsView {
                cloud_only: state
                    .known
                    .keys()
                    .filter(|path| state.is_known_only(path))
                    .cloned()
                    .collect(),
                write_denied: state.write_denied_prefixes,
            })
            .unwrap_or_default()
    }

    /// Record a team ceiling and hold uploads until [`QUOTA_RETRY_SECS`] elapses.
    pub fn note_quota(&mut self, quota: &crate::sync::oss::error::QuotaExceeded, now: u64) {
        self.quota_block = Some(QuotaBlock {
            kind: quota.kind,
            used: quota.used,
            limit: quota.limit,
            observed_at: now,
            retry_at: now.saturating_add(QUOTA_RETRY_SECS),
        });
    }

    /// The ceiling no longer applies. A probe that the server accepted clears it.
    pub fn clear_quota(&mut self) {
        self.quota_block = None;
    }

    /// True while uploads should not be offered again.
    pub fn quota_holding(&self, now: u64) -> bool {
        self.quota_block
            .as_ref()
            .is_some_and(|block| now < block.retry_at)
    }

    /// A delete freed server bytes. The next tick may ask again, but the
    /// banner stays until a probe says the ceiling is gone.
    pub fn release_quota_hold(&mut self) {
        if let Some(block) = self.quota_block.as_mut() {
            block.retry_at = 0;
        }
    }

    /// Remember a prefix whose writes this device must not offer.
    pub fn note_write_denied_prefix(&mut self, prefix: &str) {
        if prefix.is_empty() {
            return;
        }
        if !self.write_denied_prefixes.iter().any(|have| have == prefix) {
            self.write_denied_prefixes.push(prefix.to_string());
        }
    }

    /// Record (or re-record) a file the pull could not apply.
    pub fn quarantine(&mut self, path: &str, cipher_hash: &str, version: i32, reason: String) {
        let attempts = self
            .quarantined
            .get(path)
            .map(|q| q.attempts.saturating_add(1))
            .unwrap_or(1);
        self.quarantined.insert(
            path.to_string(),
            QuarantinedPull {
                cipher_hash: cipher_hash.to_string(),
                version,
                reason,
                attempts,
            },
        );
    }

    /// Record (or re-record) a local change the push could not send.
    pub fn note_push_failure(&mut self, path: &str, reason: String) {
        let attempts = self
            .push_failures
            .get(path)
            .map(|f| f.attempts.saturating_add(1))
            .unwrap_or(1);
        self.push_failures
            .insert(path.to_string(), FailedPush { reason, attempts });
    }

    /// Drop push failures for every path not in `pushing` — the full list the
    /// current tick is trying to send.
    ///
    /// A failure is only worth reporting while the path is still waiting to go
    /// up. Once the file is deleted, reverted, ignored or restricted, nothing
    /// retries it, and a leftover entry would keep it in the "cannot sync" list
    /// forever.
    pub fn retain_push_failures(&mut self, pushing: &[String]) {
        if self.push_failures.is_empty() {
            return;
        }
        let pushing: std::collections::HashSet<&str> = pushing.iter().map(String::as_str).collect();
        self.push_failures
            .retain(|path, _| pushing.contains(path.as_str()));
    }

    /// How many paths keep failing to sync, in either direction, each counted
    /// once.
    pub fn stuck_count(&self) -> usize {
        let push_only = self
            .push_failures
            .keys()
            .filter(|path| !self.quarantined.contains_key(*path))
            .count();
        self.quarantined.len() + push_only
    }

    /// Insert or update a file entry after a successful download/upload.
    pub fn upsert(
        &mut self,
        path: &str,
        synced_version: i32,
        synced_cipher_hash: String,
        synced_plain_hash: String,
        local_plain_hash: String,
        mtime: u64,
        size: u64,
    ) {
        // Whatever went wrong with this path before, it just landed.
        self.quarantined.remove(path);
        self.push_failures.remove(path);
        self.files.insert(
            path.to_string(),
            FileState {
                synced_version,
                synced_cipher_hash,
                synced_plain_hash,
                local_plain_hash: local_plain_hash.clone(),
                mtime,
                size,
                dirty: false,
                deleted_local: false,
            },
        );
    }

    /// Record a manifest entry without fetching it.
    ///
    /// Refuses to touch a path that is already materialized: overwriting a real
    /// `files` entry with a `known` one would tell the engine the file is not on
    /// disk while it still is, and the very next scan would treat the local copy
    /// as an untracked addition.
    pub fn note_known(&mut self, path: &str, version: i32, cipher_hash: &str, size: u64) {
        if self.files.contains_key(path) {
            return;
        }
        self.known.insert(
            path.to_string(),
            KnownFile {
                version,
                cipher_hash: cipher_hash.to_string(),
                size,
            },
        );
    }

    /// Whether this path is listed but not present on disk.
    pub fn is_known_only(&self, path: &str) -> bool {
        !self.files.contains_key(path) && self.known.contains_key(path)
    }

    /// Forget a `known` entry — the file has just landed, or the server dropped it.
    ///
    /// The caller writes to `files` separately (via `upsert`); this only clears
    /// the other side. Keeping the two halves separate means neither map can be
    /// updated "half way" by a single helper that someone later changes.
    pub fn clear_known(&mut self, path: &str) {
        self.known.remove(path);
    }

    /// Give up the local copy of a file, keeping the knowledge that it exists.
    ///
    /// The inverse of a download, and the ONLY way a path leaves `files` without
    /// being deleted. Deliberately not routed through the tombstone path: this
    /// must never produce a `delete_batch` entry, or releasing local disk would
    /// delete the file for every member.
    ///
    /// Returns `false` — refusing — when the file has unpushed local edits.
    /// Releasing those throws away something the user wrote, which no amount of
    /// disk pressure justifies. The caller is expected to surface the refusal.
    pub fn release_local(&mut self, path: &str) -> bool {
        let Some(entry) = self.files.get(path) else {
            return false;
        };
        if entry.dirty || entry.deleted_local {
            return false;
        }
        let known = KnownFile {
            version: entry.synced_version,
            cipher_hash: entry.synced_cipher_hash.clone(),
            size: entry.size,
        };
        self.files.remove(path);
        self.known.insert(path.to_string(), known);
        true
    }

    /// Remember that the server refuses this path, so the push side stops
    /// offering it.
    ///
    /// Also clears `dirty`: a file we are never allowed to upload is not
    /// "pending upload", and leaving the flag set keeps it in every scan's
    /// changed set and in the user's error count forever.
    pub fn mark_forbidden(&mut self, path: &str, reason: &str, now_secs: u64) {
        self.quarantined.remove(path);
        self.push_failures.remove(path);
        self.forbidden.insert(
            path.to_string(),
            ForbiddenPath {
                last_tried_at: now_secs,
                reason: reason.to_string(),
            },
        );
        if let Some(f) = self.files.get_mut(path) {
            f.dirty = false;
        }
    }

    /// Whether the push side should skip this path right now.
    ///
    /// False once `FORBIDDEN_RETRY_SECS` have passed, which is what lets a
    /// later grant heal on its own without anyone being told the directory
    /// exists.
    pub fn is_forbidden_now(&self, path: &str, now_secs: u64) -> bool {
        match self.forbidden.get(path) {
            None => false,
            Some(f) => now_secs.saturating_sub(f.last_tried_at) < FORBIDDEN_RETRY_SECS,
        }
    }

    /// Drop the refusal — the server accepted this path again.
    pub fn clear_forbidden(&mut self, path: &str) {
        self.forbidden.remove(path);
    }

    /// Record a tombstone for a path that was deleted (locally pushed, or pulled
    /// from the server). The entry is RETAINED — set to the tombstone `version`
    /// with `deleted_local=true` — rather than removed, so a later re-create of the
    /// same path can CAS against the tombstone version. (Removing the entry made a
    /// re-add push with parentVersion=0, which conflicts against the tombstone
    /// forever and never resurrects the file.)
    pub fn mark_tombstoned(&mut self, path: &str, version: i32) {
        // A file that was quarantined and has since been deleted server-side
        // must stop being retried: its blob is gone, so every future attempt is
        // a guaranteed 404 and the count next to "cannot sync" would never
        // clear.
        self.quarantined.remove(path);
        if let Some(f) = self.files.get_mut(path) {
            f.synced_version = version;
            f.deleted_local = true;
            f.dirty = false;
        }
    }

    /// Advance a DIRTY file's `synced_version` to the server tombstone version
    /// while keeping `dirty = true` (and `deleted_local = false` — the file still
    /// exists locally with unpushed edits). Used on the pull path when the server
    /// deleted a path the user has locally modified: without this the entry keeps
    /// its stale pre-delete `synced_version`, so the next push sends
    /// `parentVersion = stale`, FC 409s forever, and every tick writes a new
    /// timestamped conflict sidecar (unbounded). CAS-ing against the tombstone
    /// version instead resurrects the file on the next push.
    pub fn advance_dirty_to_tombstone(&mut self, path: &str, version: i32) {
        if let Some(f) = self.files.get_mut(path) {
            if f.dirty {
                f.synced_version = version;
            }
        }
    }

    /// Update the timestamp of last successful sync (RFC 3339).
    pub fn touch_sync_at(&mut self) {
        self.last_sync_at = chrono_now_utc();
    }
}

fn state_read_path(workspace_path: &str) -> PathBuf {
    teamclu_runtime_env::resolve_workspace_meta_path_from_env(
        Path::new(workspace_path),
        Path::new("sync").join("state.json"),
    )
}

fn state_write_path(workspace_path: &str) -> PathBuf {
    teamclu_runtime_env::workspace_meta_write_path_from_env(
        Path::new(workspace_path),
        Path::new("sync").join("state.json"),
    )
}

fn chrono_now_utc() -> String {
    chrono::Utc::now().to_rfc3339()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_load_save_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().to_str().unwrap();
        let mut state = LocalSyncState::load(ws, "team-abc").unwrap();
        assert_eq!(state.schema_version, 1);
        assert_eq!(state.team_id, "team-abc");
        assert_eq!(state.last_server_seq, 0);

        state.upsert(
            "knowledge/foo.md",
            3,
            "cipherhash".into(),
            "plainhash".into(),
            "plainhash".into(),
            1748332800,
            1024,
        );
        state.last_server_seq = 42;
        state.save(ws).unwrap();

        let loaded = LocalSyncState::load(ws, "team-abc").unwrap();
        assert_eq!(loaded.last_server_seq, 42);
        let f = loaded.files.get("knowledge/foo.md").unwrap();
        assert_eq!(f.synced_version, 3);
        assert_eq!(f.synced_cipher_hash, "cipherhash");
        assert!(!f.dirty);
    }

    #[test]
    fn a_state_file_from_an_older_daemon_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".teamclu").join("sync").join("state.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        // No `quarantined` key at all — written before the field existed.
        std::fs::write(
            &path,
            r#"{"schemaVersion":1,"teamId":"t","lastServerSeq":5,"lastSyncAt":"","files":{}}"#,
        )
        .unwrap();

        let state = LocalSyncState::load(dir.path().to_str().unwrap(), "t").unwrap();
        assert_eq!(state.last_server_seq, 5);
        assert!(state.quarantined.is_empty());
        assert!(state.push_failures.is_empty());
        assert!(state.quota_block.is_none());
    }

    #[test]
    fn a_quota_block_holds_uploads_until_the_retry_or_a_delete() {
        let mut state = LocalSyncState::new("t");
        let quota = crate::sync::oss::error::QuotaExceeded {
            kind: crate::sync::oss::error::QuotaKind::Bytes,
            used: Some(2_147_485_553),
            limit: Some(2_147_483_648),
        };
        state.note_quota(&quota, 1_000);
        assert!(state.quota_holding(1_000));
        assert!(state.quota_holding(1_000 + QUOTA_RETRY_SECS - 1));
        assert!(!state.quota_holding(1_000 + QUOTA_RETRY_SECS));
        let snap = state.quota_block.as_ref().unwrap().snapshot();
        assert_eq!(snap, quota);

        // A tombstone may have freed bytes. The banner stays; the next tick asks.
        state.release_quota_hold();
        assert!(!state.quota_holding(1_000));
        assert!(state.quota_block.is_some());

        state.clear_quota();
        assert!(state.quota_block.is_none());
    }

    #[test]
    fn a_push_failure_clears_when_the_path_finally_lands() {
        let mut state = LocalSyncState::new("t");
        state.note_push_failure("knowledge/a.md", "network: HTTP 411".into());
        state.note_push_failure("knowledge/a.md", "network: HTTP 411".into());
        assert_eq!(state.push_failures["knowledge/a.md"].attempts, 2);

        state.upsert(
            "knowledge/a.md",
            1,
            "c".into(),
            "p".into(),
            "p".into(),
            0,
            0,
        );
        assert!(state.push_failures.is_empty());
    }

    #[test]
    fn push_failures_for_paths_no_longer_being_pushed_are_dropped() {
        let mut state = LocalSyncState::new("t");
        state.note_push_failure("knowledge/kept.md", "x".into());
        state.note_push_failure("knowledge/deleted.md", "x".into());

        state.retain_push_failures(&["knowledge/kept.md".to_string()]);

        assert!(state.push_failures.contains_key("knowledge/kept.md"));
        assert!(!state.push_failures.contains_key("knowledge/deleted.md"));
    }

    #[test]
    fn a_restricted_path_is_not_also_a_push_failure() {
        let mut state = LocalSyncState::new("t");
        state.note_push_failure("knowledge/hr/a.md", "x".into());
        state.mark_forbidden("knowledge/hr/a.md", "path forbidden", 1);
        assert!(state.push_failures.is_empty());
    }

    #[test]
    fn a_path_stuck_both_ways_counts_once() {
        let mut state = LocalSyncState::new("t");
        state.quarantine("knowledge/both.md", "h", 2, "decrypt failed".into());
        state.note_push_failure("knowledge/both.md", "x".into());
        state.note_push_failure("knowledge/push-only.md", "x".into());
        assert_eq!(state.stuck_count(), 2);
    }

    #[test]
    fn a_server_side_deletion_retires_a_quarantined_file() {
        let mut state = LocalSyncState::new("t");
        state.files.insert(
            "knowledge/gone.md".into(),
            FileState {
                synced_version: 1,
                synced_cipher_hash: "c".into(),
                synced_plain_hash: "p".into(),
                local_plain_hash: "p".into(),
                mtime: 0,
                size: 0,
                dirty: false,
                deleted_local: false,
            },
        );
        state.quarantine("knowledge/gone.md", "hash1", 1, "decrypt failed".into());

        state.mark_tombstoned("knowledge/gone.md", 2);

        assert!(
            state.quarantined.is_empty(),
            "there is nothing left to retry once the server dropped the file"
        );
    }

    #[test]
    fn quarantine_counts_attempts_and_clears_when_the_file_finally_lands() {
        let mut state = LocalSyncState::new("t");
        state.quarantine("knowledge/a.md", "hash1", 3, "decrypt failed".into());
        state.quarantine("knowledge/a.md", "hash1", 3, "decrypt failed".into());
        assert_eq!(state.quarantined["knowledge/a.md"].attempts, 2);
        assert_eq!(state.quarantined["knowledge/a.md"].version, 3);

        state.upsert(
            "knowledge/a.md",
            3,
            "hash1".into(),
            "plain".into(),
            "plain".into(),
            1,
            2,
        );
        assert!(
            state.quarantined.is_empty(),
            "a successful pull retires the quarantine entry"
        );
    }

    #[test]
    fn test_schema_version_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".teamclu").join("sync").join("state.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            r#"{"schemaVersion":99,"teamId":"t","lastServerSeq":0,"lastSyncAt":"","files":{}}"#,
        )
        .unwrap();
        let result = LocalSyncState::load(dir.path().to_str().unwrap(), "t");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("schemaVersion"));
    }

    #[test]
    fn white_label_save_writes_brand_meta_and_load_reads_legacy() {
        let _guard = crate::test_brand_env::BrandEnvGuard::set("copilot361");

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().to_str().unwrap();

        let legacy = dir.path().join(".teamclu/sync/state.json");
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        std::fs::write(
            &legacy,
            r#"{"schemaVersion":1,"teamId":"team-x","lastServerSeq":7,"lastSyncAt":"","files":{}}"#,
        )
        .unwrap();
        let loaded = LocalSyncState::load(ws, "team-x").unwrap();
        assert_eq!(loaded.last_server_seq, 7);

        let mut state = LocalSyncState::new("team-x");
        state.last_server_seq = 99;
        state.save(ws).unwrap();
        assert!(dir.path().join(".copilot361/sync/state.json").is_file());
        let reloaded = LocalSyncState::load(ws, "team-x").unwrap();
        assert_eq!(reloaded.last_server_seq, 99);
    }

    fn at(secs: u64) -> ForbiddenPath {
        ForbiddenPath {
            last_tried_at: secs,
            reason: "not accessible".into(),
        }
    }

    #[test]
    fn forbidden_view_answers_for_the_directory_not_just_the_file() {
        let set = ForbiddenPaths::from_entries([("knowledge/hr/salary.md".to_string(), at(1_000))]);

        // The file itself.
        assert!(set.blocks("knowledge/hr/salary.md", 1_000));
        // A sibling written for the first time — no entry of its own, and the
        // case the whole view exists for.
        assert!(set.blocks("knowledge/hr/onboarding.md", 1_000));
        // Not the parent's other children, and not a prefix that merely starts
        // with the same letters.
        assert!(!set.blocks("knowledge/pricing.md", 1_000));
        assert!(!set.blocks("knowledge/hr-public/notes.md", 1_000));
        // Nested deeper is a different directory; the ACL is per-directory and
        // guessing beyond the evidence would report a block nobody recorded.
        assert!(!set.blocks("knowledge/hr/2026/q1.md", 1_000));
    }

    #[test]
    fn forbidden_view_expires_with_the_same_window_as_the_engine() {
        let set = ForbiddenPaths::from_entries([("knowledge/hr/salary.md".to_string(), at(1_000))]);
        assert!(set.blocks("knowledge/hr/other.md", 1_000 + FORBIDDEN_RETRY_SECS - 1));
        assert!(
            !set.blocks("knowledge/hr/other.md", 1_000 + FORBIDDEN_RETRY_SECS),
            "a grant must stop being reported without anyone being told"
        );
    }

    /// `load_at` quarantines an unparseable state file so the next tick
    /// rebuilds. A read-only caller asking "would this reach my team?" must not
    /// be able to trigger that by asking.
    #[test]
    fn peeking_never_quarantines_a_corrupt_state_file() {
        // `BrandEnvGuard` already takes `TEST_HOME_LOCK`, and that mutex is not
        // reentrant — taking it here as well deadlocks the test against itself.
        let home = tempfile::tempdir().unwrap();
        let _env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        let path = crate::config::global_team_store::global_sync_state_path("team-peek");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"{ not json").unwrap();

        let set = LocalSyncState::peek_forbidden("team-peek");
        assert!(set.is_empty(), "unreadable state answers 'nothing known'");
        assert!(path.is_file(), "the state file must survive being read");
        assert!(
            !path.with_extension("json.corrupt").exists(),
            "peeking must not run load_at's recovery"
        );
    }

    #[test]
    fn write_deny_holds_the_prefix_and_not_a_sibling() {
        let prefixes = vec!["documents/handbook/".to_string()];
        let (keep, held) = split_write_denied(
            vec![
                "documents/handbook/a.md".into(),
                "documents/handbook-public/a.md".into(),
                "knowledge/note.md".into(),
            ],
            &prefixes,
        );
        assert_eq!(held, vec!["documents/handbook/a.md".to_string()]);
        assert_eq!(
            keep,
            vec![
                "documents/handbook-public/a.md".to_string(),
                "knowledge/note.md".to_string(),
            ]
        );
        assert!(!is_write_denied_path(
            "documents/handbook-public/a.md",
            &prefixes
        ));
    }

    #[test]
    fn an_older_state_file_without_write_deny_prefixes_still_loads() {
        let raw = r#"{
            "schemaVersion": 1,
            "teamId": "t",
            "lastServerSeq": 0,
            "lastSyncAt": "",
            "files": {}
        }"#;
        let state: LocalSyncState = serde_json::from_str(raw).unwrap();
        assert!(state.write_denied_prefixes.is_empty());
    }
}
