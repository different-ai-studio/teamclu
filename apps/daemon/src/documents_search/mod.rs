//! Full-text search over the local 资料库 (`documents/`) view.
//!
//! The index lives under `teams/<id>/state/documents-index-v1.json`, never
//! inside the synced tree. Search reconciles against disk plus the lazy
//! `known` list, so ACL-hidden paths never appear: they are not on this
//! machine and not in the filtered manifest.

mod extract;
mod query;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::config::global_team_store::sync_content_root;
use crate::config::layout::team_state_dir;
use crate::sync::oss::crypto::sha256_hex;
use crate::sync::oss::state::{ForbiddenPaths, LocalSyncState};

pub use extract::{extract_bytes, Extracted, MAX_EXTRACT_BYTES};
pub use query::{search_index, SearchHit, SearchResponse};

/// Bump when extraction changes: files are only re-extracted when they change.
const INDEX_VERSION: u32 = 2;
const INDEX_FILE: &str = "documents-index-v1.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexEntry {
    pub path: String,
    pub name: String,
    pub folder: String,
    pub content_hash: String,
    pub mtime: u64,
    pub size: u64,
    pub materialized: bool,
    pub extractor: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexFile {
    version: u32,
    entries: HashMap<String, IndexEntry>,
}

impl Default for IndexFile {
    fn default() -> Self {
        Self {
            version: INDEX_VERSION,
            entries: HashMap::new(),
        }
    }
}

/// Reconcile then search the current team's documents view.
pub fn search_team(team_id: &str, query: &str, limit: usize) -> Result<SearchResponse, String> {
    let index = reconcile_team(team_id)?;
    Ok(search_index(&index.entries, query, limit))
}

/// `(path, content hash, extracted text)` of the files on this device whose
/// path passes `keep`. The caller must still check each path against the
/// member's catalog.
#[allow(dead_code)] // Used by `documents.rs`, which integration-test crates do not declare.
pub fn extracted_texts(
    team_id: &str,
    keep: fn(&str) -> bool,
) -> Result<Vec<(String, String, String)>, String> {
    Ok(reconcile_team(team_id)?
        .entries
        .into_values()
        .filter(|e| e.materialized && keep(&e.path))
        .map(|e| (e.path, e.content_hash, e.body))
        .collect())
}

pub(crate) fn reconcile_team(team_id: &str) -> Result<IndexFile, String> {
    // The desktop and an agent can search at the same moment; both rewrite the
    // index through one temp file.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !safe_team_id(team_id) {
        return Err("invalid team id".into());
    }
    let documents_root = sync_content_root(team_id).join("documents");
    let index_path = index_path(team_id);
    let state = LocalSyncState::load_at(team_id).ok();
    let known = known_documents(state.as_ref());
    let mut index = reconcile_at(&documents_root, &index_path, &known)?;
    // Leftover copies of a restricted file can remain on disk after a revoke.
    // The agent catalog already drops those paths; desktop search must too,
    // or a snippet would leak content this member is no longer allowed to read.
    if let Some(state) = state.as_ref() {
        let forbidden = ForbiddenPaths::from_entries(
            state
                .forbidden
                .iter()
                .map(|(path, entry)| (path.clone(), entry.clone())),
        );
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let before = index.entries.len();
        index.entries.retain(|path, _| !forbidden.blocks(path, now));
        if index.entries.len() != before {
            save_index(&index_path, &index)?;
        }
    }
    Ok(index)
}

pub fn index_path(team_id: &str) -> PathBuf {
    team_state_dir(team_id).join(INDEX_FILE)
}

fn known_documents(state: Option<&LocalSyncState>) -> HashMap<String, u64> {
    let Some(state) = state else {
        return HashMap::new();
    };
    let forbidden = ForbiddenPaths::from_entries(
        state
            .forbidden
            .iter()
            .map(|(path, entry)| (path.clone(), entry.clone())),
    );
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    state
        .known
        .iter()
        .filter(|(path, _)| is_documents_key(path) && !forbidden.blocks(path, now))
        .map(|(path, known)| (path.clone(), known.size))
        .collect()
}

