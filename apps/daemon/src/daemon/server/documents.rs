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
//! files on demand (with size / count / timeout guardrails), and return
//! citations. PDF and Office files are searched by their extracted text, which
//! comes from the same index the desktop's 资料库 search uses. A guessed path that is not in the catalog is `not_found`; the
//! reply never names a restricted directory.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::config::{global_team_store::sync_content_root, layout};
use crate::documents_search::{self, MAX_BODY_CHARS, MAX_EXTRACT_BYTES};
use crate::knowledge::read_offset;
use crate::knowledge::text_match::{self, Text};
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
/// The same for PDF and Office files, which are fetched after the text files so
/// a slow link never costs a search the small ones.
const MAX_FETCH_OFFICE_BYTES: u64 = MAX_EXTRACT_BYTES;
/// `skipped` is for the model to read; a library of photos must not fill it.
const MAX_SKIPPED_LISTED: usize = 20;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

const TEXT_EXTENSIONS: &[&str] = &[
    "md", "txt", "csv", "tsv", "json", "yaml", "yml", "xml", "html", "htm", "log", "rst",
];

/// Formats `documents_search` can pull a text layer out of.
const OFFICE_EXTENSIONS: &[&str] = &["pdf", "docx", "docm", "xlsx", "xlsm", "pptx", "pptm"];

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

fn has_extension(path: &str, allowed: &[&str]) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| allowed.iter().any(|ok| e.eq_ignore_ascii_case(ok)))
}

fn is_text_path(path: &str) -> bool {
    has_extension(path, TEXT_EXTENSIONS)
}

fn is_office_path(path: &str) -> bool {
    has_extension(path, OFFICE_EXTENSIONS)
}

/// Why this file's content cannot be opened, judged by name and size alone.
fn refusal(path: &str, size: u64) -> Option<&'static str> {
    let cap = if is_text_path(path) {
        MAX_TEXT_FILE_BYTES
    } else if is_office_path(path) {
        MAX_EXTRACT_BYTES
    } else {
        return Some("unsupported_type");
    };
    (size > cap).then_some("too_large")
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

/// A Markdown file's heading, or the file name. In a CSV, a script or a YAML
/// file a line that starts with `#` is a comment.
fn title_of(path: &str, content: Option<&str>) -> String {
    if let Some(content) = content.filter(|_| has_extension(path, &["md"])) {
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

fn read_text_file(path: &Path) -> Result<Content, &'static str> {
    let bytes = std::fs::read(path).map_err(|_| "not_found")?;
    if bytes.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err("too_large");
    }
    Ok(Content {
        text: documents_search::decode_text(&bytes).ok_or("binary")?,
        hash: sha256_hex(&bytes),
        incomplete: None,
    })
}

/// What a file says, and the hash of the file it was read from.
struct Content {
    text: String,
    hash: String,
    /// What `text` lacks, for the model to read. `None` when it is all there.
    incomplete: Option<String>,
}

fn missing_text(truncated: bool, unread_pages: usize) -> Option<String> {
    let mut parts = Vec::new();
    if truncated {
        parts.push(format!(
            "only the first {MAX_BODY_CHARS} characters of this file can be read; it goes on after them"
        ));
    }
    if unread_pages > 0 {
        parts.push(format!(
            "{unread_pages} page(s) have text in a font that could not be read"
        ));
    }
    (!parts.is_empty()).then(|| parts.join("; "))
}

fn read_office_file(sync_path: &str, abs: &Path) -> Result<Content, &'static str> {
    let bytes = std::fs::read(abs).map_err(|_| "not_found")?;
    if bytes.len() as u64 > MAX_EXTRACT_BYTES {
        return Err("too_large");
    }
    let extracted = documents_search::extract_bytes(sync_path, &bytes);
    if extracted.body.trim().is_empty() {
        return Err("no_text");
    }
    Ok(Content {
        text: extracted.body,
        hash: sha256_hex(&bytes),
        incomplete: missing_text(extracted.truncated, extracted.unread_pages),
    })
}

fn read_content(sync_path: &str, abs: &Path) -> Result<Content, &'static str> {
    if is_office_path(sync_path) {
        return read_office_file(sync_path, abs);
    }
    read_text_file(abs)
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

