//! SyncEngine — `tick()` entry point implementing full pull → push cycle (spec §4.3).
//!
//! Design note (§4.3 fix #11): after overwriting a local file during PULL,
//! the state entry is updated with dirty=false. The high-water mark
//! `last_server_seq` is only advanced **after** the full cursor drain.

use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use futures::StreamExt;

use super::{
    conflict::write_conflict_sidecar,
    crypto::sha256_hex,
    documents_template::seed_documents_template,
    error::SyncError,
    fc_client::{
        BatchItemOutcome, CompleteResult, DeleteBatchItem, FcClient, ManifestItem, PrepareBatchItem,
    },
    ignore_rules::IgnoreRules,
    path_validator::{validate, validate_no_symlink_escape, ALLOWED_PREFIXES},
    scanner::{scan_workspace_with, ScannedFile},
    state::LocalSyncState,
    ProgressSink, SyncPhase,
};

/// Chunk size for batch FC calls — must not exceed the FC server cap
/// (`MAX_SYNC_BATCH`). The daemon auto-splits larger working sets into chunks.
const MAX_BATCH: usize = 200;

/// Stable node id stamped on prepare/delete so FC can set `created_by_node_id`
/// and (via top-level `nodeId` on complete/delete-batch) publish MQTT hints
/// with a filterable `originNodeId`. Peers drop echoes matching this value.
fn knowledge_created_by_node_id() -> Option<String> {
    Some(crate::device_id::daemon_device_id())
}

fn prepare_batch_item_for(
    path: &str,
    parent_version: i32,
    content_hash: &str,
    size: u64,
) -> PrepareBatchItem {
    PrepareBatchItem {
        path: path.to_string(),
        parent_version,
        content_hash: content_hash.to_string(),
        size,
        node_id: knowledge_created_by_node_id(),
    }
}

fn delete_batch_item_for(path: &str, parent_version: i32) -> DeleteBatchItem {
    DeleteBatchItem {
        path: path.to_string(),
        parent_version,
        node_id: knowledge_created_by_node_id(),
    }
}

/// Largest single file the sync will carry.
///
/// The ignore rules match on names, so they only stop what someone thought to
/// name. A 4 GB screen recording dropped into the knowledge dir has an entirely
/// ordinary name and no rule will ever match it — but the object store behind
/// this sync has single-digit GB free. This guard is the one that does not need
/// to have anticipated anything.
///
/// Same number the desktop uses to decide a workspace file is too big to open
/// (`MAX_WORKSPACE_FILE_BYTES`), so "too big to edit" and "too big to sync"
/// agree.
const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;

/// How many previously-unseen files one tick will push without being asked
/// twice.
///
/// This is the guard that actually catches "somebody dropped a repo in here":
/// it counts, it does not read names, so it fires before anyone has written a
/// rule — including for the build tool nobody on this team has heard of yet.
/// Editing 2000 documents by hand between two ticks does not happen; a
/// `git clone` lands ten times that in one second.
const MAX_NEW_FILES_PER_TICK: usize = 2000;

/// Most tombstones one tick may broadcast before it stops and asks.
///
/// The add-side guard above protects the team's cloud from one person's
/// mistake. This one protects **every member's disk** from it, which is the
/// more expensive direction: a tombstone is applied by everyone, and the file
/// is gone from all of their machines before anyone notices.
///
/// The engine infers "deleted locally" from `in state, absent from the scan`,
/// so anything that makes the scan come back short reads as a mass delete —
/// an external drive that did not mount, a directory moved out from under us,
/// a sync plugin mid-write, a content-root change that ran in the wrong order.
/// None of those are deletions, and all of them look exactly like one.
///
/// Deliberately far lower than the add-side limit. Deleting two hundred notes
/// in one sitting is already unusual enough to be worth one confirmation;
/// creating two thousand files is merely someone dropping a repo in.
const MAX_DELETES_PER_TICK: usize = 200;

/// Per-tick knobs a caller can set. A tick with `Default` values is the
/// autonomous one the timer runs.
#[derive(Debug, Clone, Copy, Default)]
pub struct TickOptions {
    /// Send a batch of new files that an earlier tick refused to send.
    ///
    /// Set only when a person has been shown the count and said yes — this is
    /// the acknowledgement, so defaulting it to `true` anywhere would quietly
    /// remove the guard.
    pub allow_bulk_add: bool,
    /// Broadcast a set of deletions an earlier tick refused to send.
    ///
    /// Same contract as [`TickOptions::allow_bulk_add`]: only ever set after a
    /// person has been shown the count and agreed. Defaulting it to `true`
    /// anywhere removes the guard, and this is the guard whose failure mode
    /// reaches other people's machines.
    pub allow_bulk_delete: bool,
    /// Ask the server about uploads even when a quota hold has not elapsed.
    ///
    /// Set when a person clicked Sync. The timer and the file watcher leave it
    /// false, so a team that is over its ceiling is not re-prepared every tick.
    pub probe_quota: bool,
}

/// Max concurrent direct-to-OSS blob transfers (PUT on push, GET on pull). OSS
/// presigned transfers bypass FC and are not rate-limited, but we still cap the
/// connection fan-out.
const BLOB_CONCURRENCY: usize = 16;

/// Summary returned by `tick()`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TickResult {
    pub pulled: u32,
    pub pushed: u32,
    pub conflicts: u32,
    /// Files that keep failing to sync, in either direction: a server copy this
    /// device cannot apply, or a local change the server would not take.
    ///
    /// Previously this number had nowhere to go: a failed pull only produced a
    /// `warn!`, the tick still returned `Ok`, and the UI just saw a smaller
    /// `pulled`. Surfacing it is what makes the failure observable at all — and
    /// a failed push stayed invisible the same way until it was counted here.
    pub failed: u32,
    /// Paths skipped for exceeding [`MAX_FILE_BYTES`].
    ///
    /// The tick still succeeds — one huge file is not a reason to stop syncing
    /// the notes around it — but this has to reach the UI. A silently skipped
    /// file is worse than a slow sync: the user believes it went up.
    pub oversize: Vec<String>,
    /// How many new files this tick refused to push, when
    /// [`MAX_NEW_FILES_PER_TICK`] was exceeded. `None` on a normal tick.
    ///
    /// Nothing was pushed in that case — not even the first
    /// [`MAX_NEW_FILES_PER_TICK`] of them. Half a source tree in the team's
    /// cloud is worse than none of it, and the user has to make one decision,
    /// not watch a partial upload.
    pub blocked_new_files: Option<u32>,
    /// How many deletions this tick refused to broadcast, when
    /// [`MAX_DELETES_PER_TICK`] was exceeded. `None` on a normal tick.
    ///
    /// Nothing was deleted in that case — not even the first
    /// [`MAX_DELETES_PER_TICK`]. A partially applied mass deletion is the worst
    /// of both: the files are gone for everyone AND the cause is harder to see.
    pub blocked_deletes: Option<u32>,
    /// Set when the team is at its byte or file ceiling. Uploads are held;
    /// the tick itself still succeeds so pulls and deletes keep running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_exceeded: Option<crate::sync::oss::error::QuotaExceeded>,
}

