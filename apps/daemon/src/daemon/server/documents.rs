//! ACL-aware search and read over the team's documents library (`documents/`).
//!
//! `knowledge_search` / `knowledge_read` only walk the Markdown vault. The
//! documents library is a different root: files are lazy (listed in `known`
//! until someone fetches them), and directory ACL is enforced by the sync
//! manifest — a path this member cannot read never enters `files` or `known`.
//!
//! Agents must not grep `team-documents/` for this. Unfetched files are not on
//! disk, so two members asking the same question would otherwise get different
//! answers. These handlers search the ACL-visible catalog, fetch cloud-only
//! text files on demand (with size / count / timeout guardrails), and return
//! citations. A guessed path that is not in the catalog is `not_found`; the
//! reply never names a restricted directory.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::config::{global_team_store::sync_content_root, layout};
use crate::sync::oss::crypto::sha256_hex;
use crate::sync::oss::state::{ForbiddenPaths, LocalSyncState};

const MAX_SEARCH_RESULTS: usize = 8;
const MAX_REFS: usize = 8;
const DEFAULT_MAX_CHARS: usize = 8000;
const HARD_MAX_CHARS: usize = 12_000;
const SNIPPET_RADIUS: usize = 40;
/// Largest text file search or read will open. Bigger files stay listed by
/// name only; dumping them into the model is the failure mode this cap exists
/// to stop.
const MAX_TEXT_FILE_BYTES: u64 = 1024 * 1024;
/// Per-search fetch budget. Search still answers from whatever landed.
const MAX_FETCH_FILES: usize = 16;
const MAX_FETCH_BYTES: u64 = 4 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

const TEXT_EXTENSIONS: &[&str] = &[
    "md", "txt", "csv", "tsv", "json", "yaml", "yml", "xml", "html", "htm", "log", "rst",
];

/// Fetch listed-but-unfetched `documents/` paths. Production uses the sync
/// dispatcher; tests substitute a fake that writes fixture bytes.
#[async_trait::async_trait]
pub(crate) trait DocumentFetcher: Send + Sync {
    async fn fetch(&self, team_id: &str, paths: &[String]) -> Result<u32, String>;
}

pub(crate) struct DispatcherFetcher {
    dispatcher: crate::sync::dispatch::SyncDispatcher,
}

impl DispatcherFetcher {
    pub(crate) fn new(dispatcher: crate::sync::dispatch::SyncDispatcher) -> Self {
        Self { dispatcher }
    }
}

#[async_trait::async_trait]
impl DocumentFetcher for DispatcherFetcher {
    async fn fetch(&self, team_id: &str, paths: &[String]) -> Result<u32, String> {
        self.dispatcher.fetch_documents(team_id, paths).await
    }
}

fn err(code: &str, message: impl Into<String>) -> String {
    json!({ "ok": false, "error": message.into(), "errorCode": code }).to_string()
}

fn ok(result: Value) -> String {
    json!({ "ok": true, "result": result }).to_string()
}

fn str_field<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn active_team_id() -> Result<String, String> {
    let team_id = layout::active_team();
    if team_id == layout::UNCLAIMED_TEAM {
        return Err(err(
            "no_team",
            "daemon is not onboarded to a team; the documents library is team-scoped",
        ));
    }
    Ok(team_id)
}

/// Production entry: resolve the claimed team, then search or read.
pub(crate) async fn handle(payload: Value, fetcher: &dyn DocumentFetcher) -> String {
    let team_id = match active_team_id() {
        Ok(id) => id,
        Err(e) => return e,
    };
    handle_for_team(&team_id, payload, fetcher).await
}

pub(crate) async fn handle_for_team(
    team_id: &str,
    payload: Value,
    fetcher: &dyn DocumentFetcher,
) -> String {
    match str_field(&payload, "action").unwrap_or("") {
        "search" => search(team_id, &payload, fetcher).await,
        "read" => read(team_id, &payload, fetcher).await,
        other => err(
            "unknown_action",
            format!("unknown documents action '{other}'; expected search|read"),
        ),
    }
}