/// Fetch unfetched files the search is allowed to open until the count or byte
/// budget is spent. Files whose path matches the query go first whatever their
/// format, then text files, then smallest first.
async fn fetch_for_search(
    team_id: &str,
    catalog: &[CatalogEntry],
    terms: &[text_match::Term],
    fetcher: &dyn DocumentFetcher,
) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + FETCH_TIMEOUT;
    let mut skipped = Vec::new();
    let mut candidates: Vec<(bool, bool, &CatalogEntry)> = catalog
        .iter()
        .filter(|e| !e.materialized && refusal(&e.path, e.size).is_none())
        .map(|e| {
            let path = Text::new(&e.path);
            let named = terms
                .iter()
                .any(|t| t.hit(&[&path]) != text_match::Hit::None);
            (!named, is_office_path(&e.path), e)
        })
        .collect();
    candidates.sort_by(|(a_other, a_office, a), (b_other, b_office, b)| {
        (a_other, a_office, a.size, &a.path).cmp(&(b_other, b_office, b.size, &b.path))
    });

    // Chosen together: sixteen unrelated notes must not use up the budget of
    // the one PDF the question names.
    let mut count = 0usize;
    let mut text_files = (Vec::new(), 0u64, MAX_FETCH_BYTES);
    let mut office_files = (Vec::new(), 0u64, MAX_FETCH_OFFICE_BYTES);
    for (_, office, entry) in candidates {
        let (paths, bytes, budget) = if office {
            &mut office_files
        } else {
            &mut text_files
        };
        if count >= MAX_FETCH_FILES || bytes.saturating_add(entry.size) > *budget {
            skipped.push(json!({ "path": entry.path, "reason": "fetch_budget" }));
            continue;
        }
        *bytes = bytes.saturating_add(entry.size);
        count += 1;
        paths.push(entry.path.clone());
    }

    for to_fetch in [text_files.0, office_files.0] {
        if to_fetch.is_empty() {
            continue;
        }
        let (reason, detail) =
            match tokio::time::timeout_at(deadline, fetcher.fetch(team_id, &to_fetch)).await {
                Ok(Ok(_)) => continue,
                Ok(Err(e)) => ("fetch_failed", Some(e)),
                Err(_) => ("fetch_timeout", None),
            };
        for path in &to_fetch {
            skipped.push(match &detail {
                Some(detail) => json!({ "path": path, "reason": reason, "detail": detail }),
                None => json!({ "path": path, "reason": reason }),
            });
        }
    }
    skipped
}

/// Extracted text of every PDF and Office file on this device, by sync path,
/// and whether that is all of them.
///
/// From the persisted index: extracting a library's worth of PDFs again on
/// each search would take minutes. While it is being built, the files it has
/// not come to are missing here.
async fn office_contents(
    team_id: &str,
    catalog: &[CatalogEntry],
) -> (HashMap<String, Content>, bool) {
    if !catalog.iter().any(|e| is_office_path(&e.path)) {
        return (HashMap::new(), true);
    }
    let team = team_id.to_string();
    let index = tokio::task::spawn_blocking(move || {
        documents_search::extracted_texts(&team, is_office_path)
    })
    .await;
    match index {
        Ok(Ok((texts, finished))) => {
            let contents = texts
                .into_iter()
                .map(|t| {
                    let content = Content {
                        incomplete: missing_text(t.truncated, t.unread_pages),
                        text: t.text,
                        hash: t.hash,
                    };
                    (t.path, content)
                })
                .collect();
            (contents, finished)
        }
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "documents index unavailable; searching text files only");
            (HashMap::new(), true)
        }
        Err(e) => {
            tracing::warn!(error = %e, "documents index task failed");
            (HashMap::new(), true)
        }
    }
}