/// Run a full sync tick: PULL then PUSH (spec §4.3), reporting how far it has
/// got as it goes.
///
/// The totals are known before the work starts — the manifest walk produces the
/// pull list, the scan produces the push list — so every phase after `Checking`
/// reports a real denominator rather than a spinner.
pub async fn tick_with_progress(
    content_root: &str,
    team_id: &str,
    team_secret: Option<&str>,
    fc: &FcClient,
    progress: &ProgressSink,
    opts: TickOptions,
) -> Result<TickResult, SyncError> {
    // Knowledge content is pushed as plaintext, so a key is no longer required
    // to sync. It is still derived when the team has a secret, because blobs
    // written before that change are AES-GCM envelopes and are only readable
    // with it.
    let key: Option<[u8; 32]> = match team_secret {
        Some(secret) => Some(
            crate::team_shared_env::derive_key(secret)
                .map_err(|e| SyncError::Crypto(e.to_string()))?,
        ),
        None => None,
    };
    // content_root is now a parameter (the global team dir).
    let mut state = LocalSyncState::load_at(team_id).map_err(SyncError::State)?;

    // Built once per tick and threaded through scan, pull and tombstone. Reading
    // the rule files three times would also let them change mid-tick, and a tick
    // that ignores a path on the way in but not on the way out is exactly how
    // §4.6's delete-everything failure happens.
    let rules = IgnoreRules::load(std::path::Path::new(content_root));

    // Refresh the `dirty` flag from the working tree BEFORE PULL so the pull-phase
    // checks reflect the CURRENT tree, not the last-sync snapshot. Without this an
    // unsynced local edit (state still dirty=false) is silently overwritten by a
    // newer remote version with no conflict sidecar.
    //
    // IMPORTANT: only `dirty` is updated here — NOT mtime/size. Those stay at the
    // last-synced baseline that the PUSH-phase scan's cheap mtime+size check relies
    // on; mutating them here would make that scan treat an edited file as clean and
    // skip the upload.
    refresh_dirty(&mut state, content_root, &rules);

    // ── PULL ─────────────────────────────────────────────────────────────────
    // Paginate /sync/manifest fully before advancing last_server_seq.
    let mut cursor: Option<String> = None;
    let mut snapshot_seq: Option<i64> = None;
    let mut all_items: Vec<ManifestItem> = Vec::new();

    // Periodically ask for the WHOLE manifest rather than just what changed, so
    // access that was taken away becomes visible (see RECONCILE_INTERVAL_SECS).
    // Costs nothing extra in applied work: the pull loop skips every item whose
    // version it already holds.
    let reconciling = now_secs().saturating_sub(state.last_reconcile_at) >= RECONCILE_INTERVAL_SECS;
    let since_seq = if reconciling {
        0
    } else {
        state.last_server_seq
    };
    progress.report(SyncPhase::Checking, 0, 0);
    loop {
        // Retry transient failures (429 rate-limit / 503) in-call: a single
        // throttled manifest page must not fail the whole tick and surface as
        // an error to the desktop.
        let page =
            with_batch_retry(|| fc.manifest(team_id, since_seq, cursor.clone(), snapshot_seq))
                .await?;
        snapshot_seq.get_or_insert(page.snapshot_seq);
        if let Some(prefixes) = page.write_denied_prefixes {
            // Every page carries the same list. `Some([])` clears a prefix the
            // previous tick was holding after the rule was removed.
            state.write_denied_prefixes = prefixes;
        }
        all_items.extend(page.items);
        match page.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }

    let mut pull_conflicts = 0u32;
    // Decide per item what needs downloading (and write conflict sidecars for
    // dirty-vs-newer files) here — this mutates `state`/disk and must stay
    // sequential. The actual blob downloads are then batched by `pull_phase`.
    let mut pull_items: Vec<PullItem> = Vec::new();

    for item in &all_items {
        // Nothing this device pulls, for any of three reasons — see
        // `skipped_by_pull`. `continue`, never `?` (§4.5): rejecting a single
        // manifest row used to abort the whole apply.
        if skipped_by_pull(&item.path, &rules) {
            continue;
        }
        // Spec §4.3: path-validate all manifest items (defense vs. malicious remote).
        validate(&item.path).map_err(SyncError::from)?;

        let abs_path = Path::new(content_root).join(&item.path);

        if let Some(parent) = abs_path.parent() {
            validate_no_symlink_escape(Path::new(content_root), &abs_path)
                .map_err(SyncError::from)?;
            let _ = parent; // ensure compiler doesn't strip the validation
        }

        // The server is offering this path again, so whatever refusal we
        // recorded is stale — a grant landed. Clearing here (rather than waiting
        // for the 24h retry) is what makes a new grant take effect on the very
        // next tick.
        state.clear_forbidden(&item.path);

        let local = state.files.get(&item.path).cloned();

        if item.deleted {
            apply_remote_tombstone(
                content_root,
                &abs_path,
                &mut state,
                &item.path,
                item.version,
            )
            .await;
            continue;
        }

        let remote_cipher_hash = match &item.content_hash {
            Some(h) => h.clone(),
            None => continue, // shouldn't happen for non-deleted
        };

        // Documents are listed, not fetched. The manifest already carries
        // everything needed to show the file and to fetch it later — path,
        // version, hash, size — so a first sync costs nothing for a root that
        // may be far larger than the disk.
        //
        // Only the FIRST fetch is lazy. Once a documents file is on disk it is
        // an ordinary synced file and later versions arrive normally, which is
        // why this checks `local.is_none()` rather than the prefix alone.
        if local.is_none() && is_lazy_path(&item.path) {
            if let Some(hash) = &item.content_hash {
                state.note_known(
                    &item.path,
                    item.version,
                    hash,
                    item.size.unwrap_or(0) as u64,
                );
            }
            continue;
        }

        let needs_download = match &local {
            None => true,
            Some(ls) => item.version > ls.synced_version,
        };

        if !needs_download {
            continue;
        }

        // Materialized now, so it is no longer merely listed.
        state.clear_known(&item.path);

        // If local file is dirty and remote has a newer version → conflict.
        if let Some(ref ls) = local {
            if ls.dirty && item.version > ls.synced_version {
                // Write local content as a conflict sidecar before overwriting.
                if let Ok(local_bytes) = std::fs::read(&abs_path) {
                    let _ = write_conflict_sidecar(
                        Path::new(content_root),
                        &item.path,
                        &local_bytes,
                        &ls.synced_cipher_hash,
                    )
                    .await;
                    pull_conflicts += 1;
                }
            }
        }

        pull_items.push(PullItem {
            path: item.path.clone(),
            cipher_hash: remote_cipher_hash,
            version: item.version,
        });
    }

    // Before anything is counted or retried: a path this device does not pull
    // has no business sitting in `quarantined`. See `forget_unpullable`.
    forget_unpullable(&mut state, &rules);

    let retried = state.quarantined.len();
    let pull_items = with_quarantined_retries(pull_items, &state);
    if retried > 0 {
        tracing::info!(
            team_id,
            count = retried,
            "retrying quarantined pulls before this tick's manifest items"
        );
    }

    // Batched download (with per-file fallback on a pre-batch FC).
    let expected_pulls = pull_items.len();
    progress.report(SyncPhase::Pulling, 0, expected_pulls as u32);
    let pulled = pull_phase(
        content_root,
        key.as_ref(),
        fc,
        &mut state,
        pull_items,
        progress,
    )
    .await;
    let pull_failures = expected_pulls.saturating_sub(pulled as usize);

    state.last_server_seq = next_high_water(state.last_server_seq, snapshot_seq);

    // Revocation is only observable against a COMPLETE manifest — see
    // RECONCILE_INTERVAL_SECS and `apply_revocations`. Running this on an
    // incremental page would read "not in this page" as "no longer allowed" and
    // wipe the vault.
    //
    // Placed after the pull and before the push on purpose: `locally_deleted_paths`
    // runs in the push phase, and it must not see a half-applied revocation.
    if reconciling {
        let manifest_paths: std::collections::HashSet<String> =
            all_items.iter().map(|i| i.path.clone()).collect();
        apply_revocations(content_root, &mut state, &manifest_paths, &rules);
        state.last_reconcile_at = now_secs();
    }
    if !state.quarantined.is_empty() {
        tracing::warn!(
            team_id,
            quarantined = state.quarantined.len(),
            cursor = state.last_server_seq,
            "some files could not be applied; the cursor moved on and they are retried every tick"
        );
    }

    // ── DOCUMENTS TEMPLATE ───────────────────────────────────────────────────
    // A brand-new team starts with the standard documents library instead of
    // an empty root (issue #2796). Runs after the pull and before the scan so
    // the freshly written files go out in this very tick's push.
    if should_seed_documents_template(&state, since_seq, &all_items, Path::new(content_root)) {
        match seed_documents_template(Path::new(content_root)) {
            Ok(written) => {
                state.documents_template_seeded = true;
                if written > 0 {
                    tracing::info!(
                        team_id,
                        files = written,
                        "seeded the documents template for a new team"
                    );
                }
            }
            // Left unflagged on purpose: the next full drain retries, and writing
            // nothing is better than half a template — the files that did land
            // are already picked up by this tick's scan.
            Err(e) => tracing::warn!(
                team_id,
                error = %e,
                "could not seed the documents template"
            ),
        }
    }

    // ── PUSH ─────────────────────────────────────────────────────────────────
    // Re-scan (the tree may have changed during PULL) to pick up current
    // mtime/size/dirty flags.
    let scan = apply_scan(&mut state, content_root, &rules);

    let dirty_paths: Vec<String> = state
        .files
        .iter()
        .filter(|(_, f)| f.dirty && !f.deleted_local)
        .map(|(p, _)| p.clone())
        .collect();

    // Also include new files from scan (not yet in state).
    let mut extra_dirty: Vec<String> = scan
        .iter()
        .filter(|s| s.dirty && !state.files.contains_key(&s.rel_path))
        .map(|s| s.rel_path.clone())
        .collect();

    // Re-created files: a path we previously tombstoned (deleted_local) that is
    // back on disk. It must be pushed to resurrect it server-side — push_phase
    // CAS-es against the stored tombstone version. Included regardless of the cheap
    // dirty check, since an identical re-create wouldn't trip mtime+size.
    let present: std::collections::HashSet<&str> =
        scan.iter().map(|s| s.rel_path.as_str()).collect();
    let mut readd_paths: Vec<String> = state
        .files
        .iter()
        .filter(|(p, f)| f.deleted_local && present.contains(p.as_str()))
        .map(|(p, _)| p.clone())
        .collect();

    // The two name-blind guards live in `plan_push`; see its doc for why they
    // count and measure instead of matching names.
    let sizes: std::collections::HashMap<&str, u64> =
        scan.iter().map(|s| (s.rel_path.as_str(), s.size)).collect();
    let PushPlan {
        to_push: mut all_dirty,
        oversize,
        blocked_new_files,
    } = plan_push(
        dirty_paths,
        extra_dirty,
        readd_paths,
        &sizes,
        opts.allow_bulk_add,
    );

    // Drop paths the server has already told us are restricted. Filtered AFTER
    // plan_push so the bulk-add guard still counts what the user actually
    // created — a person who drops a repo into a restricted directory should be
    // asked the same question as anyone else, not have the count quietly
    // shrunk.
    //
    // The entry expires (`is_forbidden_now`), which is what lets a later grant
    // heal without anyone being notified that the directory exists.
    {
        let now = now_secs();
        let before = all_dirty.len();
        all_dirty.retain(|p| !state.is_forbidden_now(p, now));
        let (kept, held) =
            crate::sync::oss::state::split_write_denied(all_dirty, &state.write_denied_prefixes);
        all_dirty = kept;
        if !held.is_empty() {
            tracing::info!(
                team_id,
                count = held.len(),
                "push: not uploading changes the server will not distribute"
            );
        }
        let skipped = before - all_dirty.len();
        if skipped > 0 {
            tracing::debug!(
                team_id,
                skipped,
                "push: skipping paths the server restricts"
            );
        }
    }
    if let Some(count) = blocked_new_files {
        tracing::warn!(
            team_id,
            new_files = count,
            limit = MAX_NEW_FILES_PER_TICK,
            "push held back: too many new files at once, waiting for confirmation"
        );
    }
    if !oversize.is_empty() {
        tracing::warn!(
            team_id,
            count = oversize.len(),
            limit_bytes = MAX_FILE_BYTES,
            "skipping files above the per-file size limit"
        );
    }

    // Batched PUSH (upload) — collect → prepare-batch → concurrent blob PUT →
    // complete-batch → per-item apply. Falls back to per-file on a pre-batch FC.
    //
    // A ceiling observed on an earlier tick holds the uploads. Preparing every
    // pending file again is the per-file 422 flood. Deletes still run below,
    // so freeing space is not stuck behind the hold. A person clicking Sync
    // sets `probe_quota` and asks immediately.
    let now = now_secs();
    let skip_push = state.quota_holding(now) && !opts.probe_quota;
    let push_attempted = !skip_push;
    progress.report(
        SyncPhase::Pushing,
        0,
        if skip_push { 0 } else { all_dirty.len() as u32 },
    );
    let push_stats = if skip_push {
        tracing::debug!(
            team_id,
            held = all_dirty.len(),
            retry_at = state.quota_block.as_ref().map(|b| b.retry_at),
            "[oss_sync] uploads held: team quota exceeded"
        );
        PhaseStats {
            quota: state.quota_block.as_ref().map(|b| b.snapshot()),
            ..PhaseStats::default()
        }
    } else {
        push_phase(
            content_root,
            team_id,
            key.as_ref(),
            fc,
            &mut state,
            all_dirty,
            progress,
        )
        .await
    };

    // Propagate local deletions: a previously-synced file that is absent from the
    // current scan was deleted locally → emit a server-side tombstone so other
    // nodes pull the deletion. Each tombstone is a parentVersion CAS.
    let dels = locally_deleted_paths(&state, &scan, &rules);

    // A tombstone reaches every member's disk, so an unexpected pile of them is
    // stopped and reported rather than sent. `locally_deleted_paths` cannot tell
    // a real deletion from a scan that came back short — an unmounted drive, a
    // moved directory, a content root that changed under us all read the same —
    // and by the time the difference is visible the files are gone everywhere.
    //
    // All or nothing, matching the add-side guard: a half-applied mass deletion
    // is the worst outcome, because the files are gone AND the cause is harder
    // to see.
    let (dels, held_deletes): (Vec<_>, Vec<_>) = dels.into_iter().partition(|(path, _)| {
        !crate::sync::oss::state::is_write_denied_path(path, &state.write_denied_prefixes)
    });
    if !held_deletes.is_empty() {
        tracing::info!(
            team_id,
            count = held_deletes.len(),
            "delete: not tombstoning paths the server will not distribute"
        );
    }
    let (dels, blocked_deletes) = apply_delete_guard(dels, opts.allow_bulk_delete);
    if let Some(count) = blocked_deletes {
        tracing::warn!(
            team_id,
            deletions = count,
            limit = MAX_DELETES_PER_TICK,
            "push held back: refusing to broadcast this many deletions without confirmation"
        );
    }

    progress.report(SyncPhase::Deleting, 0, dels.len() as u32);
    let del_stats = delete_phase(content_root, team_id, fc, &mut state, dels).await;

    let pushed = push_stats.pushed + del_stats.pushed;
    let push_conflicts = push_stats.conflicts + del_stats.conflicts;
    // Transient (rate-limit / 503) failures that survived in-call retries. We leave
    // such files dirty (no upsert) so they retry next tick, and surface the
    // condition via the returned error rather than silently dropping the change.
    let deferred = push_stats.deferred + del_stats.deferred;
    let last_transient = push_stats.last_transient.or(del_stats.last_transient);
    let quota = push_stats.quota.clone().or(del_stats.quota.clone());

    if push_attempted {
        if let Some(q) = &quota {
            state.note_quota(q, now);
            // Drop the per-file "cannot sync" notes. They are the same ceiling
            // repeated once per path, which is what the panel and the log were
            // full of.
            state.push_failures.clear();
        } else {
            state.clear_quota();
        }
    } else if state.quota_block.is_some() {
        state.push_failures.clear();
    }
    // A tombstone may have freed bytes. Ask again next tick; keep the banner
    // until that probe is accepted.
    if del_stats.pushed > 0 {
        state.release_quota_hold();
    }

    state.touch_sync_at();
    state.save_at(team_id).map_err(SyncError::State)?;

    // Surface persistent rate-limiting rather than silently dropping changes: the
    // deferred files stay dirty and will retry on the next tick. The message keeps
    // the underlying "429/Too Many Requests" text so callers can detect+back off.
    // A quota refusal is not that: failing the tick would replace the ceiling
    // with a generic network error and the timer would warn on every interval.
    if deferred > 0 && quota.is_none() {
        let detail = last_transient
            .map(|e| e.to_string())
            .unwrap_or_else(|| "rate limited".to_string());
        return Err(SyncError::Network(format!(
            "{deferred} operation(s) deferred (pulled={pulled} pushed={pushed}); {detail}"
        )));
    }

    let conflict_count = pull_conflicts + push_conflicts;

    let result = TickResult {
        pulled,
        pushed,
        conflicts: conflict_count,
        // What is STUCK, not what missed this tick: a quarantined pull or a
        // refused push stays counted until it finally lands, which is the
        // number a person needs to see. `pull_failures` is only interesting to
        // the log line above.
        failed: state.stuck_count() as u32,
        oversize,
        blocked_new_files,
        blocked_deletes,
        quota_exceeded: quota,
    };
    let _ = pull_failures;

    tracing::info!(
        team_id,
        pulled = result.pulled,
        pushed = result.pushed,
        conflicts = result.conflicts,
        failed = result.failed,
        "oss sync tick complete"
    );

    Ok(result)
}

// ── Batch phase plumbing ───────────────────────────────────────────────────────

/// A blob this device could not turn into a file on disk.
struct FailedPull {
    path: String,
    cipher_hash: String,
    version: i32,
    error: SyncError,
}

/// [`crypto::decode_blob`] in this module's error type. A blob it cannot open is
/// a quarantine entry, not a reason to wedge the whole sync.
fn decode_pulled_blob(blob: Vec<u8>, key: Option<&[u8; 32]>) -> Result<Vec<u8>, SyncError> {
    super::crypto::decode_blob(blob, key).map_err(SyncError::Crypto)
}

/// Reports one unit of transfer progress when it goes out of scope.
///
/// A transfer future can leave through `?` at four different awaits; a guard is
/// the only way to count all of them without a report at every exit. The bar
/// tracks work ATTEMPTED, so a partial pull settles at 10/10 rather than
/// stopping at 8/10 and looking hung.
struct ReportOnDrop<'a> {
    progress: &'a ProgressSink,
    phase: SyncPhase,
    counter: Arc<AtomicU32>,
    total: u32,
}

impl Drop for ReportOnDrop<'_> {
    fn drop(&mut self) {
        let done = self.counter.fetch_add(1, Ordering::Relaxed) + 1;
        self.progress.report(self.phase, done, self.total);
    }
}

/// A manifest item that needs its blob downloaded (decided in the PULL pre-loop).
struct PullItem {
    path: String,
    cipher_hash: String,
    version: i32,
}

/// Front half of an upload — read + hash, with no network. Computed
/// before the prepare/complete batch round-trips so the blob is ready to PUT.
struct PreparedUpload {
    path: String,
    /// sha256 of the plaintext (what local dirty-detection compares against).
    plain_hash: String,
    /// plaintext bytes uploaded to OSS (knowledge blobs are not encrypted).
    blob: Vec<u8>,
    /// sha256 of `blob` — the content hash the FC CAS keys on.
    cipher_hash: String,
    parent_version: i32,
    /// blob length — the `size` the FC HEAD-check verifies on the OSS object.
    size: u64,
}

/// Result of one concurrent PULL transfer, applied to `state` after the join.
struct WriteResult {
    path: String,
    version: i32,
    cipher_hash: String,
    plain_hash: String,
    mtime: u64,
    size: u64,
}

/// Per-phase tallies, merged into the tick summary.
#[derive(Default)]
struct PhaseStats {
    pushed: u32,
    conflicts: u32,
    deferred: u32,
    last_transient: Option<SyncError>,
    /// The first quota refusal seen this phase. Later files are not recorded.
    quota: Option<crate::sync::oss::error::QuotaExceeded>,
}

/// Retry a whole-batch FC call on transient (rate-limit / 503) errors, reusing
/// the per-file backoff schedule. `BatchUnsupported` (404) is NOT retried — it is
/// terminal and signals the caller to fall back to the per-file path.
async fn with_batch_retry<T, F, Fut>(mut f: F) -> Result<T, SyncError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, SyncError>>,
{
    let mut attempt = 0u32;
    loop {
        match f().await {
            Err(e) if is_transient(&e) && attempt < MAX_TRANSIENT_RETRIES => {
                attempt += 1;
                backoff_sleep(attempt).await;
            }
            other => return other,
        }
    }
}

/// Classify a per-item batch error: transient (429/503/timeout) → defer for the
/// next tick; anything else → log and drop (the file stays dirty and retries).
/// Unix seconds. Only used for the forbidden-path retry clock, which is a
/// once-a-day decision, so a clock that jumps is not a problem worth solving.
/// Remove local copies of files this device may no longer have.
///
/// # The ordering here is load-bearing
///
/// The engine decides "the user deleted this file" from `in state, absent from
/// the scan` (`locally_deleted_paths`). Deleting a revoked file from disk while
/// its state entry survives is indistinguishable from that, so the very next
/// push would tombstone it — and a tombstone is team-wide. **Deleting one
/// person's revoked copies would delete the directory off every teammate who
/// still has access.**
///
/// So the state entry is removed FIRST, and the entry is removed rather than
/// tombstoned: a path with no entry can never become a tombstone candidate,
/// which is a stronger guarantee than relying on a filter. `mark_forbidden`
/// comes before both so the push side skips the path even if this returns early.
///
/// Do not reorder these three steps. Do not "simplify" this by reusing the
/// tombstone path.
///
/// # Why only after a full drain
///
/// `manifest_paths` must be the caller's ENTIRE visible manifest, not an
/// incremental page. An incremental query returns only what changed, so almost
/// every path would look absent and this would delete the whole vault.
fn apply_revocations(
    content_root: &str,
    state: &mut LocalSyncState,
    manifest_paths: &std::collections::HashSet<String>,
    rules: &IgnoreRules,
) -> Vec<String> {
    let revoked: Vec<String> = state
        .files
        .iter()
        .filter(|(path, f)| {
            // Never synced, or already gone locally — nothing was distributed.
            f.synced_version > 0
                && !f.deleted_local
                && !manifest_paths.contains(path.as_str())
                // Paths the pull loop skips by design never appear in the
                // manifest set, and treating them as revoked would delete them.
                && !skipped_by_pull(path, rules)
        })
        .map(|(path, _)| path.clone())
        .collect();

    for path in &revoked {
        // 1. Stop offering it. Done first so an early return below still leaves
        //    the push side quiet.
        state.mark_forbidden(path, "no longer accessible", now_secs());
        // 2. Forget it, BEFORE touching the disk. See the ordering note above.
        state.files.remove(path);
        // 3. Only now remove the bytes.
        let abs = Path::new(content_root).join(path);
        let _ = std::fs::remove_file(&abs);
    }
    if !revoked.is_empty() {
        // Count only — naming the paths would write a restricted directory's
        // contents into the log of a machine that is no longer allowed to see it.
        tracing::info!(
            count = revoked.len(),
            "removed local copies of files this device no longer has access to"
        );
    }
    revoked
}

/// Whether this tick should lay down the starter documents template.
///
/// Only a team that has never had any documents gets it (issue #2796):
///
/// - the manifest must be a FULL drain (`since_seq == 0`). An incremental page
///   cannot tell "this team has no documents" from "no documents changed";
/// - no row at all under `documents/` — live or tombstoned. Any row means the
///   team already owns documents (including a team that emptied the folder on
///   purpose); old teams are left alone, never topped up;
/// - no files on disk under `documents/` either, so local content that predates
///   the first sync is not joined by a template nobody asked for;
/// - not already handled on this device — see
///   [`LocalSyncState::documents_template_seeded`].
fn should_seed_documents_template(
    state: &LocalSyncState,
    since_seq: i64,
    manifest_items: &[ManifestItem],
    content_root: &Path,
) -> bool {
    if state.documents_template_seeded || since_seq != 0 {
        return false;
    }
    if manifest_items.iter().any(|item| item.path.starts_with("documents/")) {
        return false;
    }
    !dir_has_any_file(&content_root.join("documents"))
}