/// Reconcile an index against a documents root and lazy known paths.
///
/// `known` maps sync keys (`documents/hr/a.pdf`) to listed sizes. Paths that
/// are neither on disk nor in `known` are dropped — that is how a revoked or
/// deleted file leaves search.
pub(crate) fn reconcile_at(
    documents_root: &Path,
    index_path: &Path,
    known: &HashMap<String, u64>,
) -> Result<IndexFile, String> {
    let mut index = load_index(index_path);
    let mut seen: HashSet<String> = HashSet::new();

    if documents_root.is_dir() {
        for entry in WalkDir::new(documents_root)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let abs = entry.path();
            let Some(rel) = rel_under(documents_root, abs) else {
                continue;
            };
            if skip_rel(&rel) {
                continue;
            }
            let key = format!("documents/{rel}");
            if !is_documents_key(&key) {
                continue;
            }
            seen.insert(key.clone());
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let size = meta.len();
            let unchanged = index
                .entries
                .get(&key)
                .is_some_and(|prev| prev.materialized && prev.mtime == mtime && prev.size == size);
            if unchanged {
                continue;
            }
            match index_disk_file(&key, abs, mtime, size) {
                Ok(entry) => {
                    index.entries.insert(key.clone(), entry);
                }
                Err(_) => {
                    // Unreadable files stay findable by name; a later search retries.
                    index.entries.insert(key.clone(), lazy_entry(&key, size));
                    if let Some(entry) = index.entries.get_mut(&key) {
                        entry.materialized = true;
                        entry.extractor = "unreadable".into();
                    }
                }
            }
        }
    }

    for (key, size) in known {
        if !is_documents_key(key) || seen.contains(key) {
            continue;
        }
        seen.insert(key.clone());
        let keep_lazy = index
            .entries
            .get(key)
            .is_some_and(|prev| !prev.materialized && prev.size == *size && prev.body.is_empty());
        if keep_lazy {
            continue;
        }
        index.entries.insert(key.clone(), lazy_entry(key, *size));
    }

    index.entries.retain(|path, _| seen.contains(path));
    save_index(index_path, &index)?;
    Ok(index)
}

fn index_disk_file(key: &str, abs: &Path, mtime: u64, size: u64) -> Result<IndexEntry, String> {
    let name = file_name(key);
    let folder = folder_of(key);
    if size > extract::MAX_EXTRACT_BYTES {
        return Ok(IndexEntry {
            path: key.to_string(),
            name,
            folder,
            content_hash: format!("oversize:{size}:{mtime}"),
            mtime,
            size,
            materialized: true,
            extractor: "filename".into(),
            body: String::new(),
        });
    }
    let bytes = fs::read(abs).map_err(|e| format!("read {}: {e}", abs.display()))?;
    let extracted = extract_bytes(key, &bytes);
    Ok(IndexEntry {
        path: key.to_string(),
        name,
        folder,
        content_hash: sha256_hex(&bytes),
        mtime,
        size,
        materialized: true,
        extractor: extracted.extractor.to_string(),
        body: extracted.body,
    })
}

fn lazy_entry(key: &str, size: u64) -> IndexEntry {
    IndexEntry {
        path: key.to_string(),
        name: file_name(key),
        folder: folder_of(key),
        content_hash: String::new(),
        mtime: 0,
        size,
        materialized: false,
        extractor: "lazy".into(),
        body: String::new(),
    }
}

fn load_index(path: &Path) -> IndexFile {
    let Ok(bytes) = fs::read(path) else {
        return IndexFile::default();
    };
    serde_json::from_slice::<IndexFile>(&bytes)
        .ok()
        .filter(|index| index.version == INDEX_VERSION)
        .unwrap_or_default()
}