async fn search(team_id: &str, payload: &Value, fetcher: &dyn DocumentFetcher) -> String {
    let Some(query) = str_field(payload, "query") else {
        return err("invalid_query", "query is required");
    };
    let terms = text_match::parse_query(query);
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

    let scoped = |catalog: Vec<CatalogEntry>| -> Vec<CatalogEntry> {
        catalog
            .into_iter()
            .filter(|e| path_matches_prefix(&e.path, path_prefix))
            .collect()
    };
    let before = match load_catalog(team_id) {
        Ok(c) => scoped(c),
        Err(e) => return e,
    };
    let skipped = fetch_for_search(team_id, &before, &terms, fetcher).await;

    // Reload: a successful fetch moves paths from `known` into `files`.
    let catalog = match load_catalog(team_id) {
        Ok(c) => c,
        Err(e) => return e,
    };
    let library_exists =
        sync_content_root(team_id).join("documents").exists() || !catalog.is_empty();
    let catalog = scoped(catalog);
    let (office, index_finished) = office_contents(team_id, &catalog).await;
    let scan = Scan {
        team_id: team_id.to_string(),
        terms,
        limit,
        library_exists,
        catalog,
        office,
        index_finished,
        skipped,
    };
    // Reads every text file in the library, so not on the async executor.
    tokio::task::spawn_blocking(move || scan.run())
        .await
        .unwrap_or_else(|e| err("search_failed", format!("documents search failed: {e}")))
}

/// What is left of a search once the files are here: read, score, rank.
struct Scan {
    team_id: String,
    terms: Vec<text_match::Term>,
    limit: usize,
    library_exists: bool,
    catalog: Vec<CatalogEntry>,
    office: HashMap<String, Content>,
    index_finished: bool,
    skipped: Vec<Value>,
}