/// Whether any file (or symlink) sits under `dir` at any depth. A tree of
/// empty folders counts as empty — directories are not sync objects.
fn dir_has_any_file(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if dir_has_any_file(&path) {
                return true;
            }
        } else {
            return true;
        }
    }
    false
}

/// How often to drain the whole manifest instead of just the changes.
///
/// This is the only way a device learns it has LOST access to a directory: the
/// rows stop being returned rather than arriving marked as gone, which an
/// incremental `afterSeq` query cannot distinguish from "nothing changed".
///
/// Half an hour is a deliberate trade. Revocation cannot recall copies that were
/// already taken (see the design's §0), so shortening this window buys very
/// little real protection, while a full drain on every tick would make the
/// manifest query proportional to the whole knowledge base forever.
const RECONCILE_INTERVAL_SECS: u64 = 30 * 60;

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The server refuses this path: the team restricted the directory and this
/// device's actor is not granted it.
///
/// Recorded, not counted. It is not a failure the user can act on and not one
/// that clears by retrying, so it must not land in `stats` — a permanent red
/// count next to a directory somebody deliberately does not have access to is
/// noise, and worse, it hints at the directory's existence.
///
/// Logged at debug for the same reason: `warn` would put a restricted path in
/// the log of a machine whose owner is not supposed to know about it.
fn record_forbidden(state: &mut LocalSyncState, label: &str, path: &str, message: &str) {
    tracing::debug!("[oss_sync] {label} {path}: not accessible; will not retry today");
    state.mark_forbidden(path, message, now_secs());
}

/// The server will not distribute a change under this path.
///
/// Not a stuck retry: the file stays a local edit, and the prefix is held so
/// the next tick does not enqueue it. The panel says why, instead of "retried
/// N times".
fn record_write_denied(state: &mut LocalSyncState, path: &str, prefix: Option<&str>) {
    let key = prefix.filter(|p| !p.is_empty()).unwrap_or(path);
    state.note_write_denied_prefix(key);
    state.push_failures.remove(path);
    tracing::info!(
        "[oss_sync] not uploading {path}: server will not distribute changes under {key}"
    );
}

fn record_item_error(stats: &mut PhaseStats, label: &str, path: &str, status: u16, message: &str) {
    let e = item_error(status, message);
    if is_transient(&e) {
        stats.deferred += 1;
        stats.last_transient = Some(e);
    } else {
        tracing::warn!("[oss_sync] {label} {path} HTTP {status}: {message}");
    }
}

/// One failed item of a batch response, as an error.
fn item_error(status: u16, message: &str) -> SyncError {
    SyncError::Internal(format!("FC item HTTP {status}: {message}"))
}

/// Remember the team's ceiling once. Further calls in the same phase are silent.
fn note_quota(stats: &mut PhaseStats, quota: crate::sync::oss::error::QuotaExceeded) {
    if stats.quota.is_some() {
        return;
    }
    tracing::warn!(
        kind = %quota.kind,
        used = quota.used,
        limit = quota.limit,
        "[oss_sync] team quota exceeded; not retrying the remaining uploads this tick"
    );
    stats.quota = Some(quota);
}

/// A push failure for one path. See [`record_push_errors`].
fn record_push_error(
    stats: &mut PhaseStats,
    state: &mut LocalSyncState,
    label: &str,
    path: &str,
    e: SyncError,
) {
    record_push_errors(stats, state, &format!("{label} {path}"), &[path], e);
}

/// A push failure covering `paths`: a transient one is deferred to the next
/// tick as before; anything else is recorded against each path.
///
/// Recording is the change. This used to stop at `warn!`, so a file the server
/// or OSS kept refusing stayed dirty forever while every tick reported
/// `failed=0` and the panel showed nothing wrong.
fn record_push_errors(
    stats: &mut PhaseStats,
    state: &mut LocalSyncState,
    label: &str,
    paths: &[&str],
    e: SyncError,
) {
    if let SyncError::QuotaExceeded(quota) = e {
        // One team-level fact. Not a per-path failure, and not a warn per file:
        // that is the flood this exists to stop.
        note_quota(stats, quota);
        return;
    }
    if let SyncError::WriteDenied { path_prefix, .. } = &e {
        for path in paths {
            record_write_denied(state, path, path_prefix.as_deref());
        }
        return;
    }
    if let SyncError::PathForbidden(message) = &e {
        for path in paths {
            record_forbidden(state, label, path, message);
        }
        return;
    }
    if is_transient(&e) {
        stats.deferred += paths.len() as u32;
        stats.last_transient = Some(e);
        return;
    }
    tracing::warn!("[oss_sync] {label}: {e}");
    for path in paths {
        state.note_push_failure(path, e.to_string());
    }
}

/// Encrypt a blob for the OSS upload path, compressing (v2) when the gate is on.
/// Read + hash one local file in preparation for upload (no network).
///
/// The bytes go up as they are on disk. Knowledge content used to be wrapped in
/// an AES-GCM envelope keyed by the team secret, which bought nothing — chat
/// messages, skill packages and MCP config all live server-side in the clear —
/// while a secret typed differently by two members meant one of them could
/// never read the other's documents, silently and permanently.
///
/// `cipher_hash` keeps its name: on the wire it is just "the hash of the blob",
/// which for a plaintext blob is the hash of the plaintext.
fn prepare_upload(
    content_root: &str,
    rel_path: &str,
    state: &LocalSyncState,
) -> Result<PreparedUpload, SyncError> {
    let abs_path = Path::new(content_root).join(rel_path);
    let blob = std::fs::read(&abs_path).map_err(|e| SyncError::Io(e.to_string()))?;
    let plain_hash = sha256_hex(&blob);
    let cipher_hash = plain_hash.clone();
    let parent_version = state
        .files
        .get(rel_path)
        .map(|f| f.synced_version)
        .unwrap_or(0);
    let size = blob.len() as u64;
    Ok(PreparedUpload {
        path: rel_path.to_string(),
        plain_hash,
        blob,
        cipher_hash,
        parent_version,
        size,
    })
}

/// Batched PULL: sign N GET URLs in one FC round-trip, then fetch + decrypt +
/// write blobs concurrently straight from OSS. Returns the number pulled.
/// Put everything the last ticks could not apply back at the front of this
/// tick's pull list.
///
/// This is what makes moving the cursor past a bad file safe. The manifest is
/// queried by `afterSeq`, so once the cursor passes a file the server never
/// lists it again — without this list, "skip the file that failed" would mean
/// "lose the file forever". Sorted for a deterministic order, and files this
/// tick's manifest already offers are left to it rather than fetched twice.
fn with_quarantined_retries(items: Vec<PullItem>, state: &LocalSyncState) -> Vec<PullItem> {
    if state.quarantined.is_empty() {
        return items;
    }
    let already_listed: std::collections::HashSet<&str> =
        items.iter().map(|i| i.path.as_str()).collect();
    let mut retries: Vec<PullItem> = state
        .quarantined
        .iter()
        .filter(|(path, _)| !already_listed.contains(path.as_str()))
        .map(|(path, q)| PullItem {
            path: path.clone(),
            cipher_hash: q.cipher_hash.clone(),
            version: q.version,
        })
        .collect();
    retries.sort_by(|a, b| a.path.cmp(&b.path));
    retries.extend(items);
    retries
}

/// Paths the pull loop never writes to this device's disk.
///
/// Three kinds, and why each one is skipped rather than fetched:
///
/// - A retired prefix (`RETIRED_PREFIXES`: `skills/`, `.mcp/`, `_secrets/`,
///   `_meta/`, `_feedback/`) is carried by something other than the file sync
///   now. A team synced before the move still has rows for it, and writing those
///   back to disk would shadow the copy that owns them. Answered before
///   `validate` so the two never have to agree about them.
/// - Conflict copies live under `.conflicts/` and must never be pulled, even if
///   a buggy older client somehow pushed one.
/// - Ignored means "this device does not want this file on disk" — an older
///   client, or one with looser rules, can still have pushed it.
///
/// `apply_revocations` asks the same question for the opposite reason: these
/// paths are absent from the manifest set by design, so reading that absence as
/// lost access would delete them.
fn skipped_by_pull(path: &str, rules: &IgnoreRules) -> bool {
    super::path_validator::is_retired(path)
        || super::conflict::is_under_conflicts_dir(path)
        || rules.is_ignored_with_ancestors(path)
}

/// Drop the pull bookkeeping for every path this device will never pull.
///
/// A [`skipped_by_pull`] path leaves the manifest loop above the branch that
/// applies a tombstone, so nothing there can ever clear a quarantine entry for
/// one. Nor does the entry stop being retried: `with_quarantined_retries` reads
/// `quarantined` directly, and the path it names is missing from this tick's
/// pull items precisely because the loop skipped it — so it is re-fetched every
/// tick, forever, long after the server has forgotten the row.
///
/// In the field that was a `.DS_Store` an older client had pushed into
/// `knowledge/`: three files "cannot sync", thousands of retries each, and no
/// daemon upgrade could clear them, because the branch that clears a quarantine
/// entry never ran for those paths.
///
/// Sweeping `quarantined` is the point of doing it here rather than at the skip.
/// Dropping the entry where the row is skipped would only help a device that has
/// not passed the row yet, and a device is stuck precisely because its cursor
/// has: once past, an incremental manifest never mentions the path again.
fn forget_unpullable(state: &mut LocalSyncState, rules: &IgnoreRules) {
    if state.quarantined.is_empty() {
        return;
    }
    let unpullable: Vec<String> = state
        .quarantined
        .keys()
        .filter(|path| skipped_by_pull(path, rules))
        .cloned()
        .collect();
    if unpullable.is_empty() {
        return;
    }
    for path in &unpullable {
        state.quarantined.remove(path);
        // Nothing else can put one there — `note_known` runs below the skip, and
        // only for `documents/` — but an older daemon's state file can, and a
        // listing this device will never fetch is not worth keeping.
        state.clear_known(path);
    }
    tracing::info!(
        count = unpullable.len(),
        "dropped stuck entries for paths this device does not pull"
    );
}

/// Apply one server tombstone to this device.
///
/// A clean local copy is removed and its entry kept at the tombstone version, so
/// a later re-create CAS-es against it. Skipping an entry that is already
/// `deleted_local` keeps this idempotent and never removes a file re-created
/// locally. A dirty copy stays on disk (user work survives) and is advanced to
/// the tombstone, so its next push resurrects the file instead of sending the
/// stale pre-delete parentVersion, which 409s forever and writes an unbounded
/// stream of conflict sidecars.
///
/// Whatever the local side looked like, the path has nothing left to pull, so
/// its quarantine entry goes too. That includes a path that never landed here
/// at all — no entry in `files` — which is precisely the kind of file a device
/// quarantines: a blob it could not fetch or decrypt. Skipping that case kept
/// the entry forever, because `with_quarantined_retries` re-fetches it every
/// tick while an incremental manifest never lists the path again once the
/// cursor has passed the tombstone. A device already stuck that way heals on
/// its next reconcile, whose complete manifest carries every tombstone.
async fn apply_remote_tombstone(
    content_root: &str,
    abs_path: &Path,
    state: &mut LocalSyncState,
    path: &str,
    version: i32,
) {
    if let Some(ls) = state.files.get(path).cloned() {
        if !ls.dirty && !ls.deleted_local {
            let _ = tokio::fs::remove_file(abs_path).await;
            prune_empty_parents(Path::new(content_root), path).await;
            state.mark_tombstoned(path, version);
        } else if ls.dirty {
            state.advance_dirty_to_tombstone(path, version);
        }
    }
    state.quarantined.remove(path);
    // A listed-but-unfetched entry stops being worth listing.
    state.clear_known(path);
}

/// Where the sync cursor should sit after a pull: at the snapshot the manifest
/// reported, whenever it reported one.
///
/// This used to hold the cursor back whenever ANY file failed to land, so that
/// the next manifest request would list it again. The cost was catastrophic and
/// silent: one undecodable blob — a file encrypted with a key this device does
/// not have — froze the cursor forever, and every document created after it
/// stopped arriving for that member, with no error anywhere (the tick returns
/// `Ok`, and only a `warn!` recorded it).
///
/// The retry now lives in `state.quarantined` instead, which is re-fetched by
/// path on every tick. That keeps the "never lose a file" property — dropping
/// the file outright would lose it, since the manifest is queried by
/// `afterSeq` — without letting one bad file block everyone else's work.
fn next_high_water(current: i64, snapshot_seq: Option<i64>) -> i64 {
    match snapshot_seq {
        Some(seq) => seq,
        None => current,
    }
}

async fn pull_phase(
    content_root: &str,
    key: Option<&[u8; 32]>,
    fc: &FcClient,
    state: &mut LocalSyncState,
    items: Vec<PullItem>,
    progress: &ProgressSink,
) -> u32 {
    if items.is_empty() {
        return 0;
    }
    let team_id = state.team_id.clone();
    let key_copy = key.copied();
    let mut pulled = 0u32;
    let total = items.len() as u32;
    // Counts every file the transfer loop finishes, including the ones that
    // fail: the bar tracks work done, not work that succeeded, or it stalls at
    // 8/10 forever on a partial pull.
    let transferred = Arc::new(AtomicU32::new(0));

    for chunk in items.chunks(MAX_BATCH) {
        let hashes: Vec<String> = chunk.iter().map(|i| i.cipher_hash.clone()).collect();
        let outcomes = match with_batch_retry(|| fc.download_batch(&team_id, &hashes)).await {
            Ok(o) => o,
            Err(SyncError::BatchUnsupported) => {
                // Per-file fallback (pre-batch FC).
                for it in chunk {
                    match download_and_write(
                        content_root,
                        &it.path,
                        &it.cipher_hash,
                        it.version,
                        key,
                        fc,
                        state,
                    )
                    .await
                    {
                        Ok(_) => pulled += 1,
                        Err(e) => {
                            tracing::warn!("[oss_sync] pull {}: {e}", it.path);
                            state.quarantine(&it.path, &it.cipher_hash, it.version, e.to_string());
                        }
                    }
                    progress.report(
                        SyncPhase::Pulling,
                        transferred.fetch_add(1, Ordering::Relaxed) + 1,
                        total,
                    );
                }
                continue;
            }
            Err(e) => {
                tracing::warn!("[oss_sync] download-batch: {e}");
                continue;
            }
        };

        // Collect signed targets, then fetch+decrypt+write concurrently. Downloads
        // never CAS-conflict; a per-item error just skips that file.
        let mut targets: Vec<(String, String, i32, String)> = Vec::new();
        for (it, oc) in chunk.iter().zip(outcomes.into_iter()) {
            match oc {
                BatchItemOutcome::Ok(dl) => targets.push((
                    it.path.clone(),
                    it.cipher_hash.clone(),
                    it.version,
                    dl.download_url,
                )),
                BatchItemOutcome::Conflict { .. } => {}
                // Quarantining would be wrong here: quarantine means "retry
                // every tick", and this blob will not become available by
                // asking again.
                BatchItemOutcome::Forbidden { message } => {
                    record_forbidden(state, "download", &it.path, &message);
                }
                BatchItemOutcome::WriteDenied { .. } => {
                    // Download is a read. A write refusal here is not a reason
                    // to stop fetching a file the caller is allowed to see.
                }
                BatchItemOutcome::Quota(_) => {
                    // A ceiling is an upload refusal. Quarantining the pull
                    // would retry it every tick, which is the flood again.
                }
                BatchItemOutcome::Err { status, message } => {
                    tracing::warn!("[oss_sync] download {} HTTP {status}: {message}", it.path);
                    state.quarantine(
                        &it.path,
                        &it.cipher_hash,
                        it.version,
                        format!("download HTTP {status}: {message}"),
                    );
                }
            }
        }

        let writes: Vec<Result<WriteResult, FailedPull>> = futures::stream::iter(
            targets
                .into_iter()
                .map(|(path, cipher_hash, version, url)| {
                    let transferred = transferred.clone();
                    let team_id = team_id.clone();
                    async move {
                        let _guard = ReportOnDrop {
                            progress,
                            phase: SyncPhase::Pulling,
                            counter: transferred,
                            total,
                        };
                        // Failures carry the path/hash/version so the caller can
                        // quarantine THIS file rather than stalling everyone.
                        let fail = |e: SyncError| FailedPull {
                            path: path.clone(),
                            cipher_hash: cipher_hash.clone(),
                            version,
                            error: e,
                        };
                        let blob = fc.get_blob(&url, &cipher_hash).await.map_err(&fail)?;
                        let plaintext =
                            decode_pulled_blob(blob, key_copy.as_ref()).map_err(&fail)?;
                        let abs = Path::new(content_root).join(&path);
                        // MUST precede create_dir_all / write: inotify can deliver
                        // Local before this task resumes after an await.
                        crate::sync::watch::record_pull_write(&team_id, &path);
                        if let Some(parent) = abs.parent() {
                            tokio::fs::create_dir_all(parent)
                                .await
                                .map_err(|e| fail(SyncError::Io(e.to_string())))?;
                        }
                        tokio::fs::write(&abs, &plaintext)
                            .await
                            .map_err(|e| fail(SyncError::Io(e.to_string())))?;
                        let meta = std::fs::metadata(&abs)
                            .map_err(|e| fail(SyncError::Io(e.to_string())))?;
                        let mtime = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let size = meta.len();
                        let plain_hash = sha256_hex(&plaintext);
                        Ok(WriteResult {
                            path,
                            version,
                            cipher_hash,
                            plain_hash,
                            mtime,
                            size,
                        })
                    }
                }),
        )
        .buffer_unordered(BLOB_CONCURRENCY)
        .collect()
        .await;

        // Apply upserts sequentially (needs &mut state).
        for w in writes {
            match w {
                Ok(w) => {
                    state.upsert(
                        &w.path,
                        w.version,
                        w.cipher_hash,
                        w.plain_hash.clone(),
                        w.plain_hash,
                        w.mtime,
                        w.size,
                    );
                    pulled += 1;
                }
                Err(f) => {
                    tracing::warn!("[oss_sync] pull {}: {}", f.path, f.error);
                    state.quarantine(&f.path, &f.cipher_hash, f.version, f.error.to_string());
                }
            }
        }
    }
    pulled
}

