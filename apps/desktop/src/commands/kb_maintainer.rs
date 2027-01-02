use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::Mutex;
use std::thread;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};

use crate::process_util::CommandNoWindow;

const ALLOWED_EXTENSIONS: &[&str] = &[
    "md", "txt", "html", "htm", "csv", "json", "yaml", "yml", "pdf", "doc", "docx", "pptx", "xlsx",
    "png", "jpg", "jpeg", "webp",
];

#[derive(Debug, Clone)]
struct ActiveRun {
    run_id: String,
    team_id: String,
    input_path: PathBuf,
    lock_path: PathBuf,
    requires_cost_acceptance: bool,
}

#[derive(Default)]
pub struct KbMaintainerState {
    active: Mutex<Option<ActiveRun>>,
}

impl KbMaintainerState {
    fn set_active(&self, run: ActiveRun) -> Result<(), String> {
        let mut active = self
            .active
            .lock()
            .map_err(|_| "Wiki maintenance state is unavailable".to_string())?;
        if active.is_some() {
            return Err("A Wiki maintenance run is already active on this computer.".to_string());
        }
        *active = Some(run);
        Ok(())
    }

    fn take_for_publish(&self, run_id: &str) -> Result<ActiveRun, String> {
        let mut active = self
            .active
            .lock()
            .map_err(|_| "Wiki maintenance state is unavailable".to_string())?;
        let matches = active
            .as_ref()
            .map(|run| run.run_id == run_id)
            .unwrap_or(false);
        if !matches {
            return Err(
                "This Wiki summary is no longer active. Run maintenance again.".to_string(),
            );
        }
        active
            .take()
            .ok_or_else(|| "This Wiki summary is no longer active.".to_string())
    }

    fn clear(&self, run_id: &str) {
        if let Ok(mut active) = self.active.lock() {
            if active
                .as_ref()
                .map(|run| run.run_id == run_id)
                .unwrap_or(false)
            {
                *active = None;
            }
        }
    }