impl Scan {
    fn run(self) -> String {
        let Self {
            team_id,
            terms,
            limit,
            library_exists,
            catalog,
            mut office,
            index_finished,
            mut skipped,
        } = self;
        let no_headings = Text::new("");
        let mut hits = Vec::new();
        for entry in &catalog {
            let abs = abs_path(&team_id, &entry.path);
            let on_disk = entry.materialized || abs.is_file();
            let content = if let Some(reason) = refusal(&entry.path, entry.size) {
                Err(Some(reason))
            } else if !on_disk {
                Err(None)
            } else if is_office_path(&entry.path) {
                match office.remove(&entry.path) {
                    Some(c) if !c.text.trim().is_empty() => Ok(c),
                    None if !index_finished => Err(Some("indexing")),
                    _ => Err(Some("no_text")),
                }
            } else {
                read_content(&entry.path, &abs).map_err(|r| (r != "not_found").then_some(r))
            };
            let (content, unread) = match content {
                Ok(content) => (Some(content), None),
                Err(reason) => (None, reason),
            };
            if let Some(reason) = unread {
                skipped.push(json!({ "path": entry.path, "reason": reason }));
            }
            let incomplete = content.as_ref().and_then(|c| c.incomplete.clone());
            if let Some(detail) = &incomplete {
                skipped.push(json!({ "path": entry.path, "reason": "partly_read", "detail": detail }));
            }

            let title = title_of(&entry.path, content.as_ref().map(|c| c.text.as_str()));
            let body = Text::new(content.as_ref().map(|c| c.text.as_str()).unwrap_or(""));
            let Some(score) = text_match::score(
                &terms,
                &Text::new(&title),
                &no_headings,
                &body,
                Some(&Text::new(&entry.path)),
            ) else {
                continue;
            };
            let snippet = if content.is_some() {
                text_match::locate(&terms, &body, 0)
                    .map(|range| text_match::snippet(&body, range, SNIPPET_RADIUS, "", ""))
                    .unwrap_or_else(|| title.clone())
            } else if let Some(reason) = unread {
                format!("{} (content cannot be read: {reason})", entry.path)
            } else {
                format!("{} (content not available yet)", entry.path)
            };
            hits.push((
                score,
                json!({
                    "sourceRef": encode_source_ref(&entry.path),
                    "path": entry.path,
                    "title": title,
                    "snippet": snippet,
                    "citation": entry.path,
                    "contentAvailable": content.is_some(),
                    "contentHash": content.map(|c| c.hash),
                    "incomplete": incomplete,
                }),
            ));
        }

        let partial = text_match::rank(&mut hits, catalog.len());
        let total = hits.len();
        hits.truncate(limit);
        let results: Vec<Value> = hits.into_iter().map(|(_, v)| v).collect();
        let complete = skipped.iter().all(|s| {
            !matches!(
                s.get("reason").and_then(Value::as_str),
                Some("fetch_budget" | "fetch_failed" | "fetch_timeout" | "indexing")
            )
        });
        let skipped_total = skipped.len();
        skipped.truncate(MAX_SKIPPED_LISTED);

        ok(json!({
            "results": results,
            "libraryExists": library_exists,
            "engine": "substring",
            "totalMatches": total,
            "partial": partial,
            "complete": complete,
            "skipped": skipped,
            "skippedTotal": skipped_total,
        }))
    }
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
    if let Some(reason) = refusal(path, entry.size) {
        return Err(reason);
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

    let offset = match read_offset(payload, refs.len()) {
        Ok(n) => n,
        Err(e) => return e,
    };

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
        // Taking the text out of a large PDF is seconds of work.
        let content = {
            let path = path.clone();
            tokio::task::spawn_blocking(move || read_content(&path, &abs))
                .await
                .unwrap_or(Err("unreadable"))
        };
        let content = match content {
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
        let part = text_match::slice(&content.text, offset, remaining);
        if part.text.is_empty() && offset > 0 {
            omitted.push(json!({ "sourceRef": raw, "path": path, "reason": "past_end" }));
            continue;
        }
        used += part.text.chars().count();
        let title = title_of(&path, Some(&content.text));
        chunks.push(json!({
            "sourceRef": encode_source_ref(&path),
            "path": path,
            "title": title,
            "citation": path,
            "content": part.text,
            // The last part of a file whose text was cut is not its end.
            "truncated": part.next_offset.is_some() || content.incomplete.is_some(),
            "nextOffset": part.next_offset,
            "totalChars": part.total_chars,
            "contentHash": content.hash,
            "incomplete": content.incomplete,
        }));
    }

    ok(json!({ "chunks": chunks, "omitted": omitted }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::oss::state::{FileState, ForbiddenPath, KnownFile};
    use crate::test_brand_env::BrandEnvGuard;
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
    async fn a_file_the_question_names_is_fetched_before_unrelated_notes() {
        let fx = Fixture::new();
        let bytes = docx("住宿上限每晚五百元");
        let mut state = empty_state();
        let mut files = HashMap::new();
        for i in 0..MAX_FETCH_FILES + 4 {
            let path = format!("documents/notes/{i:02}.md");
            state.known.insert(path.clone(), known_file(4));
            files.insert(path, b"memo".to_vec());
        }
        let policy = "documents/finance/差旅制度.docx";
        state
            .known
            .insert(policy.into(), known_file(bytes.len() as u64));
        files.insert(policy.into(), bytes);
        fx.write_state(&state);
        let fetcher = FakeFetcher::new(files);

        let search = run(json!({ "action": "search", "query": "差旅制度" }), &fetcher).await;
        let hit = &search["result"]["results"][0];
        assert_eq!(hit["path"], policy, "{search}");
        assert_eq!(hit["contentAvailable"], true, "{search}");
        assert_eq!(fetcher.fetches.lock().unwrap().len(), MAX_FETCH_FILES);
    }

    #[tokio::test]
    async fn a_gbk_csv_is_searched_and_read() {
        let fx = Fixture::new();
        let (bytes, _, _) = encoding_rs::GBK.encode("# 名单\n张三,财务部");
        fx.materialize("documents/hr/名单.csv", &bytes);
        let mut state = empty_state();
        state.files.insert(
            "documents/hr/名单.csv".into(),
            file_state(bytes.len() as u64),
        );
        fx.write_state(&state);

        let search = run(json!({ "action": "search", "query": "张三" }), &NoFetch).await;
        let hit = &search["result"]["results"][0];
        assert_eq!(hit["title"], "名单.csv", "{search}");
        assert_eq!(hit["contentHash"], sha256_hex(&bytes));
        let read = run(
            json!({ "action": "read", "sourceRefs": [hit["sourceRef"]] }),
            &NoFetch,
        )
        .await;
        let content = read["result"]["chunks"][0]["content"].as_str().unwrap();
        assert!(content.contains("张三,财务部"), "{read}");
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

    fn docx(text: &str) -> Vec<u8> {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut buf);
        zip.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        write!(zip, "<w:document><w:t>{text}</w:t></w:document>").unwrap();
        zip.finish().unwrap();
        buf.into_inner()
    }

    #[tokio::test]
    async fn office_bodies_are_searched_and_read_after_a_fetch() {
        let fx = Fixture::new();
        let bytes = docx("差旅住宿上限每晚五百元");
        let mut state = empty_state();
        state.known.insert(
            "documents/finance/policy.docx".into(),
            known_file(bytes.len() as u64),
        );
        fx.write_state(&state);
        let fetcher = FakeFetcher::new(HashMap::from([(
            "documents/finance/policy.docx".to_string(),
            bytes.clone(),
        )]));

        let search = run(
            json!({ "action": "search", "query": "住宿上限是多少" }),
            &fetcher,
        )
        .await;
        let hit = &search["result"]["results"][0];
        assert_eq!(hit["path"], "documents/finance/policy.docx", "{search}");
        assert_eq!(hit["contentHash"], sha256_hex(&bytes));
        assert!(hit["snippet"].as_str().unwrap().contains("住宿上限"));

        let read = run(
            json!({ "action": "read", "sourceRefs": [hit["sourceRef"]], "maxChars": 4 }),
            &NoFetch,
        )
        .await;
        let chunk = &read["result"]["chunks"][0];
        assert_eq!(chunk["content"], "差旅住宿", "{read}");
        assert_eq!(chunk["truncated"], true);
        assert_eq!(chunk["nextOffset"], 4);
        assert_eq!(chunk["contentHash"], hit["contentHash"]);
    }

    #[tokio::test]
    async fn the_end_of_a_cut_file_is_not_the_end_of_the_file() {
        let fx = Fixture::new();
        let bytes = docx(&"住宿上限".repeat(MAX_BODY_CHARS / 4 + 1));
        fx.materialize("documents/long.docx", &bytes);
        let mut state = empty_state();
        state
            .files
            .insert("documents/long.docx".into(), file_state(bytes.len() as u64));
        fx.write_state(&state);

        let read = run(
            json!({ "action": "read", "sourceRef": "documents/long.docx",
                    "offset": MAX_BODY_CHARS - 4 }),
            &NoFetch,
        )
        .await;
        let chunk = &read["result"]["chunks"][0];
        assert_eq!(chunk["nextOffset"], Value::Null, "{read}");
        assert_eq!(chunk["truncated"], true, "{read}");
        assert!(chunk["incomplete"].as_str().unwrap().contains("200000"));

        let search = run(json!({ "action": "search", "query": "餐补" }), &NoFetch).await;
        assert_eq!(
            search["result"]["skipped"][0]["reason"], "partly_read",
            "{search}"
        );
    }

    /// The index holds every file on disk. Only the catalog decides what this
    /// member may see.
    #[tokio::test]
    async fn acl_hides_office_files_outside_the_catalog() {
        let fx = Fixture::new();
        fx.materialize("documents/财务/工资.docx", &docx("机密薪资 99999"));
        fx.materialize("documents/handbook/leave.docx", &docx("年假十天"));
        let mut state = empty_state();
        state
            .files
            .insert("documents/handbook/leave.docx".into(), file_state(32));
        fx.write_state(&state);

        let search = run(json!({ "action": "search", "query": "机密薪资" }), &NoFetch).await;
        assert_eq!(search["ok"], true, "{search}");
        let dumped = search.to_string();
        assert!(
            !dumped.contains("财务") && !dumped.contains("99999"),
            "{dumped}"
        );
        let read = run(
            json!({ "action": "read", "sourceRefs": ["documents/财务/工资.docx"] }),
            &NoFetch,
        )
        .await;
        assert_eq!(read["result"]["omitted"][0]["reason"], "not_found");
    }

    #[tokio::test]
    async fn a_scan_without_text_says_so() {
        let fx = Fixture::new();
        fx.materialize("documents/scan.pdf", b"%PDF-1.4\n%%EOF\n");
        let mut state = empty_state();
        state
            .files
            .insert("documents/scan.pdf".into(), file_state(15));
        fx.write_state(&state);
        let read = run(
            json!({ "action": "read", "sourceRefs": ["documents/scan.pdf"] }),
            &NoFetch,
        )
        .await;
        assert_eq!(read["result"]["omitted"][0]["reason"], "no_text");
        let search = run(json!({ "action": "search", "query": "scan" }), &NoFetch).await;
        assert_eq!(search["result"]["results"][0]["contentAvailable"], false);
        assert_eq!(search["result"]["skipped"][0]["reason"], "no_text");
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