/// Batched PUSH: hash locally → prepare-batch → concurrent blob PUT →
/// complete-batch → per-item apply. Per-file fallback on a pre-batch FC.
async fn push_phase(
    content_root: &str,
    team_id: &str,
    // `key` is only reachable through the conflict path, which pulls the remote
    // version that won — uploads themselves no longer encrypt anything.
    key: Option<&[u8; 32]>,
    fc: &FcClient,
    state: &mut LocalSyncState,
    paths: Vec<String>,
    progress: &ProgressSink,
) -> PhaseStats {
    let mut stats = PhaseStats::default();
    // A recorded failure only means something while this tick is still trying
    // to send the path. Deleted, reverted, ignored or restricted since, nothing
    // will retry it — and a leftover entry would keep a note the user already
    // threw away in the "cannot sync" list.
    state.retain_push_failures(&paths);
    if paths.is_empty() {
        return stats;
    }
    let total = paths.len() as u32;
    // The blob PUT is where a push spends its time, so that is what the bar
    // follows. Items whose blob is already in OSS never PUT and are counted as
    // they are queued for completion instead.
    let uploaded = Arc::new(AtomicU32::new(0));

    for chunk in paths.chunks(MAX_BATCH) {
        // Stage 0: read + hash. An unreadable file is skipped (stays dirty) and
        // recorded.
        let mut prepared: Vec<PreparedUpload> = Vec::new();
        for p in chunk {
            match prepare_upload(content_root, p, state) {
                Ok(pu) => prepared.push(pu),
                Err(e) => record_push_error(&mut stats, state, "prepare", p, e),
            }
        }
        if prepared.is_empty() {
            continue;
        }

        // Stage 1: prepare-batch (session + presigned PUT per item).
        let items: Vec<PrepareBatchItem> = prepared
            .iter()
            .map(|pu| prepare_batch_item_for(&pu.path, pu.parent_version, &pu.cipher_hash, pu.size))
            .collect();

        let prep_outcomes = match with_batch_retry(|| fc.upload_prepare_batch(team_id, &items))
            .await
        {
            Ok(o) => o,
            Err(SyncError::BatchUnsupported) => {
                for p in chunk {
                    apply_push_per_file(content_root, p, team_id, key, fc, state, &mut stats).await;
                    progress.report(
                        SyncPhase::Pushing,
                        uploaded.fetch_add(1, Ordering::Relaxed) + 1,
                        total,
                    );
                    // The first refusal is the team's ceiling. The rest of the
                    // chunk would get the same 422.
                    if stats.quota.is_some() {
                        break;
                    }
                }
                if stats.quota.is_some() {
                    break;
                }
                continue;
            }
            Err(e) => {
                let paths: Vec<&str> = prepared.iter().map(|pu| pu.path.as_str()).collect();
                record_push_errors(&mut stats, state, "prepare-batch", &paths, e);
                if stats.quota.is_some() {
                    break;
                }
                continue;
            }
        };

        // Stage 2: PUT blobs concurrently for items that prepared OK and require
        // upload. Items whose blob already exists in OSS (requires_upload=false)
        // are immediately ready to complete. Prepare never CAS-conflicts.
        struct Ready {
            idx: usize,
            session_id: String,
        }
        let mut ready: Vec<Ready> = Vec::new();
        let mut put_futs = Vec::new();
        for (idx, (pu, oc)) in prepared.iter().zip(prep_outcomes.into_iter()).enumerate() {
            match oc {
                BatchItemOutcome::Ok(pr) => {
                    if pr.requires_upload {
                        match pr.presigned_put {
                            Some(url) => {
                                let blob = pu.blob.clone();
                                let sess = pr.upload_session_id;
                                let uploaded = uploaded.clone();
                                put_futs.push(async move {
                                    let r = fc.put_blob(&url, blob).await;
                                    progress.report(
                                        SyncPhase::Pushing,
                                        uploaded.fetch_add(1, Ordering::Relaxed) + 1,
                                        total,
                                    );
                                    (idx, sess, r)
                                });
                            }
                            None => record_push_error(
                                &mut stats,
                                state,
                                "prepare",
                                &pu.path,
                                SyncError::Internal("requires upload but no presigned URL".into()),
                            ),
                        }
                    } else {
                        ready.push(Ready {
                            idx,
                            session_id: pr.upload_session_id,
                        });
                        progress.report(
                            SyncPhase::Pushing,
                            uploaded.fetch_add(1, Ordering::Relaxed) + 1,
                            total,
                        );
                    }
                }
                BatchItemOutcome::Conflict { .. } => { /* prepare does not CAS */ }
                BatchItemOutcome::Forbidden { message } => {
                    record_forbidden(state, "prepare", &pu.path, &message)
                }
                BatchItemOutcome::WriteDenied { path_prefix, .. } => {
                    record_write_denied(state, &pu.path, path_prefix.as_deref())
                }
                BatchItemOutcome::Quota(quota) => note_quota(&mut stats, quota),
                BatchItemOutcome::Err { status, message } => record_push_error(
                    &mut stats,
                    state,
                    "prepare",
                    &pu.path,
                    item_error(status, &message),
                ),
            }
        }

        let put_results: Vec<(usize, String, Result<(), SyncError>)> =
            futures::stream::iter(put_futs)
                .buffer_unordered(BLOB_CONCURRENCY)
                .collect()
                .await;
        for (idx, sess, r) in put_results {
            match r {
                Ok(()) => ready.push(Ready {
                    idx,
                    session_id: sess,
                }),
                Err(e) => record_push_error(&mut stats, state, "put", &prepared[idx].path, e),
            }
        }

        // Stage 3: complete-batch (CAS) for everything whose blob is in place.
        // A quota refusal still completes the items this batch already accepted
        // (an edit the server charged nothing for). It does not start another
        // prepare.
        if ready.is_empty() {
            if stats.quota.is_some() {
                break;
            }
            continue;
        }
        let session_ids: Vec<String> = ready.iter().map(|r| r.session_id.clone()).collect();
        let node_id = knowledge_created_by_node_id();
        let comp_outcomes = match with_batch_retry(|| {
            fc.upload_complete_batch(team_id, &session_ids, node_id.as_deref())
        })
        .await
        {
            Ok(o) => o,
            Err(SyncError::BatchUnsupported) => {
                // prepare-batch worked but complete-batch 404 — vanishingly
                // unlikely, but degrade per-item rather than lose the uploads.
                for r in &ready {
                    let pu = &prepared[r.idx];
                    match fc
                        .upload_complete(team_id, &r.session_id, node_id.as_deref())
                        .await
                    {
                        Ok(c) => finalize_upload(content_root, pu, c, state, &mut stats),
                        Err(SyncError::Conflict {
                            remote_version,
                            remote_cipher_hash,
                        }) => {
                            handle_push_conflict(
                                content_root,
                                &pu.path,
                                remote_version,
                                remote_cipher_hash,
                                key,
                                fc,
                                state,
                                &mut stats,
                            )
                            .await
                        }
                        Err(e) => record_push_error(&mut stats, state, "complete", &pu.path, e),
                    }
                }
                continue;
            }
            Err(e) => {
                let paths: Vec<&str> = ready
                    .iter()
                    .map(|r| prepared[r.idx].path.as_str())
                    .collect();
                record_push_errors(&mut stats, state, "complete-batch", &paths, e);
                continue;
            }
        };

        for (r, oc) in ready.iter().zip(comp_outcomes.into_iter()) {
            let pu = &prepared[r.idx];
            match oc {
                BatchItemOutcome::Ok(c) => finalize_upload(content_root, pu, c, state, &mut stats),
                BatchItemOutcome::Conflict {
                    remote_version,
                    remote_cipher_hash,
                } => {
                    handle_push_conflict(
                        content_root,
                        &pu.path,
                        remote_version,
                        remote_cipher_hash,
                        key,
                        fc,
                        state,
                        &mut stats,
                    )
                    .await
                }
                // Unreachable in practice — prepare would have refused first —
                // but the arm has to exist and silently dropping it would hide
                // a real change in server behaviour.
                BatchItemOutcome::Forbidden { message } => {
                    record_forbidden(state, "complete", &pu.path, &message)
                }
                BatchItemOutcome::WriteDenied { path_prefix, .. } => {
                    record_write_denied(state, &pu.path, path_prefix.as_deref())
                }
                BatchItemOutcome::Quota(quota) => note_quota(&mut stats, quota),
                BatchItemOutcome::Err { status, message } => record_push_error(
                    &mut stats,
                    state,
                    "complete",
                    &pu.path,
                    item_error(status, &message),
                ),
            }
        }
        if stats.quota.is_some() {
            break;
        }
    }
    stats
}

/// Apply a successful upload-complete to local state (non-dirty), re-statting the
/// file for the current plaintext mtime/size (the basis for dirty detection).
fn finalize_upload(
    content_root: &str,
    pu: &PreparedUpload,
    c: CompleteResult,
    state: &mut LocalSyncState,
    stats: &mut PhaseStats,
) {
    let abs_path = Path::new(content_root).join(&pu.path);
    let (mtime, size) = match std::fs::metadata(&abs_path) {
        Ok(meta) => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            (mtime, meta.len())
        }
        Err(_) => (0, pu.size),
    };
    state.upsert(
        &pu.path,
        c.version,
        c.content_hash,
        pu.plain_hash.clone(),
        pu.plain_hash.clone(),
        mtime,
        size,
    );
    stats.pushed += 1;
}

/// Handle a push CAS conflict: save local content as a sidecar, then pull the
/// remote version that beat us. Mirrors the per-file conflict path.
#[allow(clippy::too_many_arguments)]
async fn handle_push_conflict(
    content_root: &str,
    path: &str,
    remote_version: Option<i32>,
    remote_cipher_hash: Option<String>,
    key: Option<&[u8; 32]>,
    fc: &FcClient,
    state: &mut LocalSyncState,
    stats: &mut PhaseStats,
) {
    let abs_path = Path::new(content_root).join(path);
    // Both sides hold the same bytes — two devices laying down the new-team
    // documents template at once, or two teammates making the same edit. Nothing
    // was overwritten, so there is nothing to reconcile: adopt the remote
    // version instead of leaving a conflict copy of identical text on disk.
    let same_content = remote_cipher_hash.as_deref().is_some_and(|hash| {
        std::fs::read(&abs_path).map(|bytes| sha256_hex(&bytes) == hash).unwrap_or(false)
    });
    if same_content {
        if let Some(hash) = remote_cipher_hash {
            let version = remote_version.unwrap_or(0);
            let _ = download_and_write(content_root, path, &hash, version, key, fc, state).await;
        }
        return;
    }
    stats.conflicts += 1;
    tracing::warn!("[oss_sync] push conflict {path}: remote_version={remote_version:?}");
    if let Ok(local_bytes) = std::fs::read(&abs_path) {
        let local_cipher_hash = state
            .files
            .get(path)
            .map(|f| f.synced_cipher_hash.as_str())
            .unwrap_or("unknown");
        let _ = write_conflict_sidecar(
            Path::new(content_root),
            path,
            &local_bytes,
            local_cipher_hash,
        )
        .await;
    }
    if let Some(hash) = remote_cipher_hash {
        let version = remote_version.unwrap_or(0);
        let _ = download_and_write(content_root, path, &hash, version, key, fc, state).await;
    }
}

/// Per-file PUSH fallback (pre-batch FC): one prepare/put/complete per file with
/// in-call transient retry, identical to the pre-batch engine behavior.
async fn apply_push_per_file(
    content_root: &str,
    path: &str,
    team_id: &str,
    key: Option<&[u8; 32]>,
    fc: &FcClient,
    state: &mut LocalSyncState,
    stats: &mut PhaseStats,
) {
    match upload_one_retrying(content_root, path, team_id, fc, state).await {
        Ok(_) => stats.pushed += 1,
        Err(SyncError::Conflict {
            remote_version,
            remote_cipher_hash,
        }) => {
            handle_push_conflict(
                content_root,
                path,
                remote_version,
                remote_cipher_hash,
                key,
                fc,
                state,
                stats,
            )
            .await
        }
        Err(e) => record_push_error(stats, state, "push", path, e),
    }
}

/// Batched DELETE: tombstone N locally-deleted files in one FC round-trip.
/// Per-file fallback on a pre-batch FC.
/// After removing a synced file, prune now-empty parent directories so a folder
/// deletion on one device does not leave empty directory shells on the pulling
/// device. Directories are not first-class sync objects (the scanner tracks
/// regular files only), so a deleted folder is just N deleted files — without
/// this the empty parent lingers and the folder browser still lists it.
///
/// Walks up from the file's parent, `remove_dir`-ing each directory that has
/// become empty, and stops at the first non-empty directory, at `content_root`,
/// or at the `ALLOWED_PREFIXES` root (which must never be removed). Best-effort:
/// any error (non-empty dir, permissions, race) simply halts the walk.
async fn prune_empty_parents(content_root: &Path, rel_path: &str) {
    // The prefix root segment (e.g. "skills") must be preserved — never remove it.
    let prefix_root = match ALLOWED_PREFIXES
        .iter()
        .find(|p| rel_path.starts_with(**p))
        .map(|p| p.trim_end_matches('/'))
    {
        Some(r) => r,
        None => return,
    };

    let mut cur = Path::new(rel_path).parent();
    while let Some(rel_dir) = cur {
        let rel_dir_str = rel_dir.to_string_lossy();
        // Stop at the workspace root or the (preserved) prefix root.
        if rel_dir_str.is_empty() || rel_dir == Path::new(prefix_root) {
            break;
        }
        let abs_dir = content_root.join(rel_dir);
        // `remove_dir` only succeeds on an empty directory; a non-empty dir (or
        // any other error) ends the walk.
        if tokio::fs::remove_dir(&abs_dir).await.is_err() {
            break;
        }
        cur = rel_dir.parent();
    }
}