    fn set_requires_cost_acceptance(&self, run_id: &str, required: bool) -> Result<(), String> {
        let mut active = self
            .active
            .lock()
            .map_err(|_| "Wiki maintenance state is unavailable".to_string())?;
        let run = active
            .as_mut()
            .filter(|run| run.run_id == run_id)
            .ok_or_else(|| "This Wiki summary is no longer active.".to_string())?;
        run.requires_cost_acceptance = required;
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownDocument {
    path: String,
    version: u64,
    size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareRequest {
    team_id: String,
    source_directories: Vec<String>,
    #[serde(default)]
    expected_generation: u64,
    #[serde(default = "default_config_version")]
    config_version: u64,
    #[serde(default)]
    compiler_model: Option<String>,
    acl_prefixes: Vec<String>,
    known: Vec<KnownDocument>,
    #[serde(default)]
    vision_choice: Option<String>,
    /// documents path → "profile" | "segment" | "skip", answered in the
    /// large-file step. The runner re-checks each choice against the options
    /// it offered, so an unknown value only asks again.
    #[serde(default)]
    large_source_choices: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeSource {
    path: String,
    chars: usize,
    limit: usize,
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encoding: Option<String>,
    parts: usize,
    max_parts: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    options: Vec<String>,
    default_choice: String,
}

fn default_config_version() -> u64 {
    1
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDirectory {
    path: String,
    label: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceNode {
    path: String,
    label: String,
    kind: String,
    children: Vec<SourceNode>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverResponse {
    directories: Vec<SourceDirectory>,
    nodes: Vec<SourceNode>,
    /// Files inside a Documents folder whose extension the compiler will not read.
    unsupported: Vec<String>,
}

/// Written by `desktop-runner.js` after each compile.
const REVIEWED_SOURCES: &str = "state/reviewed-sources.json";

/// A lint finding that does not stop a publish.
#[derive(Debug, Serialize, Deserialize)]
pub struct QualityWarning {
    kind: String,
    detail: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareSummary {
    run_id: String,
    node_id: String,
    base_tree_hash: Option<String>,
    target_commit: String,
    target_tree_hash: String,
    source_count: usize,
    #[serde(default)]
    retract_count: usize,
    #[serde(default)]
    restricted_prefixes: Vec<String>,
    #[serde(default)]
    restricted_folder_count: usize,
    #[serde(default)]
    restricted_retract_count: usize,
    added: usize,
    updated: usize,
    deleted: usize,
    failed: usize,
    vision_pages: usize,
    estimated_cost: Option<f64>,
    currency: String,
    can_publish: bool,
    blockers: Vec<String>,
    #[serde(default)]
    warnings: Vec<QualityWarning>,
    #[serde(default)]
    needs_vision_acceptance: bool,
    #[serde(default)]
    large_sources: Vec<LargeSource>,
    #[serde(default)]
    needs_large_source_decision: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishResult {
    sync_status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointUploadRequest {
    team_id: String,
    checkpoint_path: PathBuf,
    url: String,
    sha256: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreRequest {
    team_id: String,
    url: String,
    sha256: String,
    size: u64,
    published_commit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCheckpointStatus {
    generation: u64,
    manifest: Option<Value>,
    published_commit: Option<String>,
}

fn safe_team_id(team_id: &str) -> Result<&str, String> {
    let valid = !team_id.is_empty()
        && team_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-');
    valid
        .then_some(team_id)
        .ok_or_else(|| "Invalid team id.".to_string())
}

fn is_protected_segment(part: &str) -> bool {
    matches!(
        part,
        "_secrets" | ".git" | "personnel" | "discipline" | "insurance"
    )
}

fn allowed_extension(name: &str) -> bool {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext)
        .unwrap_or("")
        .to_ascii_lowercase();
    !ext.is_empty() && name.len() > ext.len() + 1 && ALLOWED_EXTENSIONS.contains(&ext.as_str())
}

fn normalize_source_directory(input: &str) -> Result<String, String> {
    let normalized = input.replace('\\', "/");
    if !normalized.starts_with("documents/") {
        return Err("Source folders must be inside team documents.".to_string());
    }
    if normalized
        .split('/')
        .any(|part| part == ".." || part == "." || part.is_empty() && !normalized.ends_with('/'))
    {
        return Err("Source folder contains an unsafe path.".to_string());
    }
    let relative = normalized.trim_start_matches("documents/");
    if relative.is_empty() {
        return Err(
            "Files placed directly in Documents are not a Wiki source. Choose a folder inside Documents."
                .to_string(),
        );
    }
    if relative.split('/').any(is_protected_segment) {
        return Err("This folder is protected and cannot be used as a Wiki source.".to_string());
    }
    let mut out = normalized.trim_end_matches('/').to_string();
    out.push('/');
    Ok(out)
}

/// A maintain source is a folder inside Documents (`documents/a/b/`) or one
/// file (`documents/a/b/note.pdf`). The Documents root itself is neither.
fn normalize_source_selection(input: &str) -> Result<String, String> {
    let normalized = input.replace('\\', "/");
    if normalized.ends_with('/') || !normalized.contains('.') {
        return normalize_source_directory(&normalized);
    }
    if !normalized.starts_with("documents/") {
        return Err("Source files must be inside team documents.".to_string());
    }
    if normalized
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == ".." || is_protected_segment(part))
    {
        return Err("Source file contains an unsafe path.".to_string());
    }
    let name = normalized.rsplit('/').next().unwrap_or("");
    if name.starts_with('.') || !allowed_extension(name) {
        return Err("This file type is not a Wiki source.".to_string());
    }
    Ok(normalized)
}

fn team_paths(team_id: &str) -> Result<(PathBuf, PathBuf), String> {
    let team_id = safe_team_id(team_id)?;
    let shared = super::amuxd_home_dir()
        .join("teams")
        .join(team_id)
        .join("shared")
        .join("team-sync");
    Ok((shared.join("documents"), shared.join("knowledge")))
}

fn source_extension(path: &str) -> &str {
    let base = path.rsplit('/').next().unwrap_or(path);
    match base.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < base.len() => &base[dot + 1..],
        _ => "",
    }
}

/// A file sitting directly in Documents is not a source, so it is not listed.
fn is_nested_document_file(path: &str) -> bool {
    let Some(relative) = path.strip_prefix("documents/") else {
        return false;
    };
    !relative.is_empty() && !relative.ends_with('/') && relative.contains('/')
}

/// Files inside a Documents folder whose extension the compiler will not read.
fn unsupported_document_paths<I, S>(paths: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = BTreeSet::new();
    for path in paths {
        let normalized = path.as_ref().replace('\\', "/");
        if !is_nested_document_file(&normalized) {
            continue;
        }
        let ext = source_extension(&normalized);
        if ext.is_empty() || !allowed_extension(&format!("file.{ext}")) {
            out.insert(normalized);
        }
    }
    out.into_iter().collect()
}

fn selection_covers(selection: &str, path: &str) -> bool {
    if selection.ends_with('/') {
        path.starts_with(selection)
    } else {
        path == selection
    }
}

fn insert_known_source(entries: &mut BTreeSet<String>, known: &str) {
    let normalized = known.replace('\\', "/");
    if !normalized.starts_with("documents/") || normalized.contains('\0') {
        return;
    }
    let parts: Vec<&str> = normalized
        .trim_matches('/')
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2
        || parts.iter().any(|part| {
            *part == "." || *part == ".." || is_protected_segment(part) || part.starts_with('.')
        })
    {
        return;
    }
    // Only a trailing slash makes the last segment a folder. A file the compiler
    // cannot read (`video.mp4`) is neither a source nor a folder to select.
    let folder_end = if normalized.ends_with('/') {
        parts.len()
    } else {
        parts.len() - 1
    };
    for end in 2..=folder_end {
        entries.insert(format!("{}/", parts[..end].join("/")));
    }
    let file_name = parts.last().copied().unwrap_or("");
    if folder_end < parts.len() && allowed_extension(file_name) {
        entries.insert(parts.join("/"));
    }
}

fn build_source_tree(entries: &BTreeSet<String>) -> Vec<SourceNode> {
    fn insert_entry(nodes: &mut Vec<SourceNode>, prefix: &str, parts: &[&str], is_folder: bool) {
        if parts.is_empty() {
            return;
        }
        let last = parts.len() == 1;
        let part = parts[0];
        let make_folder = !last || is_folder;
        let path = if make_folder {
            format!("{prefix}/{part}/")
        } else {
            format!("{prefix}/{part}")
        };
        if make_folder {
            let index = nodes
                .iter()
                .position(|node| node.path == path)
                .unwrap_or_else(|| {
                    nodes.push(SourceNode {
                        path: path.clone(),
                        label: part.to_string(),
                        kind: "folder".to_string(),
                        children: Vec::new(),
                    });
                    nodes.len() - 1
                });
            if !last {
                let next_prefix = path.trim_end_matches('/').to_string();
                insert_entry(
                    &mut nodes[index].children,
                    &next_prefix,
                    &parts[1..],
                    is_folder,
                );
            }
        } else if !nodes.iter().any(|node| node.path == path) {
            nodes.push(SourceNode {
                path,
                label: part.to_string(),
                kind: "file".to_string(),
                children: Vec::new(),
            });
        }
    }

    let mut roots = Vec::new();
    for entry in entries {
        let is_folder = entry.ends_with('/');
        let trimmed = entry.trim_end_matches('/');
        let Some(relative) = trimmed.strip_prefix("documents/") else {
            continue;
        };
        let parts: Vec<&str> = relative
            .split('/')
            .filter(|part| !part.is_empty())
            .collect();
        insert_entry(&mut roots, "documents", &parts, is_folder);
    }
    fn finish(nodes: &mut [SourceNode]) {
        for node in nodes.iter_mut() {
            finish(&mut node.children);
        }
        nodes.sort_by(|left, right| {
            let rank = |kind: &str| if kind == "folder" { 0 } else { 1 };
            rank(&left.kind)
                .cmp(&rank(&right.kind))
                .then_with(|| left.label.cmp(&right.label))
                .then_with(|| left.path.cmp(&right.path))
        });
    }
    finish(&mut roots);
    roots
}

#[tauri::command]
pub async fn kb_maintainer_discover(
    team_id: String,
    known_paths: Vec<String>,
) -> Result<DiscoverResponse, String> {
    let (documents_root, _) = team_paths(&team_id)?;
    let (mut entries, mut unsupported) = collect_document_entries(&documents_root)?;
    for path in unsupported_document_paths(&known_paths) {
        unsupported.insert(path);
    }
    for known in known_paths {
        insert_known_source(&mut entries, &known);
    }
    let nodes = build_source_tree(&entries);
    let directories = nodes
        .iter()
        .filter(|node| node.kind == "folder")
        .map(|node| SourceDirectory {
            path: node.path.clone(),
            label: node.label.clone(),
        })
        .collect();
    Ok(DiscoverResponse {
        directories,
        nodes,
        unsupported: unsupported.into_iter().collect(),
    })
}

fn collect_document_entries(root: &Path) -> Result<(BTreeSet<String>, BTreeSet<String>), String> {
    let mut entries = BTreeSet::new();
    let mut unsupported = BTreeSet::new();
    if !root.is_dir() {
        return Ok((entries, unsupported));
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        let read =
            fs::read_dir(&current).map_err(|e| format!("Cannot inspect team documents: {e}"))?;
        for entry in read {
            let entry = entry.map_err(|e| format!("Cannot inspect team documents: {e}"))?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.is_empty()
                || name == "."
                || name == ".."
                || name.starts_with('.')
                || is_protected_segment(&name)
            {
                continue;
            }
            let path = entry.path();
            let file_type = entry
                .file_type()
                .map_err(|e| format!("Cannot inspect team documents: {e}"))?;
            let documents_path = to_documents_path(root, &path)?;
            if file_type.is_dir() {
                entries.insert(format!("{}/", documents_path.trim_end_matches('/')));
                stack.push(path);
            } else if file_type.is_file() && allowed_extension(&name) {
                entries.insert(documents_path);
            } else if file_type.is_file() && is_nested_document_file(&documents_path) {
                unsupported.insert(documents_path);
            }
        }
    }
    Ok((entries, unsupported))
}

fn walk_document_files(root: &Path) -> Result<Vec<PathBuf>, String> {
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        let entries =
            fs::read_dir(&current).map_err(|e| format!("Cannot inspect team documents: {e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("Cannot inspect team documents: {e}"))?;
            let path = entry.path();
            let file_type = entry
                .file_type()
                .map_err(|e| format!("Cannot inspect team documents: {e}"))?;
            if file_type.is_dir() {
                stack.push(path);
            } else if file_type.is_file() {
                out.push(path);
            }
        }
    }
    out.sort();
    Ok(out)
}

fn to_documents_path(documents_root: &Path, abs: &Path) -> Result<String, String> {
    let rel = abs
        .strip_prefix(documents_root)
        .map_err(|_| "Document path escaped the team documents root.".to_string())?;
    let relative = rel
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    Ok(format!("documents/{relative}"))
}

#[tauri::command]
pub async fn kb_maintainer_list_local_documents(
    team_id: String,
    source_directories: Vec<String>,
) -> Result<Vec<String>, String> {
    if source_directories.is_empty() {
        return Err("Choose at least one folder or file.".to_string());
    }
    let selections: Vec<String> = source_directories
        .iter()
        .map(|path| normalize_source_selection(path))
        .collect::<Result<_, _>>()?;
    let (documents_root, _) = team_paths(&team_id)?;
    let mut paths = BTreeSet::new();
    for abs in walk_document_files(&documents_root)? {
        let documents_path = to_documents_path(&documents_root, &abs)?;
        if selections
            .iter()
            .any(|selection| selection_covers(selection, &documents_path))
        {
            paths.insert(documents_path);
        }
    }
    Ok(paths.into_iter().collect())
}

#[tauri::command]
pub async fn kb_maintainer_imported_source_paths(team_id: String) -> Result<Vec<String>, String> {
    let root = work_root(&team_id)?;
    let state_path = root.join("state/state.json");
    if !state_path.is_file() {
        return Ok(Vec::new());
    }
    let value: Value = serde_json::from_slice(
        &fs::read(&state_path).map_err(|e| format!("Cannot read Wiki state: {e}"))?,
    )
    .map_err(|e| format!("Invalid Wiki state: {e}"))?;
    let Some(sources) = value.get("sources").and_then(Value::as_object) else {
        return Ok(Vec::new());
    };
    let mut paths = sources
        .iter()
        .filter_map(|(path, entry)| {
            let status = entry.get("status").and_then(Value::as_str)?;
            (status == "imported").then(|| path.clone())
        })
        .collect::<Vec<_>>();
    paths.sort();
    Ok(paths)
}

/// A document this large is refused by the compiler anyway.
const MAX_HASHED_SOURCE: u64 = 100 * 1024 * 1024;

type SourceHashes = BTreeMap<String, Option<String>>;

/// How the library differs from what the last compile looked at. Counts only.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceChanges {
    added: usize,
    changed: usize,
    deleted: usize,
}

/// `current`: the sources that exist now; `None` where the bytes are not on this
/// machine. `reviewed`: what the last run on this machine dealt with, without the
/// sources its compiler failed on, or `None` when that run happened elsewhere, in which case new files cannot be told from
/// ones that run refused.
fn count_source_changes(
    current: &SourceHashes,
    imported: &SourceHashes,
    reviewed: Option<&SourceHashes>,
) -> SourceChanges {
    let before = reviewed.unwrap_or(imported);
    let mut changes = SourceChanges::default();
    for (path, now) in current {
        match before.get(path) {
            Some(Some(then)) if now.as_ref().is_some_and(|now| now != then) => changes.changed += 1,
            None if reviewed.is_some() => changes.added += 1,
            _ => {}
        }
    }
    changes.deleted = imported
        .keys()
        .filter(|path| !current.contains_key(*path))
        .count();
    changes
}

/// `sources` of a maintainer state file, as path → `sourceSha256` or the value
/// itself. `None` when the file does not exist.
fn read_source_hashes(path: &Path, only_imported: bool) -> Result<Option<SourceHashes>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let value: Value = serde_json::from_slice(
        &fs::read(path).map_err(|e| format!("Cannot read Wiki state: {e}"))?,
    )
    .map_err(|e| format!("Invalid Wiki state: {e}"))?;
    let Some(sources) = value.get("sources").and_then(Value::as_object) else {
        return Ok(Some(SourceHashes::new()));
    };
    Ok(Some(
        sources
            .iter()
            .filter(|(_, entry)| {
                !only_imported || entry.get("status").and_then(Value::as_str) == Some("imported")
            })
            .map(|(path, entry)| {
                let hash = entry.get("sourceSha256").unwrap_or(entry).as_str();
                (path.clone(), hash.map(str::to_owned))
            })
            .collect(),
    ))
}

fn hash_source(path: &Path) -> Option<String> {
    if fs::metadata(path).ok()?.len() > MAX_HASHED_SOURCE {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).ok()?;
    Some(format!("{:x}", hasher.finalize()))
}

/// What changed in the selected documents since they were last compiled.
///
/// `known` are the documents listed but not downloaded; `restricted` prefixes
/// are left out entirely, as they are from a compile.
#[tauri::command]
pub async fn kb_maintainer_source_changes(
    team_id: String,
    source_directories: Vec<String>,
    known: Vec<String>,
    restricted: Vec<String>,
) -> Result<SourceChanges, String> {
    let selections: Vec<String> = source_directories
        .iter()
        .map(|path| normalize_source_selection(path))
        .collect::<Result<_, _>>()?;
    let root = work_root(&team_id)?;
    let (documents_root, _) = team_paths(&team_id)?;
    tokio::task::spawn_blocking(move || {
        let in_scope = |path: &str| {
            selections.iter().any(|s| selection_covers(s, path))
                && !restricted.iter().any(|prefix| {
                    let folder = format!("{}/", prefix.trim_end_matches('/'));
                    path == prefix || path.starts_with(&folder)
                })
        };
        let Some(mut imported) = read_source_hashes(&root.join("state/state.json"), true)? else {
            return Ok(SourceChanges::default());
        };
        imported.retain(|path, _| in_scope(path));
        let reviewed = read_source_hashes(&root.join(REVIEWED_SOURCES), false)?;
        let mut current = SourceHashes::new();
        for abs in walk_document_files(&documents_root)? {
            let path = to_documents_path(&documents_root, &abs)?;
            if in_scope(&path) && normalize_source_selection(&path).is_ok() {
                let hash = hash_source(&abs);
                current.insert(path, hash);
            }
        }
        for path in known {
            if in_scope(&path) && normalize_source_selection(&path).is_ok() {
                current.entry(path).or_insert(None);
            }
        }
        Ok(count_source_changes(&current, &imported, reviewed.as_ref()))
    })
    .await
    .map_err(|e| format!("Cannot compare Wiki sources: {e}"))?
}

fn work_root(team_id: &str) -> Result<PathBuf, String> {
    let team_id = safe_team_id(team_id)?;
    let config =
        dirs::config_dir().ok_or_else(|| "No application config directory.".to_string())?;
    Ok(config
        .join(super::home_storage_dir_name())
        .join("kb-maintainer")
        .join(team_id))
}

fn validate_checkpoint_file_path(work_root: &Path, candidate: &Path) -> Result<PathBuf, String> {
    let checkpoints = work_root.join("state/checkpoints");
    let allowed = checkpoints
        .canonicalize()
        .map_err(|e| format!("Wiki checkpoint folder is unavailable: {e}"))?;
    let candidate = candidate
        .canonicalize()
        .map_err(|e| format!("Wiki checkpoint is unavailable: {e}"))?;
    if !candidate.is_file() || !candidate.starts_with(&allowed) {
        return Err("Wiki checkpoint path escaped the team work folder.".to_string());
    }
    Ok(candidate)
}

fn validate_checkpoint_url(input: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(input).map_err(|_| "Invalid Wiki checkpoint URL.".to_string())?;
    let local_http =
        url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
    if url.scheme() != "https" && !local_http {
        return Err("Wiki checkpoint URL must use HTTPS.".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Wiki checkpoint URL must not contain credentials.".to_string());
    }
    Ok(url)
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Desktop restore talks to storage directly. A missing object is a 404 from
/// that GET; keep the sentence specific and leave the presigned URL out of it.
fn checkpoint_http_failure(
    action: &str,
    status: Option<reqwest::StatusCode>,
    detail: &str,
) -> String {
    if action == "download" && status == Some(reqwest::StatusCode::NOT_FOUND) {
        return "Wiki checkpoint object is missing.".to_string();
    }
    format!("Cannot {action} Wiki checkpoint: {detail}")
}

fn checkpoint_transfer_error(action: &str, error: reqwest::Error) -> String {
    let status = error.status();
    let detail = error.without_url().to_string();
    checkpoint_http_failure(action, status, &detail)
}

fn validate_checkpoint_bytes(
    bytes: &[u8],
    expected_size: u64,
    expected_sha256: &str,
) -> Result<(), String> {
    if bytes.len() as u64 != expected_size {
        return Err("Wiki checkpoint size did not match the Cloud API.".to_string());
    }
    if sha256_hex(bytes) != expected_sha256 {
        return Err("Wiki checkpoint hash did not match the Cloud API.".to_string());
    }
    Ok(())
}

fn validate_existing_directory(path: &Path, expected_parent: &Path) -> Result<(), String> {
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("Required team folder is unavailable: {e}"))?;
    let parent = expected_parent
        .canonicalize()
        .map_err(|e| format!("Team sync folder is unavailable: {e}"))?;
    if !canonical.starts_with(parent) {
        return Err("Team folder escaped the local team sync root.".to_string());
    }
    Ok(())
}

fn script_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    maintainer_script_path(app, "desktop-runner.js")
}

fn extract_cli_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    maintainer_script_path(app, "extract-cli.js")
}

fn maintainer_script_path(app: &tauri::AppHandle, file_name: &str) -> Result<PathBuf, String> {
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("scripts/kb-maintainer")
        .join(file_name);
    if cfg!(debug_assertions) && development.is_file() {
        return Ok(development);
    }
    let resource = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Cannot locate application resources: {e}"))?
        .join("kb-maintainer")
        .join(file_name);
    if resource.is_file() {
        Ok(resource)
    } else {
        Err(missing_wiki_resources_message(&resource))
    }
}

fn missing_wiki_resources_message(resource: &Path) -> String {
    let packaged = resource.parent().is_some_and(|dir| dir.is_dir());
    let detail = if packaged {
        "the Wiki maintenance directory is present but incomplete"
    } else {
        "the Wiki maintenance directory was not packaged"
    };
    format!(
        "Wiki maintenance resources are missing from this build ({}; expected {}).",
        detail,
        resource.display()
    )
}

fn node_path() -> Result<PathBuf, String> {
    let lock: Value = serde_json::from_str(include_str!("../../../daemon/pi.lock.json"))
        .map_err(|e| format!("Invalid bundled Node lock: {e}"))?;
    let version = lock
        .get("node")
        .and_then(Value::as_str)
        .ok_or_else(|| "Bundled Node version is missing.".to_string())?;
    let binary = super::amuxd_home_dir()
        .join("cache/node")
        .join(version)
        .join(if cfg!(windows) {
            "node.exe"
        } else {
            "bin/node"
        });
    binary.is_file().then_some(binary).ok_or_else(|| {
        "The managed Agent runtime is not installed. Finish local Agent setup, then try again."
            .to_string()
    })
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid Wiki maintenance path.".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("Cannot create Wiki work folder: {e}"))?;
    let bytes =
        serde_json::to_vec_pretty(value).map_err(|e| format!("Cannot encode Wiki input: {e}"))?;
    fs::write(path, bytes).map_err(|e| format!("Cannot write Wiki input: {e}"))
}

fn process_is_alive(pid: u32) -> bool {
    if pid == std::process::id() {
        return true;
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        std::process::Command::new("tasklist")
            .no_window()
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .map(|output| String::from_utf8_lossy(&output.stdout).contains(&pid.to_string()))
            .unwrap_or(false)
    }
}

fn acquire_run_lock(path: &Path) -> Result<(), String> {
    let create = || {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|error| error.kind())?;
        write!(file, "{{\"pid\":{}}}", std::process::id())
            .map_err(|_| std::io::ErrorKind::Other)?;
        Ok::<(), std::io::ErrorKind>(())
    };
    match create() {
        Ok(()) => Ok(()),
        Err(std::io::ErrorKind::AlreadyExists) => {
            let owner = fs::read_to_string(path)
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                .and_then(|value| value.get("pid").and_then(Value::as_u64))
                .and_then(|pid| u32::try_from(pid).ok());
            if owner.map(process_is_alive).unwrap_or(false) {
                return Err(
                    "A Wiki maintenance run is already active on this computer.".to_string()
                );
            }
            fs::remove_file(path)
                .map_err(|_| "The previous Wiki run lock could not be recovered.".to_string())?;
            create().map_err(|_| {
                "A Wiki maintenance run is already active on this computer.".to_string()
            })
        }
        Err(_) => Err("Cannot create the Wiki maintenance run lock.".to_string()),
    }
}

fn humanize_compiler_error(stderr: &str) -> String {
    if stderr.contains("whitelist intersects restricted documents ACL") {
        return "A selected source folder is restricted. Choose only folders visible to the whole team."
            .to_string();
    }
    if stderr.contains("knowledge/_schema.md is missing") {
        return "The team folder is not on this computer yet. Rebuild it from the Knowledge column, then maintain Wiki again."
            .to_string();
    }
    if stderr.contains("knowledge/_schema.md is empty") {
        return "The team's Wiki rules file (knowledge/_schema.md) is empty. Write the rules into it, or delete it to restore the default, then maintain Wiki again."
            .to_string();
    }
    if stderr.contains("ACL state unknown") {
        return "Team folder permissions could not be verified. Check your connection and try again."
            .to_string();
    }
    if stderr.contains("vision estimate") || stderr.contains("vision is unavailable") {
        return "Some pages need visual recognition. Review the estimated cost before continuing."
            .to_string();
    }
    if stderr.contains("unpublished external content") || stderr.contains("already has files") {
        return "Team Wiki already has older pages. Run maintenance again, then publish to replace them."
            .to_string();
    }
    if stderr.contains("publish destination changed")
        || stderr.contains("unexplained vault edits")
        || stderr.contains("modified externally")
    {
        return "Wiki changed after this run started. Run maintenance again before publishing."
            .to_string();
    }
    if stderr.contains("Team AI gateway") {
        return gateway_unavailable();
    }
    if stderr.contains("managed Agent runtime is not installed") {
        return "The managed Agent runtime is not installed. Finish local Agent setup, then try again."
            .to_string();
    }
    if stderr.contains("source prefix escape is not allowed")
        || stderr.contains("Files placed directly in Documents")
    {
        return "Files placed directly in Documents are not a Wiki source. Choose a folder inside Documents."
            .to_string();
    }
    if stderr.contains("Upgrade TeamClu") {
        return "Upgrade TeamClu to restore this Wiki checkpoint.".to_string();
    }
    if stderr.contains("maintenance cancelled") {
        return "Wiki maintenance was cancelled. The unfinished source was discarded.".to_string();
    }
    if stderr.contains("missing sources") {
        return "Some published Wiki pages do not cite a source. Fix those pages before adopting the Wiki."
            .to_string();
    }
    if stderr.contains("quality check failed")
        || stderr.contains("dead wiki link")
        || stderr.contains("did not retract")
        || stderr.contains("compiler produced no wiki pages")
    {
        return "This Wiki compile needs another maintenance run before it can be published."
            .to_string();
    }
    stderr
        .lines()
        .find_map(|line| line.trim().strip_prefix("Error: "))
        .filter(|line| !line.is_empty())
        .unwrap_or("Wiki maintenance stopped unexpectedly.")
        .to_string()
}

fn gateway_unavailable() -> String {
    "Team AI is not available. Open a team session once, then maintain Wiki again.".to_string()
}

fn gateway_from_disk_team(team: &Value) -> Result<(String, String), String> {
    let token = team
        .get("options")
        .and_then(|options| options.get("apiKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .filter(|key| !key.contains("${"))
        .filter(|key| !key.starts_with(teamclu_runtime_env::LEGACY_VIRTUAL_KEY_PREFIX))
        .ok_or_else(gateway_unavailable)?
        .to_string();
    let provider = teamclu_runtime_env::managed_llm_provider_from_disk_team(team)
        .ok_or_else(gateway_unavailable)?;
    Ok((
        teamclu_runtime_env::team_provider_env_payload(&provider, None),
        token,
    ))
}

/// Bare ids and `team/…` compile through the team gateway. Any other
/// `provider/model` uses the model the user already signed in on this computer.
fn compiler_uses_team_gateway(model: &str) -> bool {
    let model = model.trim();
    if model.is_empty() || model == "default" {
        return true;
    }
    match model.split_once('/') {
        Some((provider, id)) if !provider.is_empty() && !id.is_empty() => provider == "team",
        _ => true,
    }
}

fn load_team_gateway() -> Result<(String, String), String> {
    let team = teamclu_runtime_env::read_global_team_provider().ok_or_else(gateway_unavailable)?;
    gateway_from_disk_team(&team)
}

/// Node 22+ `lstat`s a bare `D:` when any path it realpaths still has the
/// `\\?\` prefix. Rewrite those strings in the maintainer input before the
/// compiler process starts.
fn rewrite_verbatim_node_paths(value: &mut Value) -> bool {
    match value {
        Value::String(text) => {
            let plain = teamclu_runtime_env::path_for_node_str(text);
            if plain != *text {
                *text = plain;
                true
            } else {
                false
            }
        }
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= rewrite_verbatim_node_paths(item);
            }
            changed
        }
        Value::Object(map) => {
            let mut changed = false;
            for item in map.values_mut() {
                changed |= rewrite_verbatim_node_paths(item);
            }
            changed
        }
        _ => false,
    }
}

fn sanitize_node_input(path: &Path) -> Result<(), String> {
    let bytes = fs::read(path).map_err(|e| format!("Cannot read Wiki input: {e}"))?;
    let mut value: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("Invalid Wiki input: {e}"))?;
    if rewrite_verbatim_node_paths(&mut value) {
        write_json(path, &value)?;
    }
    Ok(())
}

async fn run_node(
    app: &tauri::AppHandle,
    command: &str,
    input_path: &Path,
    gateway: Option<&(String, String)>,
) -> Result<Value, String> {
    // Tauri's executable path is `canonicalize`d, so a build installed on D:
    // launches this script as `\\?\D:\...\desktop-runner.js`. Node's module
    // loader then `lstat`s `D:` and Wiki maintenance dies before it reads a
    // single document. The plain path is the same file.
    let node = teamclu_runtime_env::path_for_node(&node_path()?);
    let script = teamclu_runtime_env::path_for_node(&script_path(app)?);
    let command = command.to_string();
    let input_path = teamclu_runtime_env::path_for_node(input_path);
    let amuxd_home = teamclu_runtime_env::path_for_node(&super::amuxd_home_dir());
    let gateway = gateway.cloned();
    let app = app.clone();

    tokio::task::spawn_blocking(move || {
        sanitize_node_input(&input_path)?;
        let mut cmd = StdCommand::new(&node);
        // Otherwise Windows opens a console for the whole compile, and closing
        // it kills the compiler.
        cmd.no_window();
        cmd.arg(&script)
            .arg(&command)
            .arg(&input_path)
            .env(teamclu_runtime_env::AMUXD_HOME_ENV, &amuxd_home)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = script.parent() {
            if dir.is_dir() {
                cmd.current_dir(dir);
            }
        }
        if let Some((payload, token)) = gateway.as_ref() {
            cmd.env("TEAMCLU_TEAM_PROVIDER", payload)
                .env("tc_gateway_token", token);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Cannot start Wiki compiler: {e}"))?;
        let pid_path = input_path.with_file_name("compiler.pid");
        let _ = fs::write(&pid_path, child.id().to_string());
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Wiki compiler stderr is unavailable.".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Wiki compiler stdout is unavailable.".to_string())?;

        let progress_app = app.clone();
        let stderr_thread = thread::spawn(move || {
            let mut other = String::new();
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Some(payload) = line.strip_prefix("KB_PROGRESS ") {
                    if let Ok(value) = serde_json::from_str::<Value>(payload) {
                        let _ = progress_app.emit("kb-maintainer:progress", value);
                        continue;
                    }
                }
                if !other.is_empty() {
                    other.push('\n');
                }
                other.push_str(&line);
            }
            other
        });

        let stdout_text = {
            let mut buf = String::new();
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if !buf.is_empty() {
                    buf.push('\n');
                }
                buf.push_str(&line);
            }
            buf
        };
        let status = child
            .wait()
            .map_err(|e| format!("Wiki compiler stopped unexpectedly: {e}"))?;
        let stderr_text = stderr_thread
            .join()
            .unwrap_or_else(|_| "Wiki compiler stderr reader failed.".to_string());

        let _ = fs::remove_file(&pid_path);
        if !status.success() {
            let stderr = stderr_text.trim();
            return Err(if stderr.is_empty() {
                "Wiki compiler stopped unexpectedly.".to_string()
            } else {
                humanize_compiler_error(stderr)
            });
        }
        let line = stdout_text
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .ok_or_else(|| "Wiki compiler returned no result.".to_string())?;
        serde_json::from_str(line).map_err(|e| format!("Invalid Wiki compiler result: {e}"))
    })
    .await
    .map_err(|e| format!("Wiki compiler task failed: {e}"))?
}

#[tauri::command]
pub async fn kb_maintainer_upload_checkpoint(
    request: CheckpointUploadRequest,
) -> Result<(), String> {
    let root = work_root(&request.team_id)?;
    let checkpoint = validate_checkpoint_file_path(&root, &request.checkpoint_path)?;
    let url = validate_checkpoint_url(&request.url)?;
    tokio::task::spawn_blocking(move || {
        let bytes =
            fs::read(checkpoint).map_err(|e| format!("Cannot read Wiki checkpoint: {e}"))?;
        validate_checkpoint_bytes(&bytes, request.size, &request.sha256)?;
        reqwest::blocking::Client::new()
            .put(url)
            .body(bytes)
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .map_err(|e| checkpoint_transfer_error("upload", e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("Wiki checkpoint upload task failed: {e}"))?
}

#[tauri::command]
pub async fn kb_maintainer_ack_checkpoint(
    team_id: String,
    generation: u64,
    accepted: bool,
    manifest: Option<Value>,
) -> Result<(), String> {
    let root = work_root(&team_id)?;
    if accepted {
        let manifest = manifest
            .ok_or_else(|| "Accepted Wiki checkpoint is missing its manifest.".to_string())?;
        if manifest.get("generation").and_then(Value::as_u64) != Some(generation)
            || manifest.get("teamId").and_then(Value::as_str) != Some(team_id.as_str())
        {
            return Err("Wiki checkpoint acknowledgement does not match its manifest.".to_string());
        }
        write_json(&root.join("state/checkpoint-manifest.json"), &manifest)?;
    }
    let path = root
        .join("state")
        .join(format!("checkpoint-ack-{generation}.json"));
    write_json(&path, &json!({ "accepted": accepted }))
}

#[tauri::command]
pub async fn kb_maintainer_local_checkpoint_status(
    team_id: String,
) -> Result<LocalCheckpointStatus, String> {
    let root = work_root(&team_id)?;
    let published_commit = fs::read(root.join("state/state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|state| {
            state
                .get("publishedCommit")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let path = root.join("state/checkpoint-manifest.json");
    if !path.is_file() {
        return Ok(LocalCheckpointStatus {
            generation: 0,
            manifest: None,
            published_commit,
        });
    }
    let manifest: Value = serde_json::from_slice(
        &fs::read(path).map_err(|e| format!("Cannot read local Wiki checkpoint: {e}"))?,
    )
    .map_err(|e| format!("Invalid local Wiki checkpoint: {e}"))?;
    let generation = manifest
        .get("generation")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Local Wiki checkpoint has no generation.".to_string())?;
    Ok(LocalCheckpointStatus {
        generation,
        manifest: Some(manifest),
        published_commit,
    })
}

#[tauri::command]
pub async fn kb_maintainer_recovered_summary(
    team_id: String,
) -> Result<Option<PrepareSummary>, String> {
    let path = work_root(&team_id)?.join("state/prepared-run.json");
    if !path.is_file() {
        return Ok(None);
    }
    let summary = serde_json::from_slice(
        &fs::read(path).map_err(|e| format!("Cannot read recovered Wiki summary: {e}"))?,
    )
    .map_err(|e| format!("Invalid recovered Wiki summary: {e}"))?;
    Ok(Some(summary))
}

#[tauri::command]
pub async fn kb_maintainer_restore_checkpoint(
    app: tauri::AppHandle,
    request: CheckpointRestoreRequest,
) -> Result<Value, String> {
    let root = work_root(&request.team_id)?;
    fs::create_dir_all(root.join("state/checkpoints"))
        .map_err(|e| format!("Cannot create Wiki checkpoint folder: {e}"))?;
    let url = validate_checkpoint_url(&request.url)?;
    let package_path = root
        .join("state/checkpoints")
        .join(format!("download-{}.zip", request.sha256));
    let package_for_download = package_path.clone();
    let expected_size = request.size;
    let expected_sha256 = request.sha256.clone();
    let expected_team_id = request.team_id.clone();
    tokio::task::spawn_blocking(move || {
        let response = reqwest::blocking::Client::new()
            .get(url)
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .map_err(|e| checkpoint_transfer_error("download", e))?;
        let bytes = response
            .bytes()
            .map_err(|e| format!("Cannot read Wiki checkpoint download: {e}"))?;
        validate_checkpoint_bytes(&bytes, expected_size, &expected_sha256)?;
        fs::write(package_for_download, &bytes)
            .map_err(|e| format!("Cannot save Wiki checkpoint: {e}"))
    })
    .await
    .map_err(|e| format!("Wiki checkpoint download task failed: {e}"))??;

    let input_path = root.join("state/restore-input.json");
    write_json(
        &input_path,
        &json!({
            "teamId": request.team_id,
            "workRoot": root,
            "checkpointPath": package_path,
            "publishedCommit": request.published_commit,
        }),
    )?;
    let result = run_node(&app, "restore", &input_path, None).await;
    let _ = fs::remove_file(input_path);
    let _ = fs::remove_file(package_path);
    let manifest = result?;
    if manifest.get("teamId").and_then(Value::as_str) != Some(expected_team_id.as_str()) {
        return Err("Wiki checkpoint belongs to another team.".to_string());
    }
    // It lists what a compile on this machine looked at, not the restored one.
    let _ = fs::remove_file(root.join(REVIEWED_SOURCES));
    Ok(manifest)
}

#[tauri::command]
pub async fn kb_maintainer_prepare(
    app: tauri::AppHandle,
    state: tauri::State<'_, KbMaintainerState>,
    request: PrepareRequest,
) -> Result<PrepareSummary, String> {
    if request.source_directories.is_empty() {
        return Err("Choose at least one folder or file.".to_string());
    }
    let sources: Vec<String> = request
        .source_directories
        .iter()
        .map(|path| normalize_source_selection(path))
        .collect::<Result<_, _>>()?;
    let compiler_model = request
        .compiler_model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .ok_or_else(|| "Choose a compiler model.".to_string())?
        .to_string();
    let (documents_root, knowledge_root) = team_paths(&request.team_id)?;
    validate_existing_directory(&documents_root, &documents_root)?;
    validate_existing_directory(&knowledge_root, &knowledge_root)?;
    let gateway = if compiler_uses_team_gateway(&compiler_model) {
        Some(load_team_gateway()?)
    } else {
        None
    };

    let root = work_root(&request.team_id)?;
    fs::create_dir_all(root.join("state"))
        .map_err(|e| format!("Cannot create Wiki work folder: {e}"))?;
    let lock_path = root.join("state/run.lock");
    let run_id = uuid::Uuid::new_v4().to_string();
    let node_id = gethostname::gethostname().to_string_lossy().to_string();
    let config_path = root.join("config.json");
    let input_path = root.join(format!("state/run-{run_id}.json"));
    state.set_active(ActiveRun {
        run_id: run_id.clone(),
        team_id: request.team_id.clone(),
        input_path: input_path.clone(),
        lock_path: lock_path.clone(),
        requires_cost_acceptance: false,
    })?;
    if let Err(error) = acquire_run_lock(&lock_path) {
        state.clear(&run_id);
        return Err(error);
    }
    let config = json!({
        "schemaVersion": 1,
        "teamId": request.team_id,
        "sources": sources.iter().enumerate().map(|(index, prefix)| json!({
            "prefix": prefix,
            "class": "process",
            "priority": index + 1,
            "allowExtensions": ALLOWED_EXTENSIONS,
        })).collect::<Vec<_>>(),
        "deny": { "pathPatterns": [
            "**/_secrets/**", "**/personnel/**", "**/discipline/**", "**/insurance/**"
        ]},
        "models": { "compiler": compiler_model, "vision": "", "visionPagePrice": 0.12, "currency": "CNY" }
    });
    if let Err(error) = write_json(&config_path, &config) {
        let _ = fs::remove_file(&lock_path);
        state.clear(&run_id);
        return Err(error);
    }
    let input = json!({
        "runId": run_id,
        "expectedGeneration": request.expected_generation,
        "configVersion": request.config_version,
        "configPath": config_path,
        "statePath": root.join("state/state.json"),
        "documentsRoot": documents_root,
        "knowledgeRoot": knowledge_root,
        "workRoot": root,
        "nodeId": node_id,
        "compilerModel": compiler_model,
        "aclPrefixes": request.acl_prefixes,
        "known": request.known.into_iter().map(|item| json!({
            "path": item.path, "version": item.version, "size": item.size
        })).collect::<Vec<_>>(),
        "visionChoice": request.vision_choice.unwrap_or_else(|| "ask".to_string()),
        "largeSourceChoices": request.large_source_choices.unwrap_or_default(),
    });
    if let Err(error) = write_json(&input_path, &input) {
        let _ = fs::remove_file(&lock_path);
        state.clear(&run_id);
        return Err(error);
    }

    let _ = fs::remove_file(root.join("state/cancel-requested"));
    let result = run_node(&app, "prepare", &input_path, gateway.as_ref()).await;
    let summary: PrepareSummary = match result {
        Ok(value) => match serde_json::from_value(value) {
            Ok(summary) => summary,
            Err(error) => {
                let _ = fs::remove_file(&lock_path);
                state.clear(&run_id);
                return Err(format!("Invalid Wiki summary: {error}"));
            }
        },
        Err(error) => {
            let _ = fs::remove_file(&lock_path);
            state.clear(&run_id);
            return Err(error);
        }
    };
    if !summary.can_publish {
        let _ = fs::remove_file(lock_path);
        let _ = fs::remove_file(input_path);
        state.clear(&run_id);
    } else {
        state.set_requires_cost_acceptance(&run_id, false)?;
    }
    Ok(summary)
}

#[tauri::command]
pub async fn kb_maintainer_publish(
    app: tauri::AppHandle,
    state: tauri::State<'_, KbMaintainerState>,
    team_id: Option<String>,
    run_id: String,
    accept_vision_cost: bool,
    cloud_publishing_recovery: bool,
    target_commit: String,
    target_tree_hash: String,
    base_tree_hash: Option<String>,
) -> Result<PublishResult, String> {
    let run = match state.take_for_publish(&run_id) {
        Ok(run) => run,
        Err(original) => {
            let Some(team_id) = team_id else {
                return Err(original);
            };
            let root = work_root(&team_id)?;
            let prepared_path = root.join("state/prepared-run.json");
            let prepared: PrepareSummary = serde_json::from_slice(
                &fs::read(&prepared_path)
                    .map_err(|_| "No recovered Wiki summary is available.".to_string())?,
            )
            .map_err(|e| format!("Invalid recovered Wiki summary: {e}"))?;
            if prepared.run_id != run_id || !prepared.can_publish {
                return Err("The recovered Wiki summary is not publishable.".to_string());
            }
            let (_, knowledge_root) = team_paths(&team_id)?;
            let lock_path = root.join("state/run.lock");
            acquire_run_lock(&lock_path)?;
            let input_path = root.join(format!("state/recovered-publish-{run_id}.json"));
            if let Err(error) = write_json(
                &input_path,
                &json!({
                    "configPath": root.join("config.json"),
                    "statePath": root.join("state/state.json"),
                    "knowledgeRoot": knowledge_root,
                    "workRoot": root,
                }),
            ) {
                let _ = fs::remove_file(&lock_path);
                return Err(error);
            }
            ActiveRun {
                run_id: run_id.clone(),
                team_id,
                input_path,
                lock_path,
                requires_cost_acceptance: false,
            }
        }
    };
    if run.requires_cost_acceptance && !accept_vision_cost {
        let _ = state.set_active(run);
        return Err("Confirm the estimated visual recognition cost before publishing.".to_string());
    }
    let prepare_publish_input = || -> Result<(), String> {
        let mut publish_input: Value = serde_json::from_slice(
            &fs::read(&run.input_path)
                .map_err(|e| format!("Cannot read Wiki publish input: {e}"))?,
        )
        .map_err(|e| format!("Invalid Wiki publish input: {e}"))?;
        publish_input["cloudPublishingRecovery"] = Value::Bool(cloud_publishing_recovery);
        publish_input["expectedTargetCommit"] = Value::String(target_commit.clone());
        publish_input["expectedTargetTreeHash"] = Value::String(target_tree_hash.clone());
        publish_input["expectedBaseTreeHash"] = base_tree_hash
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null);
        write_json(&run.input_path, &publish_input)
    };
    if let Err(error) = prepare_publish_input() {
        let _ = state.set_active(run);
        return Err(error);
    }
    let publish = run_node(&app, "publish", &run.input_path, None).await;
    if let Err(error) = publish {
        let _ = state.set_active(run);
        return Err(error);
    }
    let sync_status = match super::team_sync_proxy::daemon_team_sync(true, false).await {
        Ok(_) => "synced",
        Err(_) => "published_local_sync_pending",
    };
    let _ = fs::remove_file(&run.lock_path);
    let _ = fs::remove_file(&run.input_path);
    let _ = run.team_id;
    state.clear(&run_id);
    Ok(PublishResult {
        sync_status: sync_status.to_string(),
    })
}

#[tauri::command]
pub async fn kb_maintainer_cancel(
    state: tauri::State<'_, KbMaintainerState>,
    run_id: String,
) -> Result<(), String> {
    let Ok(run) = state.take_for_publish(&run_id) else {
        // A summary restored from a cloud checkpoint has no in-memory
        // ActiveRun. Closing it is still an idempotent local operation.
        return Ok(());
    };
    let root = work_root(&run.team_id)?;
    let _ = fs::write(root.join("state/cancel-requested"), b"1");
    // `kill` and the two git commands block; keep them off the async runtime.
    let rollback = tokio::task::spawn_blocking(move || {
        stop_compiler(&root.join("state/compiler.pid"));
        rollback_unfinished_wiki(&root.join("wiki"))
    })
    .await
    .map_err(|error| format!("Cancelling the Wiki run did not finish: {error}"))
    .and_then(|result| result);
    // Release the run lock whether or not the rollback worked. The in-memory
    // run is already gone, and the lock file names this process — which is
    // alive — so a lock left behind here made every later run report "already
    // active" until the app was restarted.
    let _ = fs::remove_file(run.lock_path);
    let _ = fs::remove_file(run.input_path);
    rollback
}

fn stop_compiler(pid_path: &Path) {
    let Ok(text) = fs::read_to_string(pid_path) else {
        return;
    };
    let Ok(pid) = text.trim().parse::<u32>() else {
        return;
    };
    #[cfg(unix)]
    {
        let _ = StdCommand::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
    }
    #[cfg(windows)]
    {
        let _ = StdCommand::new("taskkill")
            .no_window()
            .args(["/PID", &pid.to_string(), "/F"])
            .status();
    }
}

/// Git in the Wiki work repository, with the machine's line-ending settings
/// overridden. Git for Windows installs with `core.autocrlf=true`, so a reset
/// would write every page back with CRLF and change the bytes that are hashed.
fn wiki_git(wiki_root: &Path) -> StdCommand {
    let mut cmd = StdCommand::new("git");
    cmd.no_window();
    cmd.args(["-c", "core.autocrlf=false", "-c", "core.eol=lf"])
        .current_dir(wiki_root);
    cmd
}

fn rollback_unfinished_wiki(wiki_root: &Path) -> Result<(), String> {
    if !wiki_root.join(".git").is_dir() {
        return Ok(());
    }
    let reset = wiki_git(wiki_root)
        .args(["reset", "--hard", "HEAD"])
        .status()
        .map_err(|error| format!("Cannot roll back the unfinished Wiki source: {error}"))?;
    if !reset.success() {
        return Err("Cannot roll back the unfinished Wiki source.".to_string());
    }
    let clean = wiki_git(wiki_root)
        .args(["clean", "-fd"])
        .status()
        .map_err(|error| format!("Cannot discard unfinished Wiki files: {error}"))?;
    if !clean.success() {
        return Err("Cannot discard unfinished Wiki files.".to_string());
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineRequest {
    team_id: String,
    expected_generation: u64,
    config_version: u64,
    node_id: String,
    compiler_model: String,
}

#[tauri::command]
pub async fn kb_maintainer_create_baseline(
    app: tauri::AppHandle,
    request: BaselineRequest,
) -> Result<Value, String> {
    let root = work_root(&request.team_id)?;
    let input_path = root.join("state/baseline-input.json");
    write_json(
        &input_path,
        &json!({
            "workRoot": root,
            "configPath": root.join("config.json"),
            "expectedGeneration": request.expected_generation,
            "configVersion": request.config_version,
            "nodeId": request.node_id,
            "compilerModel": request.compiler_model,
        }),
    )?;
    let result = run_node(&app, "baseline", &input_path, None).await;
    let _ = fs::remove_file(input_path);
    result
}

#[tauri::command]
pub async fn kb_maintainer_inspect_vault(
    app: tauri::AppHandle,
    team_id: String,
) -> Result<Value, String> {
    let (_documents, knowledge) = team_paths(&team_id)?;
    let root = work_root(&team_id)?;
    fs::create_dir_all(root.join("state"))
        .map_err(|error| format!("Cannot create Wiki work folder: {error}"))?;
    let input_path = root.join("state/inspect-input.json");
    write_json(&input_path, &json!({ "knowledgeRoot": knowledge }))?;
    let result = run_node(&app, "inspect-vault", &input_path, None).await;
    let _ = fs::remove_file(input_path);
    result
}

#[tauri::command]
pub async fn kb_maintainer_adopt_wiki(
    app: tauri::AppHandle,
    team_id: String,
) -> Result<Value, String> {
    let root = work_root(&team_id)?;
    let (_documents, knowledge) = team_paths(&team_id)?;
    fs::create_dir_all(root.join("state"))
        .map_err(|error| format!("Cannot create Wiki work folder: {error}"))?;
    let config_path = root.join("config.json");
    if !config_path.is_file() {
        write_json(
            &config_path,
            &json!({
                "schemaVersion": 1,
                "teamId": team_id,
                "sources": [],
            }),
        )?;
    }
    let input_path = root.join("state/adopt-input.json");
    write_json(
        &input_path,
        &json!({
            "knowledgeRoot": knowledge,
            "workRoot": root,
            "configPath": config_path,
            "teamId": team_id,
            "expectedGeneration": 0,
            "configVersion": 1,
            "nodeId": gethostname::gethostname().to_string_lossy().to_string(),
            "compilerModel": "default",
        }),
    )?;
    let result = run_node(&app, "adopt", &input_path, None).await;
    let _ = fs::remove_file(input_path);
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractDocumentRequest {
    team_id: String,
    path: String,
    source_path: String,
    ocr: Option<bool>,
    compiler_model: Option<String>,
}

fn documents_source_path(source_path: &str) -> Result<String, String> {
    let normalized = source_path.replace('\\', "/");
    // By segment: `报告..pdf` is an ordinary name.
    if !normalized.starts_with("documents/") || normalized.split('/').any(|part| part == "..") {
        return Err("Document extraction only reads files inside team documents.".to_string());
    }
    Ok(normalized)
}

/// The real file behind `path`, which must be one of the team's documents.
///
/// Checked against the documents folder itself, not the open workspace: that
/// folder lives under the amuxd home, outside every workspace, and a path
/// through the workspace's `team-documents` link canonicalizes to it as well.
fn resolve_document_file(documents_root: &Path, path: &str) -> Result<PathBuf, String> {
    let missing = || "This document is not on this computer yet.".to_string();
    let root = documents_root.canonicalize().map_err(|_| missing())?;
    let target = Path::new(path).canonicalize().map_err(|_| missing())?;
    if !target.starts_with(&root) {
        return Err("Document extraction only reads files inside team documents.".to_string());
    }
    if !target.is_file() {
        return Err(missing());
    }
    Ok(target)
}

async fn run_extract_cli(app: &tauri::AppHandle, input_path: &Path) -> Result<Value, String> {
    let node = teamclu_runtime_env::path_for_node(&node_path()?);
    let script = teamclu_runtime_env::path_for_node(&extract_cli_path(app)?);
    let input_path = teamclu_runtime_env::path_for_node(input_path);
    let amuxd_home = teamclu_runtime_env::path_for_node(&super::amuxd_home_dir());
    let app = app.clone();

    tokio::task::spawn_blocking(move || {
        sanitize_node_input(&input_path)?;
        let mut cmd = StdCommand::new(&node);
        cmd.no_window();
        cmd.arg(&script)
            .arg(&input_path)
            .env(teamclu_runtime_env::AMUXD_HOME_ENV, &amuxd_home)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = script.parent() {
            if dir.is_dir() {
                cmd.current_dir(dir);
            }
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Cannot start document extraction: {e}"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Document extraction stderr is unavailable.".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Document extraction stdout is unavailable.".to_string())?;
        let progress_app = app.clone();
        let stderr_thread = thread::spawn(move || {
            let mut other = String::new();
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Some(payload) = line.strip_prefix("EXTRACT_PROGRESS ") {
                    if let Ok(value) = serde_json::from_str::<Value>(payload) {
                        let _ = progress_app.emit("document-extract:progress", value);
                        continue;
                    }
                }
                if !other.is_empty() {
                    other.push('\n');
                }
                other.push_str(&line);
            }
            other
        });
        let stdout_text = {
            let mut buf = String::new();
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if !buf.is_empty() {
                    buf.push('\n');
                }
                buf.push_str(&line);
            }
            buf
        };
        let status = child
            .wait()
            .map_err(|e| format!("Document extraction stopped unexpectedly: {e}"))?;
        let stderr_text = stderr_thread
            .join()
            .unwrap_or_else(|_| "Document extraction stderr reader failed.".to_string());
        if !status.success() {
            let stderr = stderr_text.trim();
            return Err(if stderr.is_empty() {
                "Document extraction stopped unexpectedly.".to_string()
            } else {
                stderr.to_string()
            });
        }
        let line = stdout_text
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .ok_or_else(|| "Document extraction returned no result.".to_string())?;
        serde_json::from_str(line).map_err(|e| format!("Invalid document extraction result: {e}"))
    })
    .await
    .map_err(|e| format!("Document extraction task failed: {e}"))?
}

/// Extract structured text from a 资料库 PDF, Office file, or image so
/// 「整理到知识库」 can distill the body instead of a binary pointer.
#[tauri::command]
pub async fn kb_extract_document(
    app: tauri::AppHandle,
    request: ExtractDocumentRequest,
) -> Result<Value, String> {
    let source_path = documents_source_path(&request.source_path)?;
    let (documents_root, _) = team_paths(&request.team_id)?;
    let target = resolve_document_file(&documents_root, &request.path)?;
    let root = work_root(&request.team_id)?;
    fs::create_dir_all(root.join("state/extract-cache"))
        .map_err(|e| format!("Cannot create extract cache: {e}"))?;
    let input_path = root.join(format!("state/extract-{}.json", uuid::Uuid::new_v4()));
    write_json(
        &input_path,
        &json!({
            "filePath": target,
            "sourcePath": source_path,
            "ocr": request.ocr.unwrap_or(true),
            "compilerModel": request.compiler_model.unwrap_or_default(),
            "workRoot": root,
            "cacheDir": root.join("state/extract-cache"),
            "promptVersion": "v1",
        }),
    )?;
    let result = run_extract_cli(&app, &input_path).await;
    let _ = fs::remove_file(&input_path);
    result
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    fn hashes(items: &[(&str, Option<&str>)]) -> SourceHashes {
        items
            .iter()
            .map(|(path, hash)| (path.to_string(), hash.map(str::to_owned)))
            .collect()
    }

    #[test]
    fn source_changes_are_counted_against_the_last_run() {
        let imported = hashes(&[
            ("a.md", Some("1")),
            ("b.md", Some("1")),
            ("gone.md", Some("1")),
        ]);
        // The last run saw `scan.pdf` and refused it: not news.
        let reviewed = hashes(&[
            ("a.md", Some("1")),
            ("b.md", Some("1")),
            ("gone.md", Some("1")),
            ("scan.pdf", None),
        ]);
        let current = hashes(&[
            ("a.md", Some("2")),
            ("b.md", None),
            ("scan.pdf", Some("9")),
            ("new.md", Some("1")),
        ]);
        assert_eq!(
            count_source_changes(&current, &imported, Some(&reviewed)),
            SourceChanges {
                added: 1,
                changed: 1,
                deleted: 1
            }
        );
        // Without that record a refused file looks like a new one, so neither
        // is reported.
        assert_eq!(
            count_source_changes(&current, &imported, None),
            SourceChanges {
                added: 0,
                changed: 1,
                deleted: 1
            }
        );
    }

    #[test]
    fn source_hashes_read_from_both_state_files() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state.json");
        assert_eq!(read_source_hashes(&state, true).unwrap(), None);
        fs::write(
            &state,
            r#"{"sources":{"a.md":{"status":"imported","sourceSha256":"1"},"b.md":{"pending":{}}}}"#,
        )
        .unwrap();
        assert_eq!(
            read_source_hashes(&state, true).unwrap().unwrap(),
            hashes(&[("a.md", Some("1"))])
        );
        fs::write(&state, r#"{"sources":{"a.md":"1","scan.pdf":null}}"#).unwrap();
        assert_eq!(
            read_source_hashes(&state, false).unwrap().unwrap(),
            hashes(&[("a.md", Some("1")), ("scan.pdf", None)])
        );
    }

    #[test]
    fn maintainer_input_drops_verbatim_drive_prefixes_before_node_sees_them() {
        let mut input = json!({
            "documentsRoot": r"\\?\D:\team\documents",
            "knowledgeRoot": r"\\?\D:\team\knowledge",
            "workRoot": "//?/D:/team/work",
            "sources": ["documents/AI行业应用/"],
            "compilerModel": "team/旗舰"
        });
        assert!(rewrite_verbatim_node_paths(&mut input));
        assert_eq!(input["documentsRoot"], r"D:\team\documents");
        assert_eq!(input["knowledgeRoot"], r"D:\team\knowledge");
        assert_eq!(input["workRoot"], "D:/team/work");
        assert_eq!(input["sources"][0], "documents/AI行业应用/");
        assert_eq!(input["compilerModel"], "team/旗舰");
        assert!(!rewrite_verbatim_node_paths(&mut input));
    }

    #[test]
    fn extract_document_only_accepts_documents_paths() {
        assert_eq!(
            documents_source_path("documents/hr/合同.pdf").unwrap(),
            "documents/hr/合同.pdf"
        );
        assert!(documents_source_path("knowledge/wiki/index.md").is_err());
        assert!(documents_source_path("documents/../secret.pdf").is_err());
    }

    #[test]
    fn source_directories_are_normalized_under_documents() {
        assert_eq!(
            normalize_source_directory("documents/handbook/").unwrap(),
            "documents/handbook/"
        );
        assert_eq!(
            normalize_source_selection("documents/handbook/2024/").unwrap(),
            "documents/handbook/2024/"
        );
        assert_eq!(
            normalize_source_selection(r"documents\handbook\制度.PDF").unwrap(),
            "documents/handbook/制度.PDF"
        );
        assert!(normalize_source_selection("documents/handbook/notes.bin").is_err());
        assert!(normalize_source_directory("../secrets").is_err());
        assert!(normalize_source_directory("knowledge/wiki").is_err());
        assert!(normalize_source_directory("documents/_secrets/").is_err());
        assert!(normalize_source_directory("documents/").is_err());
    }

    #[test]
    fn source_tree_includes_nested_folders_and_files() {
        let mut entries = BTreeSet::new();
        insert_known_source(&mut entries, "documents/handbook/2024/制度.pdf");
        insert_known_source(&mut entries, r"documents\handbook\leave.md");
        insert_known_source(&mut entries, "documents/training/");
        insert_known_source(
            &mut entries,
            "documents/handbook/secret/_secrets/hidden.pdf",
        );
        let tree = build_source_tree(&entries);
        assert_eq!(tree.len(), 2);
        assert_eq!(tree[0].path, "documents/handbook/");
        assert_eq!(tree[0].kind, "folder");
        let nested = tree[0]
            .children
            .iter()
            .find(|node| node.path == "documents/handbook/2024/")
            .expect("nested folder");
        assert_eq!(nested.children.len(), 1);
        assert_eq!(nested.children[0].path, "documents/handbook/2024/制度.pdf");
        assert_eq!(nested.children[0].kind, "file");
        assert!(tree[0]
            .children
            .iter()
            .any(|node| node.path == "documents/handbook/leave.md"));
        assert_eq!(tree[1].path, "documents/training/");
        assert!(selection_covers(
            "documents/handbook/2024/",
            "documents/handbook/2024/制度.pdf"
        ));
        assert!(!selection_covers(
            "documents/handbook/2024/制度.pdf",
            "documents/handbook/2024/其它.pdf"
        ));
    }

    #[test]
    fn a_listed_file_with_an_unsupported_extension_is_not_a_folder() {
        let mut entries = BTreeSet::new();
        insert_known_source(&mut entries, "documents/hr/video.mp4");
        insert_known_source(&mut entries, "documents/hr/README");
        insert_known_source(&mut entries, "documents/backup.zip");
        let expected: BTreeSet<String> = ["documents/hr/".to_string()].into_iter().collect();
        assert_eq!(entries, expected);
    }

    #[test]
    fn document_extraction_is_bounded_by_the_documents_folder() {
        let dir = tempfile::tempdir().unwrap();
        let documents = dir.path().join("documents");
        fs::create_dir_all(documents.join("hr")).unwrap();
        let inside = documents.join("hr/leave.pdf");
        fs::write(&inside, b"pdf").unwrap();
        let outside = dir.path().join("secret.pdf");
        fs::write(&outside, b"pdf").unwrap();

        assert_eq!(
            resolve_document_file(&documents, inside.to_str().unwrap()).unwrap(),
            inside.canonicalize().unwrap()
        );
        assert!(resolve_document_file(&documents, outside.to_str().unwrap()).is_err());
        let climbing = documents.join("..").join("secret.pdf");
        assert!(resolve_document_file(&documents, climbing.to_str().unwrap()).is_err());
        // A folder, and a file that has not been downloaded.
        assert!(resolve_document_file(&documents, documents.to_str().unwrap()).is_err());
        let absent = documents.join("hr/absent.pdf");
        assert!(resolve_document_file(&documents, absent.to_str().unwrap()).is_err());
    }

    #[test]
    fn document_source_path_rejects_parent_segments_only() {
        assert_eq!(
            documents_source_path("documents/hr/报告..pdf").unwrap(),
            "documents/hr/报告..pdf"
        );
        assert!(documents_source_path("documents/../secret.pdf").is_err());
        assert!(documents_source_path("knowledge/a.md").is_err());
    }

    #[test]
    fn rollback_keeps_lf_when_git_is_set_to_convert_line_endings() {
        let dir = tempfile::tempdir().unwrap();
        let wiki = dir.path();
        let git = |args: &[&str]| {
            let status = wiki_git(wiki)
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        git(&["init", "-q"]);
        fs::write(wiki.join("page.md"), b"one\ntwo\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "page"]);
        git(&["config", "core.autocrlf", "true"]);
        fs::write(wiki.join("page.md"), b"half written").unwrap();
        fs::write(wiki.join("stray.md"), b"stray").unwrap();

        rollback_unfinished_wiki(wiki).unwrap();

        assert_eq!(fs::read(wiki.join("page.md")).unwrap(), b"one\ntwo\n");
        assert!(!wiki.join("stray.md").exists());
    }

    #[test]
    fn unsupported_formats_are_listed_before_compile() {
        assert_eq!(
            unsupported_document_paths([
                "documents/handbook/leave.md",
                "documents/handbook/leave.doc",
                "documents/handbook/leave.docx",
                "documents/handbook/old.rtf",
                "documents/handbook/notes.ODT",
                "documents/handbook/book.epub",
                "documents/readme.md",
                "documents/handbook/",
            ]),
            vec![
                "documents/handbook/book.epub".to_string(),
                "documents/handbook/notes.ODT".to_string(),
                "documents/handbook/old.rtf".to_string(),
            ]
        );
    }

    #[test]
    fn device_compiler_models_skip_the_team_gateway() {
        assert!(compiler_uses_team_gateway("glm-4.6"));
        assert!(compiler_uses_team_gateway("team/glm-4.6"));
        assert!(compiler_uses_team_gateway("default"));
        assert!(!compiler_uses_team_gateway("anthropic/claude-sonnet"));
    }

    #[test]
    fn prepare_request_reads_compiler_model() {
        let parsed: PrepareRequest = serde_json::from_value(json!({
            "teamId": "team-1",
            "sourceDirectories": ["documents/handbook/"],
            "compilerModel": "glm-4.6",
            "aclPrefixes": [],
            "known": []
        }))
        .unwrap();
        assert_eq!(parsed.compiler_model.as_deref(), Some("glm-4.6"));
        assert!(parsed.large_source_choices.is_none());
    }

    #[test]
    fn large_source_decision_round_trips_between_runner_and_frontend() {
        let parsed: PrepareRequest = serde_json::from_value(json!({
            "teamId": "team-1",
            "sourceDirectories": ["documents/营运部/"],
            "aclPrefixes": [],
            "known": [],
            "largeSourceChoices": { "documents/营运部/整车成本.csv": "profile" }
        }))
        .unwrap();
        assert_eq!(
            parsed
                .large_source_choices
                .unwrap()
                .get("documents/营运部/整车成本.csv")
                .map(String::as_str),
            Some("profile")
        );

        let summary: PrepareSummary = serde_json::from_value(json!({
            "runId": "run-1",
            "nodeId": "node-a",
            "baseTreeHash": null,
            "targetCommit": "",
            "targetTreeHash": "",
            "sourceCount": 2,
            "added": 0,
            "updated": 0,
            "deleted": 0,
            "failed": 0,
            "visionPages": 0,
            "estimatedCost": null,
            "currency": "CNY",
            "canPublish": false,
            "blockers": [],
            "largeSources": [{
                "path": "documents/营运部/整车成本.csv",
                "chars": 186000,
                "limit": 50000,
                "kind": "table",
                "encoding": "gb18030",
                "parts": 6,
                "maxParts": 20,
                "options": ["profile", "segment", "skip"],
                "defaultChoice": "profile"
            }],
            "needsLargeSourceDecision": true
        }))
        .unwrap();
        let back = serde_json::to_value(&summary).unwrap();
        assert_eq!(back["needsLargeSourceDecision"], json!(true));
        assert_eq!(back["largeSources"][0]["maxParts"], json!(20));
        assert_eq!(back["largeSources"][0]["encoding"], json!("gb18030"));
        assert!(back["largeSources"][0].get("reason").is_none());
    }

    #[test]
    fn documents_path_stays_under_documents_root() {
        let root = PathBuf::from("/tmp/team/documents");
        let abs = root.join("handbook").join("leave.md");
        assert_eq!(
            to_documents_path(&root, &abs).unwrap(),
            "documents/handbook/leave.md"
        );
        assert!(to_documents_path(&root, Path::new("/tmp/elsewhere/a.md")).is_err());
    }

    #[test]
    fn publish_stage_cannot_be_skipped_or_replayed() {
        let state = KbMaintainerState::default();
        let run = ActiveRun {
            run_id: "run-1".into(),
            team_id: "team-1".into(),
            input_path: std::path::PathBuf::from("/tmp/input.json"),
            lock_path: std::path::PathBuf::from("/tmp/lock"),
            requires_cost_acceptance: false,
        };
        state.set_active(run).unwrap();
        assert!(state.take_for_publish("wrong-run").is_err());
        assert!(state.take_for_publish("run-1").is_ok());
        assert!(state.take_for_publish("run-1").is_err());
    }

    fn disk_team(api_key: &str) -> Value {
        json!({
            "name": "Team",
            "options": {
                "baseURL": "http://127.0.0.1:43111/ai/v1/teams/abc",
                "apiKey": api_key
            },
            "models": {
                "default": { "name": "default" },
                "max": { "name": "max" }
            }
        })
    }

    #[test]
    fn compiler_errors_are_presented_without_pipeline_terms() {
        assert_eq!(
            humanize_compiler_error(
                "Error: whitelist intersects restricted documents ACL: documents/hr/"
            ),
            "A selected source folder is restricted. Choose only folders visible to the whole team."
        );
        assert_eq!(
            humanize_compiler_error("Error: knowledge/_schema.md is missing\n at dryRun"),
            "The team folder is not on this computer yet. Rebuild it from the Knowledge column, then maintain Wiki again."
        );
        assert_eq!(
            humanize_compiler_error("Error: knowledge/_schema.md is empty\n at dryRun"),
            "The team's Wiki rules file (knowledge/_schema.md) is empty. Write the rules into it, or delete it to restore the default, then maintain Wiki again."
        );
        assert_eq!(
            humanize_compiler_error("Error: source prefix escape is not allowed"),
            "Files placed directly in Documents are not a Wiki source. Choose a folder inside Documents."
        );
        assert_eq!(
            humanize_compiler_error(
                "Error: Team AI gateway is not available. Open a team session once, then maintain Wiki again.\n    at loadTeamGateway"
            ),
            "Team AI is not available. Open a team session once, then maintain Wiki again."
        );
        assert_eq!(
            humanize_compiler_error(
                "Error: The managed Agent runtime is not installed. Finish local Agent setup, then try again."
            ),
            "The managed Agent runtime is not installed. Finish local Agent setup, then try again."
        );
        assert_eq!(
            humanize_compiler_error(
                "Error: quality check failed: pages/knowledge-base.md: dead wiki link target"
            ),
            "This Wiki compile needs another maintenance run before it can be published."
        );
    }

    #[test]
    fn gateway_token_comes_from_resolved_provider_team() {
        let (payload, token) = gateway_from_disk_team(&disk_team("tok_live_ai_invoke")).unwrap();
        assert_eq!(token, "tok_live_ai_invoke");
        let parsed: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(parsed["baseUrl"], "http://127.0.0.1:43111/ai/v1/teams/abc");
        assert_eq!(parsed["apiKeyEnv"], "tc_gateway_token");
        assert_eq!(parsed["models"][0]["id"], "default");
        assert!(!payload.contains("tok_live_ai_invoke"));
    }

    #[test]
    fn gateway_token_rejects_placeholder_and_legacy_virtual_keys() {
        assert!(gateway_from_disk_team(&disk_team("${tc_gateway_token}")).is_err());
        assert!(gateway_from_disk_team(&disk_team("sk-tc-actor-leftover")).is_err());
        assert!(gateway_from_disk_team(&disk_team("")).is_err());
    }

    #[test]
    fn run_lock_recovers_after_a_crash_but_rejects_a_live_owner() {
        let dir = tempfile::tempdir().unwrap();
        let lock = dir.path().join("run.lock");
        fs::write(&lock, b"").unwrap();
        acquire_run_lock(&lock).unwrap();
        assert!(acquire_run_lock(&lock).is_err());
    }

    #[test]
    fn missing_checkpoint_object_is_named_without_the_presigned_url() {
        assert_eq!(
            checkpoint_http_failure(
                "download",
                Some(reqwest::StatusCode::NOT_FOUND),
                "secret-url"
            ),
            "Wiki checkpoint object is missing."
        );
        assert_eq!(
            checkpoint_http_failure("download", Some(reqwest::StatusCode::FORBIDDEN), "HTTP 403"),
            "Cannot download Wiki checkpoint: HTTP 403"
        );
        assert_eq!(
            checkpoint_http_failure("upload", Some(reqwest::StatusCode::NOT_FOUND), "HTTP 404"),
            "Cannot upload Wiki checkpoint: HTTP 404"
        );
    }

    #[test]
    fn checkpoint_transfer_never_reads_outside_the_team_work_root() {
        let root = tempfile::tempdir().unwrap();
        let checkpoints = root.path().join("state/checkpoints");
        fs::create_dir_all(&checkpoints).unwrap();
        let inside = checkpoints.join("1-checkpoint.zip");
        fs::write(&inside, b"checkpoint").unwrap();
        assert_eq!(
            validate_checkpoint_file_path(root.path(), &inside).unwrap(),
            inside.canonicalize().unwrap()
        );

        let outside = tempfile::NamedTempFile::new().unwrap();
        assert!(validate_checkpoint_file_path(root.path(), outside.path()).is_err());
    }

    #[test]
    fn missing_wiki_resources_name_the_expected_file() {
        let missing_root = tempfile::tempdir().unwrap();
        let absent = missing_root
            .path()
            .join("no-such-app/kb-maintainer/desktop-runner.js");
        let absent_message = missing_wiki_resources_message(&absent);
        assert!(absent_message.contains("Wiki maintenance resources are missing from this build"));
        assert!(absent_message.contains("was not packaged"));
        assert!(absent_message.contains(absent.to_str().unwrap()));

        let incomplete = tempfile::tempdir().unwrap();
        let script = incomplete.path().join("kb-maintainer/desktop-runner.js");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        let incomplete_message = missing_wiki_resources_message(&script);
        assert!(incomplete_message.contains("present but incomplete"));
        assert!(incomplete_message.contains("desktop-runner.js"));
    }
}