#[derive(Debug, Clone)]
struct CatalogEntry {
    path: String,
    materialized: bool,
    size: u64,
}

/// Paths this member is allowed to see: the last ACL-filtered manifest, minus
/// anything the server has refused. Disk files that are not in this catalog
/// are ignored — they may be leftovers from a revocation that has not cleaned
/// up yet, or a local copy of a restricted file.
fn load_catalog(team_id: &str) -> Result<Vec<CatalogEntry>, String> {
    let state = LocalSyncState::load_at(team_id).map_err(|e| err("state_unreadable", e))?;
    let forbidden = ForbiddenPaths::from_entries(
        state
            .forbidden
            .iter()
            .map(|(path, entry)| (path.clone(), entry.clone())),
    );
    let now = now_secs();
    let mut out: Vec<CatalogEntry> = Vec::new();

    for (path, file) in &state.files {
        if !is_document_path(path) || file.deleted_local {
            continue;
        }
        if forbidden.blocks(path, now) {
            continue;
        }
        out.push(CatalogEntry {
            path: path.clone(),
            materialized: true,
            size: file.size,
        });
    }
    for (path, known) in &state.known {
        if !is_document_path(path) {
            continue;
        }
        if forbidden.blocks(path, now) {
            continue;
        }
        if out.iter().any(|e| e.path == *path) {
            continue;
        }
        out.push(CatalogEntry {
            path: path.clone(),
            materialized: false,
            size: known.size,
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn is_document_path(path: &str) -> bool {
    path.starts_with("documents/") && !path.contains("..")
}

fn is_text_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| TEXT_EXTENSIONS.iter().any(|ok| e.eq_ignore_ascii_case(ok)))
        .unwrap_or(false)
}

/// Accept `documents/foo.md`, `foo.md`, or a `doc:v1:` ref. Reject escapes.
fn normalize_document_path(raw: &str) -> Result<String, &'static str> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("invalid_path");
    }
    let decoded = if let Some(rest) = raw.strip_prefix("doc:v1:") {
        let path_part = rest.split_once('#').map(|(p, _)| p).unwrap_or(rest);
        urlencoding::decode(path_part)
            .map_err(|_| "invalid_ref")?
            .into_owned()
    } else {
        raw.to_string()
    };
    let decoded = decoded.trim().trim_start_matches('/');
    if decoded.is_empty() || decoded.contains("..") || Path::new(decoded).is_absolute() {
        return Err("invalid_path");
    }
    let path = if decoded.starts_with("documents/") {
        decoded.to_string()
    } else if decoded.starts_with("knowledge/") {
        return Err("not_in_documents");
    } else {
        format!("documents/{decoded}")
    };
    if !is_document_path(&path) {
        return Err("invalid_path");
    }
    Ok(path)
}

fn encode_source_ref(path: &str) -> String {
    format!("doc:v1:{}", urlencoding::encode(path))
}

fn title_of(path: &str, content: Option<&str>) -> String {
    if let Some(content) = content {
        for line in content.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix('#') {
                let title = rest.trim_start_matches('#').trim();
                if !title.is_empty() {
                    return title.to_string();
                }
            }
        }
    }
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(path)
        .to_string()
}

fn abs_path(team_id: &str, sync_path: &str) -> PathBuf {
    sync_content_root(team_id).join(sync_path)
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}

fn read_text_file(path: &Path) -> Result<String, &'static str> {
    let bytes = std::fs::read(path).map_err(|_| "not_found")?;
    if bytes.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err("too_large");
    }
    if looks_binary(&bytes) {
        return Err("binary");
    }
    String::from_utf8(bytes).map_err(|_| "binary")
}

fn lowered(text: &str) -> Vec<char> {
    text.chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect()
}

fn find_sub(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    (0..=hay.len() - needle.len()).find(|&i| hay[i..i + needle.len()] == *needle)
}