async fn delete_phase(
    content_root: &str,
    team_id: &str,
    fc: &FcClient,
    state: &mut LocalSyncState,
    dels: Vec<(String, i32)>,
) -> PhaseStats {
    let mut stats = PhaseStats::default();
    if dels.is_empty() {
        return stats;
    }

    for chunk in dels.chunks(MAX_BATCH) {
        let items: Vec<DeleteBatchItem> = chunk
            .iter()
            .map(|(p, v)| delete_batch_item_for(p, *v))
            .collect();
        let node_id = knowledge_created_by_node_id();

        let outcomes =
            match with_batch_retry(|| fc.delete_batch(team_id, &items, node_id.as_deref())).await {
                Ok(o) => o,
                Err(SyncError::BatchUnsupported) => {
                    for (p, v) in chunk {
                        match delete_file_retrying(fc, team_id, p, *v).await {
                            Ok(version) => {
                                state.mark_tombstoned(p, version);
                                prune_empty_parents(Path::new(content_root), p).await;
                                stats.pushed += 1;
                            }
                            Err(SyncError::Conflict { .. }) => stats.conflicts += 1,
                            Err(SyncError::WriteDenied { path_prefix, .. }) => {
                                record_write_denied(state, p, path_prefix.as_deref());
                            }
                            Err(SyncError::PathForbidden(message)) => {
                                record_forbidden(state, "delete", p, &message);
                            }
                            Err(SyncError::QuotaExceeded(quota)) => note_quota(&mut stats, quota),
                            Err(e) => {
                                if is_transient(&e) {
                                    stats.deferred += 1;
                                    stats.last_transient = Some(e);
                                } else {
                                    tracing::warn!("[oss_sync] delete {p}: {e}");
                                }
                            }
                        }
                    }
                    continue;
                }
                Err(e) => {
                    if let SyncError::QuotaExceeded(quota) = e {
                        note_quota(&mut stats, quota);
                    } else if is_transient(&e) {
                        stats.deferred += chunk.len() as u32;
                        stats.last_transient = Some(e);
                    } else {
                        tracing::warn!("[oss_sync] delete-batch: {e}");
                    }
                    continue;
                }
            };

        for ((p, _v), oc) in chunk.iter().zip(outcomes.into_iter()) {
            match oc {
                BatchItemOutcome::Ok(r) => {
                    state.mark_tombstoned(p, r.version);
                    prune_empty_parents(Path::new(content_root), p).await;
                    stats.pushed += 1;
                }
                // Remote advanced since our last sync; leave the entry so the next
                // pull reconciles rather than deleting a file someone else changed.
                BatchItemOutcome::Conflict { .. } => stats.conflicts += 1,
                BatchItemOutcome::Forbidden { message } => {
                    record_forbidden(state, "delete", p, &message)
                }
                BatchItemOutcome::WriteDenied { path_prefix, .. } => {
                    record_write_denied(state, p, path_prefix.as_deref())
                }
                BatchItemOutcome::Quota(quota) => note_quota(&mut stats, quota),
                BatchItemOutcome::Err { status, message } => {
                    record_item_error(&mut stats, "delete", p, status, &message)
                }
            }
        }
    }
    stats
}

/// Download a remote blob, decode it (envelope or plaintext), write it to disk,
/// and update state to non-dirty.
pub async fn download_and_write(
    content_root: &str,
    rel_path: &str,
    remote_cipher_hash: &str,
    version: i32,
    key: Option<&[u8; 32]>,
    fc: &FcClient,
    state: &mut LocalSyncState,
) -> Result<(), SyncError> {
    let team_id = state.team_id.clone();
    let dl = fc.download(&team_id, remote_cipher_hash).await?;
    let blob = fc.get_blob(&dl.download_url, remote_cipher_hash).await?;

    let plaintext = decode_pulled_blob(blob, key)?;
    let plain_hash = sha256_hex(&plaintext);

    let abs_path = Path::new(content_root).join(rel_path);
    // MUST precede create_dir_all / write: inotify can deliver Local before
    // this task resumes after an await.
    crate::sync::watch::record_pull_write(&team_id, rel_path);
    if let Some(parent) = abs_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| SyncError::Io(e.to_string()))?;
    }
    tokio::fs::write(&abs_path, &plaintext)
        .await
        .map_err(|e| SyncError::Io(e.to_string()))?;

    let meta = std::fs::metadata(&abs_path).map_err(SyncError::from)?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = meta.len();

    // Spec §4.3 fix #11: update state to non-dirty after overwrite.
    state.upsert(
        rel_path,
        version,
        remote_cipher_hash.to_string(),
        plain_hash.clone(),
        plain_hash,
        mtime,
        size,
    );

    Ok(())
}

/// Upload one dirty local file, as-is.
async fn upload_one(
    content_root: &str,
    rel_path: &str,
    team_id: &str,
    fc: &FcClient,
    state: &mut LocalSyncState,
) -> Result<(), SyncError> {
    let abs_path = Path::new(content_root).join(rel_path);
    let blob = tokio::fs::read(&abs_path)
        .await
        .map_err(|e| SyncError::Io(e.to_string()))?;
    let plain_hash = sha256_hex(&blob);
    let remote_cipher_hash = plain_hash.clone();

    let parent_version = state
        .files
        .get(rel_path)
        .map(|f| f.synced_version)
        .unwrap_or(0);

    let prepare = fc
        .upload_prepare(
            team_id,
            rel_path,
            parent_version,
            &remote_cipher_hash,
            blob.len() as u64,
            knowledge_created_by_node_id().as_deref(),
        )
        .await?;

    if prepare.requires_upload {
        if let Some(url) = &prepare.presigned_put {
            fc.put_blob(url, blob).await?;
        }
    }

    let complete = fc
        .upload_complete(
            team_id,
            &prepare.upload_session_id,
            knowledge_created_by_node_id().as_deref(),
        )
        .await?;

    let meta = std::fs::metadata(&abs_path).map_err(SyncError::from)?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = meta.len();

    state.upsert(
        rel_path,
        complete.version,
        complete.content_hash,
        plain_hash.clone(),
        plain_hash,
        mtime,
        size,
    );

    Ok(())
}

/// Treat FC rate-limiting (HTTP 429) and transient unavailability (503 / timeout)
/// as retryable. These surface as SyncError::Internal/Network carrying the HTTP text.
fn is_transient(e: &SyncError) -> bool {
    // Before the substring check. A byte count of 5030 contains "503", and
    // classifying that as "try again immediately" is how one quota refusal
    // became a deferred network error on top of the per-file warns.
    if matches!(e, SyncError::QuotaExceeded(_)) {
        return false;
    }
    let m = e.to_string().to_ascii_lowercase();
    m.contains("429")
        || m.contains("too many requests")
        || m.contains("503")
        || m.contains("temporarily")
        || m.contains("timed out")
        || m.contains("timeout")
}

const MAX_TRANSIENT_RETRIES: u32 = 5;

/// Exponential backoff: ~0.8s, 1.6s, 3.2s, 6.4s, 12s.
async fn backoff_sleep(attempt: u32) {
    let ms = (800u64 << attempt.min(4)).min(12_000);
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
}

/// `upload_one` with in-call retry on transient (rate-limit) errors, so a 429 does
/// not silently drop the change. Non-transient errors and Conflict return immediately.
async fn upload_one_retrying(
    content_root: &str,
    rel_path: &str,
    team_id: &str,
    fc: &FcClient,
    state: &mut LocalSyncState,
) -> Result<(), SyncError> {
    let mut attempt = 0u32;
    loop {
        match upload_one(content_root, rel_path, team_id, fc, state).await {
            Err(e) if is_transient(&e) && attempt < MAX_TRANSIENT_RETRIES => {
                attempt += 1;
                backoff_sleep(attempt).await;
            }
            other => return other,
        }
    }
}

/// `fc.delete_file` with in-call retry on transient (rate-limit) errors.
async fn delete_file_retrying(
    fc: &FcClient,
    team_id: &str,
    path: &str,
    parent_version: i32,
) -> Result<i32, SyncError> {
    let mut attempt = 0u32;
    loop {
        match fc
            .delete_file(
                team_id,
                path,
                parent_version,
                knowledge_created_by_node_id().as_deref(),
            )
            .await
        {
            Err(e) if is_transient(&e) && attempt < MAX_TRANSIENT_RETRIES => {
                attempt += 1;
                backoff_sleep(attempt).await;
            }
            other => return other,
        }
    }
}

/// Refresh ONLY the `dirty` flag of existing state entries from the working tree.
/// Used before PULL so conflict/deletion checks see current dirtiness. Deliberately
/// does NOT touch mtime/size (the last-synced baseline the PUSH scan depends on).
fn refresh_dirty(state: &mut LocalSyncState, content_root: &str, rules: &IgnoreRules) {
    let scan = scan_workspace_with(content_root, state, rules);
    for scanned in &scan {
        if let Some(fs) = state.files.get_mut(&scanned.rel_path) {
            fs.dirty = scanned.dirty;
        }
    }
}

/// Scan the working tree and apply current mtime/size/hash/dirty back into the
/// state entries that already exist; returns the scan so callers can also use it
/// for new-file and deletion detection. Used by PUSH (runs once per tick).
fn apply_scan(
    state: &mut LocalSyncState,
    content_root: &str,
    rules: &IgnoreRules,
) -> Vec<ScannedFile> {
    let scan = scan_workspace_with(content_root, state, rules);
    for scanned in &scan {
        if let Some(fs) = state.files.get_mut(&scanned.rel_path) {
            fs.mtime = scanned.mtime;
            fs.size = scanned.size;
            fs.local_plain_hash = scanned.local_plain_hash.clone();
            fs.dirty = scanned.dirty;
        }
    }
    scan
}

/// What a push should actually send, and what it is holding back.
struct PushPlan {
    to_push: Vec<String>,
    oversize: Vec<String>,
    blocked_new_files: Option<u32>,
}

/// Apply the two name-blind guards to the push candidates.
///
/// The ignore rules stop what somebody thought to name. These stop what nobody
/// did — a build tool no one here has heard of, a 4 GB screen recording with a
/// perfectly ordinary filename. That is why they count and measure rather than
/// match.
///
/// Split out of the tick so it can be tested without an FC client: this is the
/// last thing standing between "somebody dropped a repo in the notes folder"
/// and an object store with single-digit GB free.
fn plan_push(
    dirty_paths: Vec<String>,
    mut extra_dirty: Vec<String>,
    mut readd_paths: Vec<String>,
    sizes: &std::collections::HashMap<&str, u64>,
    allow_bulk_add: bool,
) -> PushPlan {
    // Counted before anything is filtered out, so the number the user is asked
    // about is the number of files they actually created.
    let new_file_count = extra_dirty.len();
    if !allow_bulk_add && new_file_count > MAX_NEW_FILES_PER_TICK {
        // Nothing goes up — not even edits to documents that were already
        // there. This tick is a question, not a partial upload: half a source
        // tree in the team's cloud is worse than none of it, and the user
        // should make one decision rather than watch an upload they never
        // asked for get most of the way through.
        return PushPlan {
            to_push: Vec::new(),
            oversize: Vec::new(),
            blocked_new_files: Some(new_file_count as u32),
        };
    }

    let mut to_push = {
        let mut v = dirty_paths;
        v.append(&mut extra_dirty);
        v.append(&mut readd_paths);
        v.sort();
        v.dedup();
        v
    };

    // One file too large to carry does not stop the notes around it: drop it
    // from this push and report it. A path with no recorded size (gone since
    // the scan) stays in — the push path already handles a missing file, and
    // guessing here would drop a document on a race.
    let mut oversize: Vec<String> = Vec::new();
    to_push.retain(|path| {
        let too_big = sizes
            .get(path.as_str())
            .is_some_and(|&n| n > MAX_FILE_BYTES);
        if too_big {
            oversize.push(path.clone());
        }
        !too_big
    });

    PushPlan {
        to_push,
        oversize,
        blocked_new_files: None,
    }
}

/// Paths previously synced (`synced_version > 0`) but absent from the current
/// scan → deleted locally, needing a server-side tombstone. Sorted for determinism.
///
/// **Ignored paths are excluded, and that exclusion is load-bearing.** Becoming
/// ignored also makes a file vanish from the scan, which is indistinguishable
/// here from being deleted. Without this filter, the first tick after any new
/// ignore rule lands would tombstone every file the rule now covers and delete
/// them off every teammate's disk — a client-side change silently destroying
/// server-side data. Ignoring means "stop managing", never "delete": the state
/// entries stay put, so relaxing the rule later lets the files resume syncing.
/// Hold back a tombstone batch that is too large to send unasked.
///
/// All or nothing, matching the add-side guard and for a sharper reason: a
/// tombstone is applied on every member's machine, so a partially sent mass
/// deletion loses files for everyone AND makes the cause harder to find than if
/// nothing had gone at all.
/// Fetch specific listed-but-unfetched paths, on the user's say-so.
///
/// Goes through the ordinary `pull_phase`, so the ACL check, the blob
/// reachability test and every quota apply unchanged. That reuse is the point:
/// **"not downloaded" is not "not permitted"**. A path the caller has no access
/// to never reaches the manifest at all, so it is not in `known` either — the
/// two states are different and must stay so, in the engine and in the UI.
///
/// Returns how many landed. Paths that are unknown, or already on disk, are
/// skipped rather than treated as errors: a second click on something that just
/// arrived is not a failure.
pub async fn fetch_known(
    content_root: &str,
    team_id: &str,
    secret: Option<&str>,
    fc: &FcClient,
    paths: &[String],
    progress: &ProgressSink,
) -> Result<u32, SyncError> {
    let key = match secret {
        Some(secret) => Some(
            crate::team_shared_env::derive_key(secret)
                .map_err(|e| SyncError::Crypto(e.to_string()))?,
        ),
        None => None,
    };
    let mut state = LocalSyncState::load_at(team_id).map_err(SyncError::State)?;

    let items: Vec<PullItem> = paths
        .iter()
        .filter_map(|path| {
            let known = state.known.get(path)?;
            Some(PullItem {
                path: path.clone(),
                cipher_hash: known.cipher_hash.clone(),
                version: known.version,
            })
        })
        .collect();
    if items.is_empty() {
        return Ok(0);
    }

    progress.report(SyncPhase::Pulling, 0, items.len() as u32);
    let fetched_paths: Vec<String> = items.iter().map(|i| i.path.clone()).collect();
    let pulled = pull_phase(content_root, key.as_ref(), fc, &mut state, items, progress).await;

    // Only the ones that actually landed stop being merely listed. `pull_phase`
    // writes `files` for what it wrote to disk, so this reads the result rather
    // than assuming success.
    for path in fetched_paths {
        if state.files.contains_key(&path) {
            state.clear_known(&path);
        }
    }
    state.save_at(team_id).map_err(SyncError::State)?;
    Ok(pulled)
}