fn save_index(path: &Path, index: &IndexFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(index).map_err(|e| e.to_string())?;
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn is_documents_key(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    if !normalized.starts_with("documents/") {
        return false;
    }
    if normalized.contains("..") || normalized.contains('\0') {
        return false;
    }
    let rest = &normalized["documents/".len()..];
    !rest.is_empty() && !rest.starts_with('/') && !rest.ends_with('/')
}

fn skip_rel(rel: &str) -> bool {
    rel.split('/')
        .any(|part| part == ".conflicts" || part.starts_with('.'))
}

fn rel_under(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for component in rel.components() {
        match component {
            std::path::Component::Normal(p) => parts.push(p.to_string_lossy().into_owned()),
            std::path::Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn file_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

fn folder_of(path: &str) -> String {
    path.rsplit_once('/')
        .map(|(folder, _)| folder.to_string())
        .unwrap_or_else(|| "documents".into())
}

fn safe_team_id(team_id: &str) -> bool {
    let trimmed = team_id.trim();
    !trimmed.is_empty()
        && !trimmed.contains("..")
        && !trimmed.contains('/')
        && !trimmed.contains('\\')
        && !trimmed.contains('\0')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_brand_env::BrandEnvGuard;
    use std::fs;
    use tempfile::tempdir;

    fn write(path: &Path, body: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, body).unwrap();
    }

    #[test]
    fn indexes_text_and_finds_body_and_filename() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("手册/leave.md"), "请假需要提前三天申请");
        write(&docs.join("财务/budget.csv"), "item,amount\nrent,12");
        let index_path = dir.path().join("state/documents-index-v1.json");
        let known = HashMap::new();
        let index = reconcile_at(&docs, &index_path, &known).unwrap();
        let hits = search_index(&index.entries, "请假", 10);
        assert_eq!(hits.results.len(), 1);
        assert_eq!(hits.results[0].path, "documents/手册/leave.md");
        assert!(hits.results[0].snippet.contains("请假"));
        let name_hits = search_index(&index.entries, "budget", 10);
        assert_eq!(name_hits.results[0].path, "documents/财务/budget.csv");
    }

    #[test]
    fn filename_match_ranks_above_body_match() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("notes.md"), "the payroll calendar is attached");
        write(&docs.join("payroll.md"), "unrelated");
        let index_path = dir.path().join("index.json");
        let index = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        let hits = search_index(&index.entries, "payroll", 10);
        assert_eq!(hits.results[0].path, "documents/payroll.md");
        assert_eq!(hits.results[1].path, "documents/notes.md");
    }

    #[test]
    fn incremental_update_rename_and_delete() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("a.md"), "alpha token");
        let index_path = dir.path().join("index.json");
        reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();

        write(&docs.join("a.md"), "beta token");
        let updated = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        assert!(search_index(&updated.entries, "alpha", 10)
            .results
            .is_empty());
        assert_eq!(
            search_index(&updated.entries, "beta", 10).results[0].path,
            "documents/a.md"
        );

        fs::rename(docs.join("a.md"), docs.join("b.md")).unwrap();
        let renamed = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        assert!(search_index(&renamed.entries, "beta", 10)
            .results
            .iter()
            .all(|hit| hit.path == "documents/b.md"));

        fs::remove_file(docs.join("b.md")).unwrap();
        let deleted = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        assert!(search_index(&deleted.entries, "beta", 10)
            .results
            .is_empty());
    }

    #[test]
    fn lazy_known_file_matches_filename_not_missing_body() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        fs::create_dir_all(&docs).unwrap();
        let index_path = dir.path().join("index.json");
        let mut known = HashMap::new();
        known.insert("documents/hr/合同.pdf".into(), 2048);
        let index = reconcile_at(&docs, &index_path, &known).unwrap();
        let hits = search_index(&index.entries, "合同", 10);
        assert_eq!(hits.results.len(), 1);
        assert!(!hits.results[0].materialized);
        assert!(
            hits.results[0].snippet.contains("未下载") || hits.results[0].match_kind == "filename"
        );
        assert!(search_index(&index.entries, "保密条款", 10)
            .results
            .is_empty());
    }

    #[test]
    fn downloading_a_lazy_file_indexes_its_body() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        fs::create_dir_all(docs.join("hr")).unwrap();
        let index_path = dir.path().join("index.json");
        let mut known = HashMap::new();
        known.insert("documents/hr/合同.md".into(), 12);
        reconcile_at(&docs, &index_path, &known).unwrap();

        write(&docs.join("hr/合同.md"), "保密条款适用于全员");
        let index = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        let hits = search_index(&index.entries, "保密条款", 10);
        assert_eq!(hits.results.len(), 1);
        assert!(hits.results[0].materialized);
    }

    #[test]
    fn acl_view_drops_paths_that_left_disk_and_known() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("公开/readme.md"), "public note");
        write(&docs.join("财务/secret.md"), "salary band 42");
        let index_path = dir.path().join("index.json");
        reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();

        fs::remove_file(docs.join("财务/secret.md")).unwrap();
        let _ = fs::remove_dir(docs.join("财务"));
        let index = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        assert!(search_index(&index.entries, "salary", 10)
            .results
            .is_empty());
        assert_eq!(
            search_index(&index.entries, "public", 10).results[0].path,
            "documents/公开/readme.md"
        );
    }

    #[test]
    fn knowledge_files_are_not_indexed() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("ok.md"), "visible");
        write(&dir.path().join("knowledge/secret.md"), "vault only phrase");
        let index_path = dir.path().join("index.json");
        let mut known = HashMap::new();
        known.insert("knowledge/secret.md".into(), 10);
        known.insert("documents/../knowledge/secret.md".into(), 10);
        let index = reconcile_at(&docs, &index_path, &known).unwrap();
        assert!(search_index(&index.entries, "vault", 10).results.is_empty());
        assert!(!index.entries.keys().any(|k| k.contains("knowledge")));
    }

    #[test]
    fn index_is_written_outside_the_synced_tree() {
        let home = tempdir().unwrap();
        let _guard = BrandEnvGuard::set_amuxd_home(home.path());
        let team = "team-search";
        let docs = sync_content_root(team).join("documents");
        write(&docs.join("a.md"), "hello index");
        reconcile_team(team).unwrap();
        let index = index_path(team);
        assert!(index.is_file());
        assert!(!index.starts_with(sync_content_root(team)));
        let hits = search_team(team, "hello", 5).unwrap();
        assert_eq!(hits.results[0].path, "documents/a.md");
    }

    #[test]
    fn rejects_unsafe_keys() {
        assert!(!is_documents_key("knowledge/a.md"));
        assert!(!is_documents_key("documents/../secret.md"));
        assert!(!is_documents_key("documents/"));
        assert!(is_documents_key("documents/hr/a.md"));
    }

    #[test]
    fn releasing_a_local_copy_drops_body_but_keeps_filename() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("hr/合同.md"), "保密条款适用于全员");
        let index_path = dir.path().join("index.json");
        reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        assert_eq!(
            search_index(
                &reconcile_at(&docs, &index_path, &HashMap::new())
                    .unwrap()
                    .entries,
                "保密条款",
                10
            )
            .results
            .len(),
            1
        );

        fs::remove_file(docs.join("hr/合同.md")).unwrap();
        let mut known = HashMap::new();
        known.insert("documents/hr/合同.md".into(), 24);
        let released = reconcile_at(&docs, &index_path, &known).unwrap();
        assert!(search_index(&released.entries, "保密条款", 10)
            .results
            .is_empty());
        let name_hits = search_index(&released.entries, "合同", 10);
        assert_eq!(name_hits.results.len(), 1);
        assert!(!name_hits.results[0].materialized);
    }

    #[test]
    fn skips_hidden_files_and_conflict_sidecars() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("visible.md"), "public phrase");
        write(&docs.join(".secret.md"), "hidden phrase");
        write(&docs.join(".conflicts/leave.md"), "conflict phrase");
        let index = reconcile_at(&docs, &dir.path().join("index.json"), &HashMap::new()).unwrap();
        assert!(search_index(&index.entries, "hidden", 10)
            .results
            .is_empty());
        assert!(search_index(&index.entries, "conflict", 10)
            .results
            .is_empty());
        assert_eq!(
            search_index(&index.entries, "public", 10).results[0].path,
            "documents/visible.md"
        );
    }

    #[test]
    fn moving_a_file_updates_its_search_path() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("inbox/note.md"), "moved token");
        let index_path = dir.path().join("index.json");
        reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        fs::create_dir_all(docs.join("archive")).unwrap();
        fs::rename(docs.join("inbox/note.md"), docs.join("archive/note.md")).unwrap();
        let moved = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        let hits = search_index(&moved.entries, "moved", 10);
        assert_eq!(hits.results.len(), 1);
        assert_eq!(hits.results[0].path, "documents/archive/note.md");
    }

    #[test]
    fn corrupt_index_is_rebuilt_from_disk() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("documents");
        write(&docs.join("a.md"), "rebuild me");
        let index_path = dir.path().join("index.json");
        fs::write(&index_path, "{not json").unwrap();
        let index = reconcile_at(&docs, &index_path, &HashMap::new()).unwrap();
        assert_eq!(
            search_index(&index.entries, "rebuild", 10).results[0].path,
            "documents/a.md"
        );
    }

    #[test]
    fn search_team_reads_lazy_known_from_sync_state() {
        let home = tempdir().unwrap();
        let _guard = BrandEnvGuard::set_amuxd_home(home.path());
        let team = "team-known";
        let mut state = LocalSyncState::load_at(team).unwrap();
        state.known.insert(
            "documents/hr/合同.pdf".into(),
            crate::sync::oss::state::KnownFile {
                version: 1,
                cipher_hash: "c".into(),
                size: 12,
            },
        );
        state.save_at(team).unwrap();
        let hits = search_team(team, "合同", 5).unwrap();
        assert_eq!(hits.results.len(), 1);
        assert!(!hits.results[0].materialized);
        assert!(search_team(team, "正文里才有的词", 5)
            .unwrap()
            .results
            .is_empty());
    }

    #[test]
    fn forbidden_leftover_files_are_not_searchable() {
        let home = tempdir().unwrap();
        let _guard = BrandEnvGuard::set_amuxd_home(home.path());
        let team = "team-forbidden";
        let docs = sync_content_root(team).join("documents");
        write(&docs.join("财务/工资.md"), "机密薪资数字 99999");
        write(&docs.join("公开/readme.md"), "public note");
        let mut state = LocalSyncState::load_at(team).unwrap();
        state.forbidden.insert(
            "documents/财务/工资.md".into(),
            crate::sync::oss::state::ForbiddenPath {
                last_tried_at: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_secs(),
                reason: "PathForbidden".into(),
            },
        );
        state.save_at(team).unwrap();

        let leaked = search_team(team, "99999", 5).unwrap();
        assert!(leaked.results.is_empty(), "{leaked:?}");
        assert!(search_team(team, "工资", 5).unwrap().results.is_empty());
        assert_eq!(
            search_team(team, "public", 5).unwrap().results[0].path,
            "documents/公开/readme.md"
        );
        let saved = fs::read_to_string(index_path(team)).unwrap();
        assert!(!saved.contains("99999"));
        assert!(!saved.contains("工资"));
    }

    #[test]
    fn rejects_unsafe_team_id() {
        assert!(search_team("../etc", "x", 5).is_err());
        assert!(search_team("", "x", 5).is_err());
    }
}