fn snippet_around(original: &[char], lower: &[char], needle: &[char]) -> Option<String> {
    let at = find_sub(lower, needle)?;
    let end_of_match = at + needle.len();
    let start = at.saturating_sub(SNIPPET_RADIUS);
    let end = (end_of_match + SNIPPET_RADIUS).min(original.len());
    let take = |range: std::ops::Range<usize>| -> String {
        original[range]
            .iter()
            .map(|c| if *c == '\n' || *c == '\r' { ' ' } else { *c })
            .collect::<String>()
    };
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(take(start..at).trim_start());
    out.push_str(&take(at..end_of_match));
    out.push_str(take(end_of_match..end).trim_end());
    if end < original.len() {
        out.push('…');
    }
    Some(out)
}

fn parse_terms(query: &str) -> Vec<Vec<char>> {
    query
        .split_whitespace()
        .map(|t| {
            t.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_')
                .collect::<String>()
        })
        .filter(|s: &String| !s.is_empty())
        .map(|s| lowered(&s))
        .collect()
}

fn path_matches_prefix(path: &str, prefix: &str) -> bool {
    if prefix.is_empty() {
        return true;
    }
    let prefix = prefix.trim().trim_start_matches('/');
    let full = if prefix.starts_with("documents/") {
        prefix.to_string()
    } else {
        format!("documents/{prefix}")
    };
    path.starts_with(&full)
}

/// Fetch unfetched text files the search is allowed to open, smallest first,
/// until the count or byte budget is spent.
async fn fetch_for_search(
    team_id: &str,
    catalog: &[CatalogEntry],
    fetcher: &dyn DocumentFetcher,
) -> (Vec<String>, Vec<Value>) {
    let mut candidates: Vec<&CatalogEntry> = catalog
        .iter()
        .filter(|e| !e.materialized && is_text_path(&e.path) && e.size <= MAX_TEXT_FILE_BYTES)
        .collect();
    candidates.sort_by(|a, b| a.size.cmp(&b.size).then(a.path.cmp(&b.path)));

    let mut to_fetch = Vec::new();
    let mut skipped = Vec::new();
    let mut bytes = 0u64;
    for entry in candidates {
        if to_fetch.len() >= MAX_FETCH_FILES || bytes.saturating_add(entry.size) > MAX_FETCH_BYTES {
            skipped.push(json!({
                "path": entry.path,
                "reason": "fetch_budget",
            }));
            continue;
        }
        bytes = bytes.saturating_add(entry.size);
        to_fetch.push(entry.path.clone());
    }

    if to_fetch.is_empty() {
        return (Vec::new(), skipped);
    }

    let fetched = match tokio::time::timeout(FETCH_TIMEOUT, fetcher.fetch(team_id, &to_fetch)).await
    {
        Ok(Ok(_)) => to_fetch.clone(),
        Ok(Err(e)) => {
            for path in &to_fetch {
                skipped.push(json!({
                    "path": path,
                    "reason": "fetch_failed",
                    "detail": e,
                }));
            }
            Vec::new()
        }
        Err(_) => {
            for path in &to_fetch {
                skipped.push(json!({
                    "path": path,
                    "reason": "fetch_timeout",
                }));
            }
            Vec::new()
        }
    };
    (fetched, skipped)
}