/// Give back the disk a documents file occupies, keeping it listed.
///
/// # Three refusals, none of them configurable
///
/// * **Never `knowledge/`.** It is held eagerly by design; releasing it would
///   extend laziness to a root nobody agreed to.
/// * **Never a file with unpushed edits.** That throws away something the user
///   wrote, which no amount of disk pressure justifies.
/// * **Never through the tombstone path.** This deliberately does not touch
///   `locally_deleted_paths` or emit a `delete_batch`: releasing local disk must
///   not delete the file for every other member. That is also why it does not
///   simply remove the file and let the next scan notice.
///
/// Returns the paths actually released, so the caller can report what it
/// refused rather than claiming success for all of them.
pub async fn release_local(
    content_root: &str,
    team_id: &str,
    paths: &[String],
) -> Result<Vec<String>, SyncError> {
    let mut state = LocalSyncState::load_at(team_id).map_err(SyncError::State)?;
    let mut released = Vec::new();

    for path in paths {
        if !is_lazy_path(path) {
            tracing::warn!(team_id, path, "refusing to release: not a documents path");
            continue;
        }
        if !state.release_local(path) {
            // Either not held, or holding edits that were never pushed.
            tracing::info!(team_id, path, "not released: absent or locally modified");
            continue;
        }
        let abs = Path::new(content_root).join(path);
        if let Err(e) = tokio::fs::remove_file(&abs).await {
            tracing::warn!(
                team_id,
                path,
                "release: removing the local copy failed: {e}"
            );
        }
        prune_empty_parents(Path::new(content_root), path).await;
        released.push(path.clone());
    }

    state.save_at(team_id).map_err(SyncError::State)?;
    Ok(released)
}

/// Whether this path is fetched on demand rather than eagerly.
///
/// `documents/` only. `knowledge/` stays eager on purpose: its worth is that
/// every member holds the same copy, and fetching it lazily would make agents
/// and search answer differently for different people — which
/// docs/specs/2026-09-01-lazy-documents-design.md accepts for documents as a
/// trade and rejects for knowledge as self-defeating.
fn is_lazy_path(path: &str) -> bool {
    path.starts_with("documents/")
}

fn apply_delete_guard(
    dels: Vec<(String, i32)>,
    allow_bulk_delete: bool,
) -> (Vec<(String, i32)>, Option<u32>) {
    if !allow_bulk_delete && dels.len() > MAX_DELETES_PER_TICK {
        let count = dels.len() as u32;
        return (Vec::new(), Some(count));
    }
    (dels, None)
}

fn locally_deleted_paths(
    state: &LocalSyncState,
    scan: &[ScannedFile],
    rules: &IgnoreRules,
) -> Vec<(String, i32)> {
    let present: std::collections::HashSet<&str> =
        scan.iter().map(|s| s.rel_path.as_str()).collect();
    let mut out: Vec<(String, i32)> = state
        .files
        .iter()
        .filter(|(p, f)| {
            !f.deleted_local
                && f.synced_version > 0
                && !present.contains(p.as_str())
                && !rules.is_ignored_with_ancestors(p)
        })
        .map(|(p, f)| (p.clone(), f.synced_version))
        .collect();
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::oss::state::FileState;

    /// A transfer that fails leaves through `?` part-way down the future. The
    /// guard is what still counts it — without that a pull where two of ten
    /// files 404 would sit at 8/10 and read as hung rather than finished.
    #[test]
    fn a_pulled_blob_is_decoded_as_plaintext_or_envelope() {
        let key = [7u8; 32];

        // What every new write looks like: no envelope, no key needed.
        let plain = b"# note\n\njust text".to_vec();
        assert_eq!(
            decode_pulled_blob(plain.clone(), None).unwrap(),
            plain,
            "plaintext must pass through untouched, with or without a key"
        );
        assert_eq!(
            decode_pulled_blob(plain.clone(), Some(&key)).unwrap(),
            plain
        );

        // What is already in object storage: an envelope, readable with the key.
        let envelope = crate::sync::oss::crypto::encrypt_blob(&plain, &key).unwrap();
        assert_eq!(
            decode_pulled_blob(envelope.clone(), Some(&key)).unwrap(),
            plain
        );

        // The case that froze whole teams: an envelope this device cannot open.
        // It has to be an error so the file is quarantined and RETRIED, not
        // written to disk as ciphertext.
        assert!(decode_pulled_blob(envelope.clone(), None).is_err());
        assert!(decode_pulled_blob(envelope, Some(&[1u8; 32])).is_err());
    }

    #[test]
    fn a_failed_transfer_still_advances_the_bar() {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = {
            let seen = seen.clone();
            ProgressSink::new(move |p| seen.lock().unwrap().push(p))
        };
        let counter = Arc::new(AtomicU32::new(0));

        for _ in 0..3 {
            let _guard = ReportOnDrop {
                progress: &sink,
                phase: SyncPhase::Pulling,
                counter: counter.clone(),
                total: 3,
            };
            // The body is irrelevant — success or `?`, the drop is what reports.
        }

        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[2].done, 3);
        assert_eq!(seen[2].total, 3);
        assert_eq!(seen[2].phase, SyncPhase::Pulling);
    }
    use std::collections::HashMap;

    fn empty_state() -> LocalSyncState {
        LocalSyncState {
            quarantined: Default::default(),
            forbidden: Default::default(),
            known: Default::default(),
            push_failures: Default::default(),
            write_denied_prefixes: Vec::new(),
            quota_block: None,
            documents_template_seeded: false,
            last_reconcile_at: 0,
            schema_version: 1,
            team_id: "t".into(),
            last_server_seq: 0,
            last_sync_at: String::new(),
            files: HashMap::new(),
        }
    }

    fn synced_file(version: i32) -> FileState {
        FileState {
            synced_version: version,
            synced_cipher_hash: "c".into(),
            synced_plain_hash: "p".into(),
            local_plain_hash: "p".into(),
            mtime: 1,
            size: 1,
            dirty: false,
            deleted_local: false,
        }
    }

    fn scanned(path: &str) -> ScannedFile {
        ScannedFile {
            rel_path: path.into(),
            mtime: 1,
            size: 1,
            local_plain_hash: "p".into(),
            dirty: false,
        }
    }

    fn sizes_of(pairs: &[(&'static str, u64)]) -> std::collections::HashMap<&'static str, u64> {
        pairs.iter().copied().collect()
    }

    // ── new-team documents template ───────────────────────────────────────

    fn manifest_item(path: &str, deleted: bool) -> ManifestItem {
        ManifestItem {
            path: path.into(),
            version: 1,
            content_hash: None,
            size: None,
            deleted,
            change_seq: 1,
            updated_at: None,
        }
    }

    /// A plain `documents/` root with no files in it: the state a brand-new
    /// team's first tick sees.
    fn blank_team_root() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("documents")).unwrap();
        dir
    }

    #[test]
    fn a_brand_new_team_gets_the_documents_template() {
        let dir = blank_team_root();
        let state = empty_state();
        assert!(should_seed_documents_template(&state, 0, &[], dir.path()));
    }

    #[test]
    fn an_incremental_page_never_counts_as_a_blank_team() {
        // Without a full drain we cannot tell "no documents" from "no documents
        // changed", and seeding on the latter would put the template on old
        // teams.
        let dir = blank_team_root();
        let state = empty_state();
        assert!(!should_seed_documents_template(&state, 12, &[], dir.path()));
    }

    #[test]
    fn a_team_with_any_documents_history_is_left_alone() {
        let dir = blank_team_root();
        let state = empty_state();

        // Live row.
        let live = vec![manifest_item("documents/00_入口与规则/AGENTS.md", false)];
        assert!(!should_seed_documents_template(&state, 0, &live, dir.path()));

        // Tombstone only: the team deleted its documents on purpose and must
        // not have the template put back.
        let gone = vec![manifest_item("documents/00_入口与规则/AGENTS.md", true)];
        assert!(!should_seed_documents_template(&state, 0, &gone, dir.path()));
    }

    #[test]
    fn knowledge_rows_do_not_count_as_documents() {
        // A team whose Wiki exists but has never had a documents file is still
        // a team with no documents; the template is about `documents/` only.
        let dir = blank_team_root();
        let state = empty_state();
        let items = vec![manifest_item("knowledge/wiki/index.md", false)];
        assert!(should_seed_documents_template(&state, 0, &items, dir.path()));
    }

    #[test]
    fn local_files_before_the_first_sync_win_over_the_template() {
        let dir = blank_team_root();
        let state = empty_state();
        std::fs::create_dir_all(dir.path().join("documents/已有资料")).unwrap();
        std::fs::write(dir.path().join("documents/已有资料/制度.md"), "old\n").unwrap();
        assert!(!should_seed_documents_template(&state, 0, &[], dir.path()));
    }

    #[test]
    fn empty_folders_alone_do_not_block_the_template() {
        let dir = blank_team_root();
        std::fs::create_dir_all(dir.path().join("documents/空目录")).unwrap();
        let state = empty_state();
        assert!(should_seed_documents_template(&state, 0, &[], dir.path()));
    }

    #[test]
    fn the_template_is_seeded_once_per_device() {
        let dir = blank_team_root();
        let mut state = empty_state();
        state.documents_template_seeded = true;
        assert!(!should_seed_documents_template(&state, 0, &[], dir.path()));
    }

    // ── revocation cleanup ────────────────────────────────────────────────
    //
    // The assertion that matters most in this file is
    // `apply_revocations_drops_the_state_entry_so_it_can_never_tombstone`.
    // If that regresses, one member losing access deletes the directory off
    // every teammate who still has it.

    fn revocation_fixture() -> (tempfile::TempDir, LocalSyncState) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge/hr")).unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge/open")).unwrap();
        std::fs::write(dir.path().join("knowledge/hr/salary.md"), b"secret\n").unwrap();
        std::fs::write(dir.path().join("knowledge/open/notes.md"), b"public\n").unwrap();

        let mut state = empty_state();
        state
            .files
            .insert("knowledge/hr/salary.md".into(), synced_file(1));
        state
            .files
            .insert("knowledge/open/notes.md".into(), synced_file(1));
        (dir, state)
    }

    #[test]
    fn apply_revocations_removes_only_what_the_manifest_no_longer_offers() {
        let (dir, mut state) = revocation_fixture();
        let root = dir.path().to_str().unwrap();
        let rules = IgnoreRules::load(dir.path());

        let visible: std::collections::HashSet<String> = ["knowledge/open/notes.md".to_string()]
            .into_iter()
            .collect();
        let revoked = apply_revocations(root, &mut state, &visible, &rules);

        assert_eq!(revoked, vec!["knowledge/hr/salary.md".to_string()]);
        assert!(!dir.path().join("knowledge/hr/salary.md").exists());
        assert!(
            dir.path().join("knowledge/open/notes.md").exists(),
            "a path still in the manifest must be untouched"
        );
    }

    #[test]
    fn apply_revocations_drops_the_state_entry_so_it_can_never_tombstone() {
        let (dir, mut state) = revocation_fixture();
        let root = dir.path().to_str().unwrap();
        let rules = IgnoreRules::load(dir.path());

        let visible: std::collections::HashSet<String> = ["knowledge/open/notes.md".to_string()]
            .into_iter()
            .collect();
        apply_revocations(root, &mut state, &visible, &rules);

        assert!(
            !state.files.contains_key("knowledge/hr/salary.md"),
            "the entry must be gone, not tombstoned"
        );

        // The real proof: the very next push must not offer a delete for it.
        // With the entry still present this returns the path and the tombstone
        // goes out to the whole team.
        let scan: Vec<ScannedFile> = vec![scanned("knowledge/open/notes.md")];
        let tombstones = locally_deleted_paths(&state, &scan, &rules);
        assert!(
            tombstones.is_empty(),
            "revoked files must never be broadcast as deletions: {tombstones:?}"
        );
    }

    #[test]
    fn apply_revocations_marks_the_path_forbidden_so_push_skips_it() {
        let (dir, mut state) = revocation_fixture();
        let root = dir.path().to_str().unwrap();
        let rules = IgnoreRules::load(dir.path());

        let visible: std::collections::HashSet<String> = ["knowledge/open/notes.md".to_string()]
            .into_iter()
            .collect();
        apply_revocations(root, &mut state, &visible, &rules);

        assert!(state.is_forbidden_now("knowledge/hr/salary.md", now_secs()));
    }

    #[test]
    fn apply_revocations_leaves_never_synced_and_ignored_paths_alone() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        std::fs::write(dir.path().join("knowledge/pending.md"), b"x").unwrap();
        let root = dir.path().to_str().unwrap();
        let rules = IgnoreRules::load(dir.path());

        let mut state = empty_state();
        // Never synced: nothing was ever distributed, so nothing to revoke.
        state
            .files
            .insert("knowledge/pending.md".into(), synced_file(0));

        let revoked = apply_revocations(root, &mut state, &Default::default(), &rules);
        assert!(revoked.is_empty());
        assert!(dir.path().join("knowledge/pending.md").exists());
    }

    #[test]
    fn forbidden_expires_so_a_later_grant_heals_without_a_notification() {
        let mut state = empty_state();
        state.mark_forbidden("knowledge/hr/a.md", "nope", 1_000);
        assert!(state.is_forbidden_now("knowledge/hr/a.md", 1_000));
        assert!(state.is_forbidden_now(
            "knowledge/hr/a.md",
            1_000 + crate::sync::oss::state::FORBIDDEN_RETRY_SECS - 1
        ));
        assert!(
            !state.is_forbidden_now(
                "knowledge/hr/a.md",
                1_000 + crate::sync::oss::state::FORBIDDEN_RETRY_SECS
            ),
            "the entry must expire, or a grant could never take effect"
        );
    }

    #[test]
    fn marking_forbidden_clears_dirty_so_it_leaves_the_pending_set() {
        let mut state = empty_state();
        let mut f = synced_file(1);
        f.dirty = true;
        state.files.insert("knowledge/hr/a.md".into(), f);

        state.mark_forbidden("knowledge/hr/a.md", "nope", 1_000);
        assert!(
            !state.files.get("knowledge/hr/a.md").unwrap().dirty,
            "a file we may never upload is not pending upload"
        );
    }

    // ── lazy documents ────────────────────────────────────────────────────
    //
    // `release_leaves_no_tombstone_candidates` is the one that matters. Giving
    // back local disk must never look like a deletion, or freeing space on one
    // machine removes the file from everyone's.

    #[test]
    fn release_leaves_no_tombstone_candidates() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("documents")).unwrap();
        std::fs::write(dir.path().join("documents/a.pdf"), b"x").unwrap();
        let rules = IgnoreRules::load(dir.path());

        let mut state = empty_state();
        state.files.insert("documents/a.pdf".into(), synced_file(3));

        assert!(state.release_local("documents/a.pdf"));

        // The scan no longer sees the file — which is exactly the shape of a
        // local deletion. It must not be read as one.
        let tombstones = locally_deleted_paths(&state, &[], &rules);
        assert!(
            tombstones.is_empty(),
            "releasing local disk must never broadcast a deletion: {tombstones:?}"
        );
        assert!(state.is_known_only("documents/a.pdf"), "it stays listed");
    }

    #[test]
    fn release_refuses_a_file_with_unpushed_edits() {
        let mut state = empty_state();
        let mut f = synced_file(1);
        f.dirty = true;
        state.files.insert("documents/draft.md".into(), f);

        assert!(
            !state.release_local("documents/draft.md"),
            "releasing would throw away something the user wrote"
        );
        assert!(state.files.contains_key("documents/draft.md"));
    }

    #[test]
    fn only_documents_are_lazy() {
        assert!(is_lazy_path("documents/hr/a.pdf"));
        assert!(!is_lazy_path("knowledge/notes/a.md"));
        // A sibling that merely starts with the same letters is not the root.
        assert!(!is_lazy_path("documents-archive/a.pdf"));
    }

    #[test]
    fn a_listed_file_never_enters_the_materialized_map() {
        let mut state = empty_state();
        state.note_known("documents/big.zip", 2, "abc", 4096);

        assert!(state.is_known_only("documents/big.zip"));
        assert!(
            !state.files.contains_key("documents/big.zip"),
            "a listed file in `files` would become a tombstone candidate"
        );
        // And it never overwrites a real entry.
        state
            .files
            .insert("documents/big.zip".into(), synced_file(2));
        state.note_known("documents/big.zip", 3, "def", 4096);
        assert!(!state.is_known_only("documents/big.zip"));
    }

    // ── the delete-side guard ─────────────────────────────────────────────
    //
    // `locally_deleted_paths` cannot tell a deletion from a scan that came back
    // short. These pin the arithmetic the guard applies to its result; the
    // all-or-nothing decision itself lives in `tick` and is asserted through
    // the counts below.

    #[test]
    fn delete_guard_threshold_is_all_or_nothing() {
        // Under the limit: everything goes.
        let under: Vec<(String, i32)> = (0..MAX_DELETES_PER_TICK)
            .map(|i| (format!("knowledge/{i}.md"), 1))
            .collect();
        let (kept, blocked) = apply_delete_guard(under.clone(), false);
        assert_eq!(kept.len(), MAX_DELETES_PER_TICK);
        assert_eq!(blocked, None);

        // One over: NOTHING goes. A half-applied mass deletion is the worst
        // outcome — the files are gone for everyone and the cause is harder to
        // see than if none had been.
        let mut over = under.clone();
        over.push(("knowledge/extra.md".into(), 1));
        let (kept, blocked) = apply_delete_guard(over.clone(), false);
        assert!(kept.is_empty(), "a partial mass delete is not an option");
        assert_eq!(blocked, Some(over.len() as u32));
    }

    #[test]
    fn delete_guard_yields_to_an_explicit_confirmation() {
        let over: Vec<(String, i32)> = (0..MAX_DELETES_PER_TICK + 5)
            .map(|i| (format!("knowledge/{i}.md"), 1))
            .collect();
        let (kept, blocked) = apply_delete_guard(over.clone(), true);
        assert_eq!(kept.len(), over.len(), "a person said yes");
        assert_eq!(blocked, None);
    }

    #[test]
    fn plan_push_sends_everything_when_nothing_trips_a_guard() {
        let plan = plan_push(
            vec!["knowledge/a.md".into()],
            vec!["knowledge/b.md".into()],
            vec![],
            &sizes_of(&[("knowledge/a.md", 10), ("knowledge/b.md", 20)]),
            false,
        );
        assert_eq!(plan.to_push, vec!["knowledge/a.md", "knowledge/b.md"]);
        assert!(plan.oversize.is_empty());
        assert_eq!(plan.blocked_new_files, None);
    }

    /// A 4 GB recording has an ordinary name, so no ignore rule will ever match
    /// it. The size guard is what keeps it off an object store with
    /// single-digit GB free.
    #[test]
    fn plan_push_drops_a_file_over_the_size_limit_and_keeps_the_rest() {
        let plan = plan_push(
            vec!["knowledge/notes.md".into(), "knowledge/huge.mov".into()],
            vec![],
            vec![],
            &sizes_of(&[
                ("knowledge/notes.md", 1024),
                ("knowledge/huge.mov", MAX_FILE_BYTES + 1),
            ]),
            false,
        );
        assert_eq!(plan.to_push, vec!["knowledge/notes.md"]);
        assert_eq!(plan.oversize, vec!["knowledge/huge.mov"]);
    }

    #[test]
    fn plan_push_allows_a_file_exactly_at_the_size_limit() {
        let plan = plan_push(
            vec!["knowledge/edge.bin".into()],
            vec![],
            vec![],
            &sizes_of(&[("knowledge/edge.bin", MAX_FILE_BYTES)]),
            false,
        );
        assert_eq!(plan.to_push, vec!["knowledge/edge.bin"]);
        assert!(plan.oversize.is_empty());
    }

    /// A path the scan no longer knows the size of must not be dropped on a
    /// guess — the push path already copes with a file that vanished.
    #[test]
    fn plan_push_keeps_a_path_with_no_recorded_size() {
        let plan = plan_push(
            vec!["knowledge/raced.md".into()],
            vec![],
            vec![],
            &sizes_of(&[]),
            false,
        );
        assert_eq!(plan.to_push, vec!["knowledge/raced.md"]);
    }

    /// What "somebody dropped a repo into the notes folder" looks like from in
    /// here. Nothing goes up, including the ordinary edit alongside it: this
    /// tick is a question, not a partial upload.
    #[test]
    fn plan_push_holds_everything_back_when_too_many_new_files_appear() {
        let new_files: Vec<String> = (0..MAX_NEW_FILES_PER_TICK + 1)
            .map(|i| format!("knowledge/repo/file-{i}.js"))
            .collect();
        let plan = plan_push(
            vec!["knowledge/an-ordinary-edit.md".into()],
            new_files,
            vec![],
            &sizes_of(&[]),
            false,
        );
        assert!(plan.to_push.is_empty());
        assert_eq!(
            plan.blocked_new_files,
            Some(MAX_NEW_FILES_PER_TICK as u32 + 1)
        );
    }

    #[test]
    fn plan_push_lets_exactly_the_limit_through() {
        let new_files: Vec<String> = (0..MAX_NEW_FILES_PER_TICK)
            .map(|i| format!("knowledge/f{i}.md"))
            .collect();
        let plan = plan_push(vec![], new_files, vec![], &sizes_of(&[]), false);
        assert_eq!(plan.blocked_new_files, None);
        assert_eq!(plan.to_push.len(), MAX_NEW_FILES_PER_TICK);
    }

    /// The acknowledgement path: a person saw the count and said yes.
    #[test]
    fn plan_push_sends_the_batch_once_it_is_allowed() {
        let new_files: Vec<String> = (0..MAX_NEW_FILES_PER_TICK + 500)
            .map(|i| format!("knowledge/f{i}.md"))
            .collect();
        let expected = new_files.len();
        let plan = plan_push(vec![], new_files, vec![], &sizes_of(&[]), true);
        assert_eq!(plan.blocked_new_files, None);
        assert_eq!(plan.to_push.len(), expected);
    }

    /// Editing thousands of documents that already sync is not a flood — only
    /// previously-unseen files are counted.
    #[test]
    fn plan_push_does_not_count_edits_to_existing_files_as_new() {
        let edits: Vec<String> = (0..MAX_NEW_FILES_PER_TICK + 1)
            .map(|i| format!("knowledge/existing-{i}.md"))
            .collect();
        let plan = plan_push(edits, vec![], vec![], &sizes_of(&[]), false);
        assert_eq!(plan.blocked_new_files, None);
    }

    #[test]
    fn locally_deleted_detects_synced_file_absent_from_scan() {
        let mut state = empty_state();
        state.files.insert("knowledge/a.md".into(), synced_file(3));
        state.files.insert("knowledge/b.md".into(), synced_file(1));
        // Only a.md is still on disk; b.md was deleted locally.
        let scan = vec![scanned("knowledge/a.md")];
        assert_eq!(
            locally_deleted_paths(&state, &scan, &IgnoreRules::empty()),
            vec![("knowledge/b.md".to_string(), 1)]
        );
    }

    #[test]
    fn locally_deleted_ignores_never_synced_and_already_deleted() {
        let mut state = empty_state();
        // never synced (version 0) — server doesn't have it; nothing to delete.
        state
            .files
            .insert("knowledge/new.md".into(), synced_file(0));
        // already marked deleted_local — don't re-emit.
        let mut d = synced_file(2);
        d.deleted_local = true;
        state.files.insert("knowledge/gone.md".into(), d);
        assert!(locally_deleted_paths(&state, &[], &IgnoreRules::empty()).is_empty());
    }

    #[test]
    fn locally_deleted_empty_when_all_present() {
        let mut state = empty_state();
        state.files.insert("knowledge/a.md".into(), synced_file(2));
        let scan = vec![scanned("knowledge/a.md")];
        assert!(locally_deleted_paths(&state, &scan, &IgnoreRules::empty()).is_empty());
    }

    #[test]
    fn quarantined_files_are_retried_ahead_of_the_new_manifest_items() {
        let mut state = empty_state();
        state.quarantine(
            "knowledge/stuck.md",
            "hash-stuck",
            4,
            "decrypt failed".into(),
        );
        state.quarantine("knowledge/also.md", "hash-also", 6, "download 500".into());

        let fresh = vec![PullItem {
            path: "knowledge/new.md".into(),
            cipher_hash: "hash-new".into(),
            version: 9,
        }];

        let items = with_quarantined_retries(fresh, &state);

        // The cursor has already moved past the stuck files, so this list is the
        // only thing that ever fetches them again.
        let paths: Vec<&str> = items.iter().map(|i| i.path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "knowledge/also.md",
                "knowledge/stuck.md",
                "knowledge/new.md"
            ]
        );
        assert_eq!(items[1].cipher_hash, "hash-stuck");
        assert_eq!(items[1].version, 4, "retried at the version that failed");
    }

    #[test]
    fn a_file_this_manifest_already_offers_is_not_fetched_twice() {
        let mut state = empty_state();
        state.quarantine("knowledge/stuck.md", "old-hash", 4, "decrypt failed".into());

        // The server has a NEWER version of the same path this tick.
        let fresh = vec![PullItem {
            path: "knowledge/stuck.md".into(),
            cipher_hash: "new-hash".into(),
            version: 7,
        }];

        let items = with_quarantined_retries(fresh, &state);

        assert_eq!(items.len(), 1);
        assert_eq!(
            items[0].cipher_hash, "new-hash",
            "the manifest's newer version wins over the quarantined one"
        );
    }

    #[test]
    fn high_water_advances_past_files_it_could_not_apply() {
        // Clean drain → advance.
        assert_eq!(next_high_water(10, Some(42)), 42);
        // Manifest never produced a snapshot → nothing to advance to.
        assert_eq!(next_high_water(10, None), 10);
    }

    #[test]
    fn is_transient_matches_rate_limit_and_unavailable() {
        assert!(is_transient(&SyncError::Internal(
            "FC returned HTTP 429 Too Many Requests: Too many requests".into()
        )));
        assert!(is_transient(&SyncError::Network(
            "503 Service Unavailable".into()
        )));
        assert!(is_transient(&SyncError::Network(
            "connection timed out".into()
        )));
        // Non-transient errors must NOT be retried.
        assert!(!is_transient(&SyncError::Conflict {
            remote_version: Some(2),
            remote_cipher_hash: None
        }));
        assert!(!is_transient(&SyncError::InvalidPath("bad prefix".into())));
        assert!(!is_transient(&SyncError::Auth("forbidden".into())));
        // The live byte total can contain the digits "503". That must not
        // make the ceiling look like a 503 to retry in-call.
        assert!(!is_transient(&SyncError::QuotaExceeded(
            crate::sync::oss::error::QuotaExceeded {
                kind: crate::sync::oss::error::QuotaKind::Bytes,
                used: Some(2_147_485_553),
                limit: Some(2_147_483_648),
            }
        )));
    }

    #[test]
    fn a_quota_refusal_is_one_team_fact_not_a_per_file_failure() {
        let mut state = empty_state();
        let mut stats = PhaseStats::default();
        let quota = || {
            SyncError::QuotaExceeded(crate::sync::oss::error::QuotaExceeded {
                kind: crate::sync::oss::error::QuotaKind::Bytes,
                used: Some(2_147_485_553),
                limit: Some(2_147_483_648),
            })
        };
        for path in ["knowledge/a.md", "knowledge/b.md", "documents/c.png"] {
            record_push_error(&mut stats, &mut state, "prepare", path, quota());
        }
        assert!(
            state.push_failures.is_empty(),
            "a ceiling is not a stuck file"
        );
        assert_eq!(stats.deferred, 0);
        let recorded = stats.quota.expect("quota recorded once");
        assert_eq!(recorded.kind, crate::sync::oss::error::QuotaKind::Bytes);
        assert_eq!(recorded.used, Some(2_147_485_553));
        assert_eq!(recorded.limit, Some(2_147_483_648));
    }

    #[test]
    fn refresh_dirty_marks_edit_without_mutating_mtime_size() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        let f = dir.path().join("knowledge/x.md");
        std::fs::write(&f, b"base\n").unwrap();

        // State reflects last-synced "base\n" with a baseline mtime/size.
        let mut state = empty_state();
        state.files.insert(
            "knowledge/x.md".into(),
            FileState {
                synced_version: 1,
                synced_cipher_hash: "c".into(),
                synced_plain_hash: sha256_hex(b"base\n"),
                local_plain_hash: sha256_hex(b"base\n"),
                mtime: 111,
                size: 5,
                dirty: false,
                deleted_local: false,
            },
        );

        // Edit the file (different content + size).
        std::fs::write(&f, b"edited-bigger\n").unwrap();
        refresh_dirty(&mut state, root, &IgnoreRules::empty());

        let fs = &state.files["knowledge/x.md"];
        assert!(fs.dirty, "edited file must be flagged dirty before pull");
        // Critical: the last-synced baseline must be untouched so the PUSH scan
        // still detects the change and uploads it.
        assert_eq!(fs.mtime, 111, "refresh_dirty must not mutate mtime");
        assert_eq!(fs.size, 5, "refresh_dirty must not mutate size");
    }

    // ── empty-parent pruning ────────────────────────────────────────────────────

    #[tokio::test]
    async fn prune_empty_parents_walks_up_and_stops_at_prefix_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // skills/a/b/c.md — remove c.md, then a/b and a should be pruned, but
        // the "skills" prefix root must survive.
        std::fs::create_dir_all(root.join("knowledge/a/b")).unwrap();
        std::fs::write(root.join("knowledge/a/b/c.md"), b"x").unwrap();
        std::fs::remove_file(root.join("knowledge/a/b/c.md")).unwrap();

        prune_empty_parents(root, "knowledge/a/b/c.md").await;

        assert!(!root.join("knowledge/a/b").exists(), "empty b/ pruned");
        assert!(!root.join("knowledge/a").exists(), "empty a/ pruned");
        assert!(
            root.join("knowledge").exists(),
            "prefix root skills/ preserved"
        );
    }

    #[tokio::test]
    async fn prune_empty_parents_stops_at_first_nonempty() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // skills/a holds another file, so removing skills/a/b/c.md prunes b/ only.
        std::fs::create_dir_all(root.join("knowledge/a/b")).unwrap();
        std::fs::write(root.join("knowledge/a/keep.md"), b"keep").unwrap();
        std::fs::write(root.join("knowledge/a/b/c.md"), b"x").unwrap();
        std::fs::remove_file(root.join("knowledge/a/b/c.md")).unwrap();

        prune_empty_parents(root, "knowledge/a/b/c.md").await;

        assert!(!root.join("knowledge/a/b").exists(), "empty b/ pruned");
        assert!(root.join("knowledge/a").exists(), "non-empty a/ preserved");
        assert!(
            root.join("knowledge/a/keep.md").exists(),
            "sibling file kept"
        );
    }

    #[tokio::test]
    async fn prune_empty_parents_top_level_file_keeps_prefix_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("knowledge")).unwrap();
        // A file directly under the prefix root: nothing to prune.
        prune_empty_parents(root, "knowledge/x.md").await;
        assert!(root.join("knowledge").exists(), "prefix root never removed");
    }

    // ── batch helpers ──────────────────────────────────────────────────────────

    #[test]
    fn record_item_error_defers_transient_only() {
        let mut s = PhaseStats::default();
        record_item_error(&mut s, "complete", "a.md", 429, "Too Many Requests");
        assert_eq!(s.deferred, 1, "429 must defer for next-tick retry");
        assert!(s.last_transient.is_some());

        let mut s2 = PhaseStats::default();
        record_item_error(&mut s2, "complete", "a.md", 410, "session gone");
        assert_eq!(s2.deferred, 0, "410 is terminal, not deferred");
        assert!(s2.last_transient.is_none());
    }

    #[test]
    fn a_refused_push_is_recorded_against_the_path() {
        let mut state = empty_state();
        let mut stats = PhaseStats::default();
        let refused = || {
            SyncError::Network(
                "PUT blob failed (bucket.oss-cn-shenzhen.aliyuncs.com): HTTP 411 Length Required"
                    .into(),
            )
        };

        record_push_error(&mut stats, &mut state, "put", "knowledge/a.md", refused());
        record_push_error(&mut stats, &mut state, "put", "knowledge/a.md", refused());

        assert_eq!(stats.deferred, 0, "a 411 is not transient");
        let f = &state.push_failures["knowledge/a.md"];
        assert_eq!(f.attempts, 2);
        assert!(
            f.reason.contains("411"),
            "the reason has to say why: {}",
            f.reason
        );
        assert_eq!(state.stuck_count(), 1, "one path, however many attempts");
    }

    #[test]
    fn a_transient_push_error_defers_without_recording() {
        let mut state = empty_state();
        let mut stats = PhaseStats::default();
        record_push_errors(
            &mut stats,
            &mut state,
            "prepare-batch",
            &["knowledge/a.md", "knowledge/b.md"],
            SyncError::Internal("FC returned HTTP 429: Too Many Requests".into()),
        );
        assert_eq!(stats.deferred, 2);
        assert!(
            state.push_failures.is_empty(),
            "a rate limit clears on its own; it is not a file that cannot sync"
        );
    }

    /// A prepare-batch reply for one item whose blob OSS does not have yet.
    fn prepare_batch_requiring_upload(put_url: String) -> serde_json::Value {
        serde_json::json!({
            "results": [{
                "ok": true,
                "uploadSessionId": "sess-1",
                "ossKey": "teams/t/blobs/x",
                "requiresUpload": true,
                "presignedPut": put_url,
            }],
        })
    }

    /// The whole push path for a 0-byte file, against a mock FC and OSS. The
    /// mock OSS accepts only a PUT that says `Content-Length: 0`, as the real
    /// one does — without it every empty note stopped at a 411.
    #[tokio::test]
    async fn an_empty_file_pushes_all_the_way_through() {
        use wiremock::matchers::{header, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let srv = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/sync/upload/prepare-batch"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(prepare_batch_requiring_upload(format!(
                    "{}/oss/blob",
                    srv.uri()
                ))),
            )
            .mount(&srv)
            .await;
        Mock::given(method("PUT"))
            .and(path("/oss/blob"))
            .and(header("content-length", "0"))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&srv)
            .await;
        Mock::given(method("POST"))
            .and(path("/v1/sync/upload/complete-batch"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "results": [{
                    "ok": true,
                    "version": 18,
                    "contentHash": sha256_hex(b""),
                    "changeSeq": 7,
                }],
            })))
            .expect(1)
            .mount(&srv)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        std::fs::write(dir.path().join("knowledge/untitled.md"), b"").unwrap();

        let fc = FcClient::new(srv.uri(), "jwt".into());
        let mut state = empty_state();
        let stats = push_phase(
            root,
            "t",
            None,
            &fc,
            &mut state,
            vec!["knowledge/untitled.md".into()],
            &ProgressSink::new(|_| {}),
        )
        .await;

        assert_eq!(stats.pushed, 1);
        assert!(state.push_failures.is_empty());
        assert_eq!(state.files["knowledge/untitled.md"].synced_version, 18);
    }

    /// A PUT that OSS refuses has to end up somewhere the tick counts and the
    /// panel lists — it used to end at a `warn!`.
    #[tokio::test]
    async fn a_refused_blob_put_is_recorded_not_just_logged() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let srv = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/sync/upload/prepare-batch"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(prepare_batch_requiring_upload(format!(
                    "{}/oss/blob",
                    srv.uri()
                ))),
            )
            .mount(&srv)
            .await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(411))
            .mount(&srv)
            .await;
        Mock::given(method("POST"))
            .and(path("/v1/sync/upload/complete-batch"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&srv)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        std::fs::write(dir.path().join("knowledge/a.md"), b"hello").unwrap();

        let fc = FcClient::new(srv.uri(), "jwt".into());
        let mut state = empty_state();
        let stats = push_phase(
            root,
            "t",
            None,
            &fc,
            &mut state,
            vec!["knowledge/a.md".into()],
            &ProgressSink::new(|_| {}),
        )
        .await;

        assert_eq!(stats.pushed, 0);
        assert_eq!(stats.deferred, 0, "411 is not transient");
        let f = &state.push_failures["knowledge/a.md"];
        assert!(f.reason.contains("411"), "{}", f.reason);
        assert!(!state.files.contains_key("knowledge/a.md"));
        assert_eq!(state.stuck_count(), 1);
    }

    #[test]
    fn prepare_then_finalize_marks_synced_non_dirty() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        std::fs::write(dir.path().join("knowledge/x.md"), b"hello world\n").unwrap();

        let mut state = empty_state();

        let pu = prepare_upload(root, "knowledge/x.md", &state).unwrap();
        assert_eq!(pu.parent_version, 0, "new file → parentVersion 0");
        // Knowledge goes up as it is on disk — no envelope, so the two hashes
        // are the same thing said twice.
        assert_eq!(pu.blob, b"hello world\n");
        assert_eq!(pu.cipher_hash, pu.plain_hash);
        assert_eq!(pu.cipher_hash, sha256_hex(b"hello world\n"));

        let c = CompleteResult {
            version: 1,
            content_hash: pu.cipher_hash.clone(),
            change_seq: 5,
        };
        let mut stats = PhaseStats::default();
        finalize_upload(root, &pu, c, &mut state, &mut stats);

        assert_eq!(stats.pushed, 1);
        let fs = &state.files["knowledge/x.md"];
        assert_eq!(fs.synced_version, 1);
        assert!(!fs.dirty, "just-synced file must be clean");
        assert_eq!(fs.synced_cipher_hash, pu.cipher_hash);
        assert_eq!(fs.synced_plain_hash, pu.plain_hash);
    }

    #[tokio::test]
    async fn with_batch_retry_does_not_retry_batch_unsupported() {
        let calls = std::cell::Cell::new(0);
        let r: Result<(), SyncError> = with_batch_retry(|| {
            calls.set(calls.get() + 1);
            async { Err(SyncError::BatchUnsupported) }
        })
        .await;
        assert!(matches!(r, Err(SyncError::BatchUnsupported)));
        assert_eq!(calls.get(), 1, "404 is terminal — exactly one attempt");
    }

    #[tokio::test]
    async fn with_batch_retry_does_not_retry_non_transient() {
        let calls = std::cell::Cell::new(0);
        let r: Result<(), SyncError> = with_batch_retry(|| {
            calls.set(calls.get() + 1);
            async { Err(SyncError::Auth("forbidden".into())) }
        })
        .await;
        assert!(matches!(r, Err(SyncError::Auth(_))));
        assert_eq!(calls.get(), 1);
    }

    #[tokio::test]
    async fn with_batch_retry_retries_transient_then_succeeds() {
        let calls = std::cell::Cell::new(0);
        let r: Result<u8, SyncError> = with_batch_retry(|| {
            let n = calls.get();
            calls.set(n + 1);
            async move {
                if n == 0 {
                    Err(SyncError::Network("HTTP 429 Too Many Requests".into()))
                } else {
                    Ok(7u8)
                }
            }
        })
        .await;
        assert_eq!(r.unwrap(), 7);
        assert_eq!(calls.get(), 2, "one transient retry then success");
    }

    // ── re-add after delete ────────────────────────────────────────────────────

    #[test]
    fn mark_tombstoned_retains_entry_with_version() {
        let mut state = empty_state();
        state.files.insert("knowledge/a.md".into(), synced_file(3));
        // Delete bumps the server tombstone to v4.
        state.mark_tombstoned("knowledge/a.md", 4);
        let f = state
            .files
            .get("knowledge/a.md")
            .expect("entry must be RETAINED, not removed");
        assert!(f.deleted_local, "tombstone flagged deleted_local");
        assert_eq!(f.synced_version, 4, "tombstone version recorded");
        assert!(!f.dirty);
    }

    #[test]
    fn readd_after_tombstone_cas_against_tombstone_version_not_zero() {
        // Regression: re-creating a deleted path must CAS against the tombstone
        // version, not parentVersion=0 (which conflicts forever and never resurrects).
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();

        let mut state = empty_state();
        // File was synced at v1, then deleted → server tombstone at v2.
        state.files.insert("knowledge/x.md".into(), synced_file(1));
        state.mark_tombstoned("knowledge/x.md", 2);

        // User re-creates the same path.
        std::fs::write(dir.path().join("knowledge/x.md"), b"reborn\n").unwrap();

        // The tombstoned-but-present entry is selected for push (the all_dirty
        // readd filter), and it CAS-es against v2.
        assert!(state.files["knowledge/x.md"].deleted_local);
        let pu = prepare_upload(root, "knowledge/x.md", &state).unwrap();
        assert_eq!(
            pu.parent_version, 2,
            "re-add must CAS against the tombstone version, not 0"
        );
    }

    #[test]
    fn prepare_and_delete_payloads_carry_daemon_device_id() {
        let expected = crate::device_id::daemon_device_id();
        assert!(!expected.is_empty());

        let prep = prepare_batch_item_for("knowledge/a.md", 0, "abc", 3);
        let del = delete_batch_item_for("knowledge/a.md", 1);

        assert_eq!(prep.node_id.as_deref(), Some(expected.as_str()));
        assert_eq!(del.node_id.as_deref(), Some(expected.as_str()));

        let prep_json = serde_json::to_value(&prep).unwrap();
        assert_eq!(prep_json["nodeId"], expected);
        let del_json = serde_json::to_value(&del).unwrap();
        assert_eq!(del_json["nodeId"], expected);
    }

    // ── server tombstones ──────────────────────────────────────────────────────

    #[tokio::test]
    async fn a_tombstone_clears_a_quarantined_pull_that_never_landed() {
        // Regression: a file this device could never apply (an envelope it has
        // no key for, a blob that 404s) has no `files` entry, and the tombstone
        // for it used to be skipped — so its quarantine entry, and "N files
        // cannot sync", outlived the file for good.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let abs = dir.path().join("knowledge/stuck.md");
        let mut state = empty_state();
        state.quarantine("knowledge/stuck.md", "old-hash", 7, "decrypt failed".into());

        apply_remote_tombstone(root, &abs, &mut state, "knowledge/stuck.md", 8).await;

        assert!(
            state.quarantined.is_empty(),
            "a path the server deleted has nothing left to pull"
        );
        assert!(
            with_quarantined_retries(Vec::new(), &state).is_empty(),
            "so no retry is scheduled for it"
        );
        assert!(
            !state.files.contains_key("knowledge/stuck.md"),
            "no entry is invented for a file that never landed"
        );
    }

    // ── paths this device never pulls ─────────────────────────────────────────

    #[test]
    fn a_quarantined_path_this_device_ignores_is_dropped() {
        // Regression: an older client pushed `.DS_Store` into `knowledge/`, this
        // device could not fetch the blob, and the ignore rules then kept the
        // manifest row from ever reaching the branch that clears a quarantine
        // entry. "3 files cannot sync", retried every tick, forever.
        let dir = tempfile::tempdir().unwrap();
        let rules = IgnoreRules::load(dir.path());
        let mut state = empty_state();
        state.quarantine("knowledge/.DS_Store", "hash-a", 5, "download 404".into());
        state.quarantine(
            "knowledge/FAQ/.DS_Store",
            "hash-b",
            2,
            "download 404".into(),
        );
        state.quarantine("knowledge/real.md", "hash-c", 3, "download 404".into());

        forget_unpullable(&mut state, &rules);

        assert_eq!(
            state
                .quarantined
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            vec!["knowledge/real.md"],
            "only the file this device actually wants stays stuck"
        );
        let retried: Vec<String> = with_quarantined_retries(Vec::new(), &state)
            .into_iter()
            .map(|i| i.path)
            .collect();
        assert_eq!(
            retried,
            vec!["knowledge/real.md".to_string()],
            "and it is the only one still fetched every tick"
        );
    }

    #[test]
    fn a_quarantined_path_the_pull_loop_retired_is_dropped() {
        // `_secrets/` and `.mcp/` moved to the Cloud API, and `.conflicts/` is
        // never pulled. Same shape as the ignore case: the manifest row is
        // skipped above the tombstone branch, so nothing else can clear these.
        let dir = tempfile::tempdir().unwrap();
        let rules = IgnoreRules::load(dir.path());
        let mut state = empty_state();
        state.quarantine("_secrets/team.env", "hash-a", 1, "download 404".into());
        state.quarantine(
            "knowledge/.conflicts/a.conflict.1.ab",
            "hash-b",
            1,
            "download 404".into(),
        );

        forget_unpullable(&mut state, &rules);

        assert!(state.quarantined.is_empty());
    }

    #[test]
    fn a_dropped_entry_takes_its_stale_listing_with_it() {
        // `note_known` runs below the skip, so only an older daemon's state file
        // can pair a listing with an unpullable path — but when one does, the
        // listing goes too.
        let dir = tempfile::tempdir().unwrap();
        let rules = IgnoreRules::load(dir.path());
        let mut state = empty_state();
        state.quarantine("knowledge/.DS_Store", "hash-a", 1, "download 404".into());
        state.note_known("knowledge/.DS_Store", 1, "hash-a", 6);

        forget_unpullable(&mut state, &rules);

        assert!(state.quarantined.is_empty());
        assert!(state.known.is_empty());
    }

    #[test]
    fn a_wanted_path_survives_the_sweep() {
        let dir = tempfile::tempdir().unwrap();
        let rules = IgnoreRules::load(dir.path());
        let mut state = empty_state();
        state.quarantine("knowledge/a.md", "hash-a", 2, "decrypt failed".into());

        forget_unpullable(&mut state, &rules);

        let kept = &state.quarantined["knowledge/a.md"];
        assert_eq!(kept.cipher_hash, "hash-a", "the sweep touches nothing else");
        assert_eq!(kept.version, 2);
        assert_eq!(kept.reason, "decrypt failed");
    }

    #[tokio::test]
    async fn a_tombstone_removes_a_clean_copy_and_its_stale_quarantine() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        let abs = dir.path().join("knowledge/a.md");
        std::fs::write(&abs, b"v1\n").unwrap();
        let mut state = empty_state();
        state.files.insert("knowledge/a.md".into(), synced_file(1));
        // v2 could not be applied here, and then the file was deleted at v3.
        state.quarantine("knowledge/a.md", "hash-v2", 2, "download 404".into());

        apply_remote_tombstone(root, &abs, &mut state, "knowledge/a.md", 3).await;

        assert!(!abs.exists(), "clean local copy removed");
        let f = &state.files["knowledge/a.md"];
        assert!(f.deleted_local);
        assert_eq!(f.synced_version, 3, "entry kept at the tombstone version");
        assert!(state.quarantined.is_empty());
    }

    #[tokio::test]
    async fn a_tombstone_keeps_a_dirty_copy_and_drops_its_quarantine() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::create_dir_all(dir.path().join("knowledge")).unwrap();
        let abs = dir.path().join("knowledge/b.md");
        std::fs::write(&abs, b"unpushed edit\n").unwrap();
        let mut state = empty_state();
        let mut dirty = synced_file(1);
        dirty.dirty = true;
        state.files.insert("knowledge/b.md".into(), dirty);
        state.quarantine("knowledge/b.md", "hash-v2", 2, "download 404".into());

        apply_remote_tombstone(root, &abs, &mut state, "knowledge/b.md", 3).await;

        assert!(abs.exists(), "unpushed edits survive a remote delete");
        let f = &state.files["knowledge/b.md"];
        assert!(f.dirty && !f.deleted_local);
        assert_eq!(
            f.synced_version, 3,
            "next push CAS-es against the tombstone"
        );
        assert!(state.quarantined.is_empty());
    }
}