async fn search(team_id: &str, payload: &Value, fetcher: &dyn DocumentFetcher) -> String {
    let Some(query) = str_field(payload, "query") else {
        return err("invalid_query", "query is required");
    };
    let terms = parse_terms(query);
    if terms.is_empty() {
        return ok(json!({
            "results": [],
            "libraryExists": true,
            "engine": "substring",
            "complete": true,
            "skipped": [],
        }));
    }
    let limit = payload
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(MAX_SEARCH_RESULTS)
        .clamp(1, MAX_SEARCH_RESULTS);
    let path_prefix = str_field(payload, "pathPrefix").unwrap_or("");
    if path_prefix.contains("..") {
        return err("invalid_path", "pathPrefix must not contain '..'");
    }

    let catalog = match load_catalog(team_id) {
        Ok(c) => c,
        Err(e) => return e,
    };
    let scoped: Vec<CatalogEntry> = catalog
        .into_iter()
        .filter(|e| path_matches_prefix(&e.path, path_prefix))
        .collect();

    let (_fetched, mut skipped) = fetch_for_search(team_id, &scoped, fetcher).await;

    // Reload: a successful fetch moves paths from `known` into `files`.
    let catalog = match load_catalog(team_id) {
        Ok(c) => c,
        Err(e) => return e,
    };

    let mut hits = Vec::new();
    for entry in catalog
        .iter()
        .filter(|e| path_matches_prefix(&e.path, path_prefix))
    {
        if !is_text_path(&entry.path) {
            skipped.push(json!({ "path": entry.path, "reason": "unsupported_type" }));
        } else if entry.size > MAX_TEXT_FILE_BYTES {
            skipped.push(json!({ "path": entry.path, "reason": "too_large" }));
        }

        let abs = abs_path(team_id, &entry.path);
        let content = if entry.materialized || abs.is_file() {
            match read_text_file(&abs) {
                Ok(text) => Some(text),
                Err("too_large") => {
                    skipped.push(json!({ "path": entry.path, "reason": "too_large" }));
                    None
                }
                Err("binary") => {
                    skipped.push(json!({ "path": entry.path, "reason": "binary" }));
                    None
                }
                Err(_) => None,
            }
        } else {
            None
        };

        let title = title_of(&entry.path, content.as_deref());
        let path_lower = lowered(&entry.path);
        let title_lower = lowered(&title);
        let body_lower = content.as_deref().map(lowered);
        let matched = terms.iter().all(|t| {
            find_sub(&path_lower, t).is_some()
                || find_sub(&title_lower, t).is_some()
                || body_lower
                    .as_ref()
                    .is_some_and(|body| find_sub(body, t).is_some())
        });
        if !matched {
            continue;
        }

        let snippet = if let Some(content) = content.as_deref() {
            let chars: Vec<char> = content.chars().collect();
            let lower = lowered(content);
            terms
                .iter()
                .find_map(|t| snippet_around(&chars, &lower, t))
                .unwrap_or_else(|| title.clone())
        } else {
            format!("{} (content not available yet)", entry.path)
        };
        let title_match = terms.iter().any(|t| find_sub(&title_lower, t).is_some());
        hits.push((
            title_match,
            json!({
                "sourceRef": encode_source_ref(&entry.path),
                "path": entry.path,
                "title": title,
                "snippet": snippet,
                "citation": entry.path,
                "contentAvailable": content.is_some(),
                "contentHash": content.as_deref().map(|c| sha256_hex(c.as_bytes())),
            }),
        ));
    }

    hits.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            a.1["path"]
                .as_str()
                .unwrap_or("")
                .cmp(b.1["path"].as_str().unwrap_or(""))
        })
    });
    hits.truncate(limit);
    let results: Vec<Value> = hits.into_iter().map(|(_, v)| v).collect();
    let complete = skipped.iter().all(|s| {
        !matches!(
            s.get("reason").and_then(Value::as_str),
            Some("fetch_budget" | "fetch_failed" | "fetch_timeout")
        )
    });

    ok(json!({
        "results": results,
        "libraryExists": sync_content_root(team_id).join("documents").exists()
            || !catalog.is_empty(),
        "engine": "substring",
        "complete": complete,
        "skipped": skipped,
    }))
}

fn collect_refs(payload: &Value) -> Vec<String> {
    if let Some(arr) = payload.get("sourceRefs").and_then(Value::as_array) {
        return arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
    }
    if let Some(one) = str_field(payload, "sourceRef") {
        return vec![one.to_string()];
    }
    if let Some(one) = str_field(payload, "path") {
        return vec![one.to_string()];
    }
    Vec::new()
}

async fn ensure_materialized(
    team_id: &str,
    path: &str,
    entry: &CatalogEntry,
    fetcher: &dyn DocumentFetcher,
) -> Result<(), &'static str> {
    if entry.size > MAX_TEXT_FILE_BYTES {
        return Err("too_large");
    }
    if !is_text_path(path) {
        return Err("unsupported_type");
    }
    let abs = abs_path(team_id, path);
    if abs.is_file() {
        return Ok(());
    }
    if entry.materialized {
        return Err("not_found");
    }
    match tokio::time::timeout(FETCH_TIMEOUT, fetcher.fetch(team_id, &[path.to_string()])).await {
        Ok(Ok(_)) if abs_path(team_id, path).is_file() => Ok(()),
        Ok(Ok(_)) => Err("not_found"),
        Ok(Err(_)) => Err("fetch_failed"),
        Err(_) => Err("fetch_timeout"),
    }
}

async fn read(team_id: &str, payload: &Value, fetcher: &dyn DocumentFetcher) -> String {
    let refs = collect_refs(payload);
    if refs.is_empty() {
        return err(
            "invalid_query",
            "sourceRefs is required (1–8 paths or doc:v1: refs)",
        );
    }
    if refs.len() > MAX_REFS {
        return err("invalid_query", "sourceRefs is capped at 8");
    }
    let max_chars = payload
        .get("maxChars")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_CHARS)
        .clamp(1, HARD_MAX_CHARS);

    let catalog = match load_catalog(team_id) {
        Ok(c) => c,
        Err(e) => return e,
    };

    let mut chunks = Vec::new();
    let mut omitted = Vec::new();
    let mut used = 0usize;

    for raw in refs {
        let path = match normalize_document_path(&raw) {
            Ok(p) => p,
            Err(reason) => {
                omitted.push(json!({ "sourceRef": raw, "reason": reason }));
                continue;
            }
        };
        // Catalog miss is `not_found` for both "does not exist" and "you
        // cannot see this". Naming the second case would leak the directory.
        let Some(entry) = catalog.iter().find(|e| e.path == path).cloned() else {
            omitted.push(json!({ "sourceRef": raw, "path": path, "reason": "not_found" }));
            continue;
        };
        if let Err(reason) = ensure_materialized(team_id, &path, &entry, fetcher).await {
            omitted.push(json!({ "sourceRef": raw, "path": path, "reason": reason }));
            continue;
        }
        let abs = abs_path(team_id, &path);
        let content = match read_text_file(&abs) {
            Ok(c) => c,
            Err(reason) => {
                omitted.push(json!({ "sourceRef": raw, "path": path, "reason": reason }));
                continue;
            }
        };
        let remaining = max_chars.saturating_sub(used);
        if remaining == 0 {
            omitted.push(json!({ "sourceRef": raw, "path": path, "reason": "budget" }));
            continue;
        }
        let body = if content.chars().count() > remaining {
            content.chars().take(remaining).collect::<String>()
        } else {
            content.clone()
        };
        used += body.chars().count();
        let title = title_of(&path, Some(&content));
        chunks.push(json!({
            "sourceRef": encode_source_ref(&path),
            "path": path,
            "title": title,
            "citation": path,
            "content": body,
            "contentHash": sha256_hex(content.as_bytes()),
        }));
    }

    ok(json!({ "chunks": chunks, "omitted": omitted }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::oss::state::{FileState, ForbiddenPath, KnownFile};
    use crate::test_brand_env::BrandEnvGuard;
    use std::collections::HashMap;
    use std::sync::Mutex;

    const TEAM: &str = "team-docs";

    struct Fixture {
        _home: tempfile::TempDir,
        _guard: BrandEnvGuard,
    }

    impl Fixture {
        fn new() -> Self {
            let home = tempfile::tempdir().unwrap();
            let guard = BrandEnvGuard::set_amuxd_home(home.path());
            std::fs::write(
                home.path().join("daemon.toml"),
                format!("active_team = \"{TEAM}\"\n"),
            )
            .unwrap();
            Self {
                _home: home,
                _guard: guard,
            }
        }

        fn root(&self) -> PathBuf {
            sync_content_root(TEAM)
        }

        fn write_state(&self, state: &LocalSyncState) {
            state.save_at(TEAM).unwrap();
        }

        fn materialize(&self, path: &str, body: &[u8]) {
            let abs = self.root().join(path);
            std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
            std::fs::write(abs, body).unwrap();
        }
    }

    fn empty_state() -> LocalSyncState {
        LocalSyncState::load_at(TEAM).unwrap()
    }

    fn file_state(size: u64) -> FileState {
        FileState {
            synced_version: 1,
            synced_cipher_hash: "c".into(),
            synced_plain_hash: "p".into(),
            local_plain_hash: "p".into(),
            mtime: 1,
            size,
            dirty: false,
            deleted_local: false,
        }
    }

    fn known_file(size: u64) -> KnownFile {
        KnownFile {
            version: 1,
            cipher_hash: "c".into(),
            size,
        }
    }

    struct FakeFetcher {
        files: Mutex<HashMap<String, Vec<u8>>>,
        fetches: Mutex<Vec<String>>,
        fail: bool,
    }

    impl FakeFetcher {
        fn new(files: HashMap<String, Vec<u8>>) -> Self {
            Self {
                files: Mutex::new(files),
                fetches: Mutex::new(Vec::new()),
                fail: false,
            }
        }

        fn failing() -> Self {
            Self {
                files: Mutex::new(HashMap::new()),
                fetches: Mutex::new(Vec::new()),
                fail: true,
            }
        }
    }

    #[async_trait::async_trait]
    impl DocumentFetcher for FakeFetcher {
        async fn fetch(&self, team_id: &str, paths: &[String]) -> Result<u32, String> {
            if self.fail {
                return Err("offline".into());
            }
            let files = self.files.lock().unwrap();
            let mut state = LocalSyncState::load_at(team_id).unwrap();
            let mut n = 0u32;
            for path in paths {
                self.fetches.lock().unwrap().push(path.clone());
                let Some(bytes) = files.get(path) else {
                    continue;
                };
                if !state.known.contains_key(path) {
                    continue;
                }
                let abs = sync_content_root(team_id).join(path);
                std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
                std::fs::write(&abs, bytes).unwrap();
                state
                    .files
                    .insert(path.clone(), file_state(bytes.len() as u64));
                state.known.remove(path);
                n += 1;
            }
            state.save_at(team_id).unwrap();
            Ok(n)
        }
    }

    struct NoFetch;

    #[async_trait::async_trait]
    impl DocumentFetcher for NoFetch {
        async fn fetch(&self, _team_id: &str, _paths: &[String]) -> Result<u32, String> {
            panic!("search/read must not fetch when every allowed file is already local");
        }
    }

    async fn run(payload: Value, fetcher: &dyn DocumentFetcher) -> Value {
        serde_json::from_str(&handle_for_team(TEAM, payload, fetcher).await).unwrap()
    }

    #[tokio::test]
    async fn search_and_read_return_citations_for_allowed_text() {
        let fx = Fixture::new();
        let body = "# 请假制度\n\n年假每年十天。\n";
        fx.materialize("documents/handbook/leave.md", body.as_bytes());
        let mut state = empty_state();
        state.files.insert(
            "documents/handbook/leave.md".into(),
            file_state(body.len() as u64),
        );
        fx.write_state(&state);

        let search = run(json!({ "action": "search", "query": "年假" }), &NoFetch).await;
        assert_eq!(search["ok"], true, "{search}");
        let results = search["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{search}");
        assert_eq!(results[0]["path"], "documents/handbook/leave.md");
        assert_eq!(results[0]["citation"], "documents/handbook/leave.md");
        assert!(results[0]["snippet"].as_str().unwrap().contains("年假"));
        assert_eq!(results[0]["contentAvailable"], true);

        let read = run(
            json!({
                "action": "read",
                "sourceRefs": [results[0]["sourceRef"].clone()],
            }),
            &NoFetch,
        )
        .await;
        assert_eq!(read["ok"], true, "{read}");
        let chunks = read["result"]["chunks"].as_array().unwrap();
        assert_eq!(chunks.len(), 1, "{read}");
        assert!(chunks[0]["content"]
            .as_str()
            .unwrap()
            .contains("年假每年十天"));
        assert_eq!(chunks[0]["citation"], "documents/handbook/leave.md");
        assert_eq!(chunks[0]["title"], "请假制度");
    }

    #[tokio::test]
    async fn acl_hides_files_outside_the_catalog_even_if_they_are_on_disk() {
        let fx = Fixture::new();
        fx.materialize(
            "documents/财务/工资.md",
            "# 工资\n\n机密薪资数字 99999。\n".as_bytes(),
        );
        fx.materialize(
            "documents/handbook/leave.md",
            "# 请假\n\n年假每年十天。\n".as_bytes(),
        );
        let mut state = empty_state();
        // Only the handbook is in this member's ACL-filtered catalog.
        state
            .files
            .insert("documents/handbook/leave.md".into(), file_state(32));
        fx.write_state(&state);

        let search = run(json!({ "action": "search", "query": "机密薪资" }), &NoFetch).await;
        assert_eq!(search["ok"], true, "{search}");
        assert!(
            search["result"]["results"].as_array().unwrap().is_empty(),
            "restricted content must not leak through search: {search}"
        );
        let dumped = search.to_string();
        assert!(
            !dumped.contains("财务") && !dumped.contains("工资") && !dumped.contains("99999"),
            "denied directory names must not appear: {dumped}"
        );

        let read = run(
            json!({
                "action": "read",
                "sourceRefs": ["documents/财务/工资.md"],
            }),
            &NoFetch,
        )
        .await;
        assert_eq!(read["ok"], true, "{read}");
        assert!(read["result"]["chunks"].as_array().unwrap().is_empty());
        assert_eq!(read["result"]["omitted"][0]["reason"], "not_found");
        let dumped = read.to_string();
        assert!(
            !dumped.contains("99999"),
            "denied file body must not leak: {dumped}"
        );
    }

    #[tokio::test]
    async fn forbidden_catalog_entries_are_not_searchable() {
        let fx = Fixture::new();
        fx.materialize(
            "documents/人事/档案.md",
            "# 档案\n\n内部人事记录。\n".as_bytes(),
        );
        let mut state = empty_state();
        state
            .files
            .insert("documents/人事/档案.md".into(), file_state(32));
        state.forbidden.insert(
            "documents/人事/档案.md".into(),
            ForbiddenPath {
                last_tried_at: now_secs(),
                reason: "PathForbidden".into(),
            },
        );
        fx.write_state(&state);

        let search = run(json!({ "action": "search", "query": "人事记录" }), &NoFetch).await;
        assert!(search["result"]["results"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn search_and_read_fetch_cloud_only_files_on_demand() {
        let fx = Fixture::new();
        let body = "# 报销\n\n差旅报销须在三十日内提交。\n";
        let mut state = empty_state();
        state.known.insert(
            "documents/finance/expense.md".into(),
            known_file(body.len() as u64),
        );
        fx.write_state(&state);

        let mut files = HashMap::new();
        files.insert(
            "documents/finance/expense.md".into(),
            body.as_bytes().to_vec(),
        );
        let fetcher = FakeFetcher::new(files);

        let search = run(json!({ "action": "search", "query": "差旅报销" }), &fetcher).await;
        assert_eq!(search["ok"], true, "{search}");
        let results = search["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{search}");
        assert_eq!(results[0]["path"], "documents/finance/expense.md");
        assert_eq!(results[0]["contentAvailable"], true);
        assert!(
            fetcher
                .fetches
                .lock()
                .unwrap()
                .iter()
                .any(|p| p == "documents/finance/expense.md"),
            "cloud-only file must be fetched before content search"
        );

        // A second machine that never downloaded the file still gets the same
        // answer once fetch is allowed — that is the consistency this exists for.
        let read = run(
            json!({
                "action": "read",
                "sourceRefs": ["documents/finance/expense.md"],
            }),
            &fetcher,
        )
        .await;
        assert_eq!(
            read["result"]["chunks"].as_array().unwrap().len(),
            1,
            "{read}"
        );
        assert!(read["result"]["chunks"][0]["content"]
            .as_str()
            .unwrap()
            .contains("三十日"));
    }

    #[tokio::test]
    async fn read_fetches_a_cloud_only_file_the_search_budget_left_behind() {
        let fx = Fixture::new();
        let body = "only-on-read 独特口径\n";
        let mut state = empty_state();
        state.known.insert(
            "documents/handbook/later.md".into(),
            known_file(body.len() as u64),
        );
        fx.write_state(&state);
        let mut files = HashMap::new();
        files.insert(
            "documents/handbook/later.md".into(),
            body.as_bytes().to_vec(),
        );
        let fetcher = FakeFetcher::new(files);

        let read = run(
            json!({
                "action": "read",
                "path": "handbook/later.md",
            }),
            &fetcher,
        )
        .await;
        assert_eq!(read["ok"], true, "{read}");
        assert!(read["result"]["chunks"][0]["content"]
            .as_str()
            .unwrap()
            .contains("独特口径"));
    }

    #[tokio::test]
    async fn oversized_and_binary_files_are_refused() {
        let fx = Fixture::new();
        let huge = vec![b'a'; (MAX_TEXT_FILE_BYTES as usize) + 8];
        fx.materialize("documents/handbook/huge.md", &huge);
        fx.materialize("documents/handbook/scan.bin", b"\x00\x01\x02binary");
        let mut state = empty_state();
        state.files.insert(
            "documents/handbook/huge.md".into(),
            file_state(huge.len() as u64),
        );
        state
            .files
            .insert("documents/handbook/scan.bin".into(), file_state(10));
        fx.write_state(&state);

        let oversized = run(
            json!({
                "action": "read",
                "sourceRefs": ["documents/handbook/huge.md"],
            }),
            &NoFetch,
        )
        .await;
        assert_eq!(oversized["result"]["omitted"][0]["reason"], "too_large");

        let binary = run(
            json!({
                "action": "read",
                "sourceRefs": ["documents/handbook/scan.bin"],
            }),
            &NoFetch,
        )
        .await;
        assert_eq!(binary["result"]["omitted"][0]["reason"], "unsupported_type");

        let search = run(json!({ "action": "search", "query": "handbook" }), &NoFetch).await;
        let skipped = search["result"]["skipped"].as_array().unwrap();
        let reasons: Vec<&str> = skipped
            .iter()
            .filter_map(|s| s["reason"].as_str())
            .collect();
        assert!(reasons.contains(&"too_large"), "{search}");
        assert!(reasons.contains(&"unsupported_type"), "{search}");
    }

    #[tokio::test]
    async fn path_prefix_scopes_search_and_traversal_is_rejected() {
        let fx = Fixture::new();
        fx.materialize("documents/handbook/leave.md", "年假制度\n".as_bytes());
        fx.materialize("documents/finance/expense.md", "年假不是报销\n".as_bytes());
        let mut state = empty_state();
        state
            .files
            .insert("documents/handbook/leave.md".into(), file_state(16));
        state
            .files
            .insert("documents/finance/expense.md".into(), file_state(20));
        fx.write_state(&state);

        let scoped = run(
            json!({
                "action": "search",
                "query": "年假",
                "pathPrefix": "handbook/",
            }),
            &NoFetch,
        )
        .await;
        let results = scoped["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{scoped}");
        assert_eq!(results[0]["path"], "documents/handbook/leave.md");

        let escaped = run(
            json!({
                "action": "read",
                "sourceRefs": ["documents/../knowledge/secret.md"],
            }),
            &NoFetch,
        )
        .await;
        assert_eq!(escaped["result"]["omitted"][0]["reason"], "invalid_path");
    }

    #[tokio::test]
    async fn fetch_failure_does_not_invent_content() {
        let fx = Fixture::new();
        let mut state = empty_state();
        state
            .known
            .insert("documents/handbook/cloud.md".into(), known_file(12));
        fx.write_state(&state);

        let search = run(
            json!({ "action": "search", "query": "cloud" }),
            &FakeFetcher::failing(),
        )
        .await;
        assert_eq!(search["ok"], true, "{search}");
        assert_eq!(search["result"]["complete"], false);
        // Filename can still match; the body must not be fabricated.
        let results = search["result"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1, "{search}");
        assert_eq!(results[0]["contentAvailable"], false);

        let read = run(
            json!({
                "action": "read",
                "sourceRefs": ["documents/handbook/cloud.md"],
            }),
            &FakeFetcher::failing(),
        )
        .await;
        assert_eq!(read["result"]["omitted"][0]["reason"], "fetch_failed");
    }
}
