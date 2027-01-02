//! Control-socket handler for knowledge-base MCP tools.
//!
//! Wire shape follows `skills-manage`: a JSON envelope
//! `{ "cmd": "knowledge", "action": ..., ... }` on the daemon control socket,
//! handled here as pure vault file operations. The agent-facing MCP manifest
//! (`assets/knowledge-templates/mcp-manifest.json`) is the discovery surface
//! that turns these into tools for MCP hosts; this module is deliberately
//! transport-agnostic.
//!
//! Tool surface (docs/plans/2026-08-31-team-knowledge-base-program.md §附录 D):
//! - `create`        — create one page from a template (adr / runbook / domain-index / page)
//! - `write`         — write or edit a page (overwrite, path-locked to the vault)
//! - `salvage`       — capture a conversation conclusion into a vault page
//!   (legacy; writes `00-salvage/` which syncs. New product path is `propose`)
//! - `propose`       — draft a session conclusion into the local inbox (not vault)
//! - `inbox_list` / `inbox_get` / `inbox_discard` — review-inbox bookkeeping
//! - `publish`       — write a pending candidate: a session conclusion into
//!   `documents/<folder>/`, which the Wiki is compiled from, or into the vault
//! - `search`        — substring search across the vault, no index (see `search.rs`)
//! - `read`          — fetch a few authorised-by-path-in-vault chunks (see `read.rs`)
//! - `manifest_get`  — read knowledge.manifest.yaml
//! - `manifest_set`  — update manifest fields (visibility change needs confirm:true)
//! - `health`        — freshness / coverage stats
//!
//! Vault writes (`create` / `write` / `salvage` / `publish`) stay inside the
//! active team's `knowledge/` root, except a `publish` to `documents/…`. `propose` writes
//! `state/knowledge-inbox/` instead — see
//! docs/specs/2026-09-11-session-knowledge-review-design.md.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::sync::oss::state::{ForbiddenPaths, LocalSyncState};

use crate::config::{
    global_team_store::sync_content_root,
    knowledge_templates::{domain_index_template, today_iso},
    layout,
};

const MAX_SEARCH_RESULTS: usize = 50;
const SALVAGE_DIR: &str = "00-salvage";
/// How far `salvage` will walk the `-2`, `-3`, … suffixes before giving up.
/// Only a runaway caller reaches this; a human salvaging by hand never will.
const MAX_SALVAGE_SUFFIX: usize = 50;
const STALE_DAYS_RUNBOOK: i64 = 90;
const STALE_DAYS_UPDATED: i64 = 90;

#[path = "knowledge/inbox.rs"]
pub(crate) mod inbox;
#[path = "knowledge/read.rs"]
mod read;
#[cfg(test)]
#[path = "knowledge/retrieval_eval.rs"]
mod retrieval_eval;
#[path = "knowledge/search.rs"]
mod search;
#[path = "knowledge/source_ref.rs"]
mod source_ref;
#[path = "knowledge/text_match.rs"]
pub(crate) mod text_match;

pub(super) fn err(code: &str, message: impl Into<String>) -> String {
    json!({ "ok": false, "error": message.into(), "errorCode": code }).to_string()
}

pub(super) fn ok(result: Value) -> String {
    json!({ "ok": true, "result": result }).to_string()
}

/// The active team, or an error envelope when the daemon is unclaimed —
/// knowledge is team-scoped by construction.
fn active_team_id() -> Result<String, String> {
    let team_id = layout::active_team();
    if team_id == layout::UNCLAIMED_TEAM {
        return Err(err(
            "no_team",
            "daemon is not onboarded to a team; knowledge vault is team-scoped",
        ));
    }
    Ok(team_id)
}

/// `<team>/shared/team-sync/knowledge` — the synced vault itself.
fn vault_root(team_id: &str) -> PathBuf {
    sync_content_root(team_id).join("knowledge")
}

/// `<team>/state/knowledge-index` — where a build that kept an index put it.
///
/// Nothing writes here any more: `search` reads the pages directly. The path
/// survives so the next search can delete what an older daemon left, the same
/// way it deletes the even older copy from inside the vault — that one was
/// being uploaded to the whole team as ordinary content.
fn stale_index_root(team_id: &str) -> PathBuf {
    layout::team_state_dir(team_id).join("knowledge-index")
}

/// Resolve a caller-supplied relative path against the vault root, rejecting
/// anything that escapes it.
pub(super) fn resolve_in_vault(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim();
    if rel.is_empty() {
        return Err(err("invalid_path", "path is required"));
    }
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err(err("invalid_path", "path must be relative to the vault"));
    }
    let mut clean = PathBuf::new();
    for comp in rel_path.components() {
        match comp {
            std::path::Component::Normal(part) => clean.push(part),
            std::path::Component::CurDir => {}
            _ => {
                return Err(err(
                    "invalid_path",
                    "path must not contain '..' or other escapes",
                ))
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(err("invalid_path", "path is required"));
    }
    Ok(root.join(clean))
}

/// The LLM Wiki subtree. Only the kb-maintainer's publish step writes it; any
/// other write makes the next publish refuse the vault as externally modified.
const WIKI_DIR: &str = "wiki";

/// Partner-managed read-only knowledge mounts (`knowledge/_partner/<provider>/<mountKey>/`).
/// Reconciled locally by `TeamCapabilityPackReconciler` and never writable by
/// agents or teammates (#2941).
const PARTNER_MOUNT_DIR: &str = "_partner";

/// Refuse a write whose vault-relative path falls inside [`WIKI_DIR`] or
/// [`PARTNER_MOUNT_DIR`]. Compared case-insensitively because macOS and Windows
/// file systems are.
pub(super) fn refuse_wiki_write(rel: &str) -> Result<(), String> {
    let first = Path::new(rel.trim())
        .components()
        .find_map(|comp| match comp {
            std::path::Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        });
    match first {
        Some(part) if part.eq_ignore_ascii_case(WIKI_DIR) => Err(err(
            "wiki_read_only",
            "wiki/ is compiled from Documents by the Wiki maintainer and cannot be written directly. Put the content into a Documents folder that feeds the Wiki instead.",
        )),
        Some(part) if part.eq_ignore_ascii_case(PARTNER_MOUNT_DIR) => Err(err(
            "read_only_mount",
            "_partner/ is a read-only partner-managed knowledge mount and cannot be modified directly. Copy the page into an editable knowledge/ folder first.",
        )),
        _ => Ok(()),
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The sync path for a vault-relative page — what the engine and the path ACL
/// key on. The vault is the `knowledge/` prefix of the synced tree.
fn sync_path(rel: &str) -> String {
    format!("knowledge/{}", rel.trim_start_matches('/'))
}

/// Fields to add to a write's reply when the sync engine already knows this
/// path — or the directory holding it — is not reaching the team.
///
/// **Reported, never refused.** The caller asked for the page to exist, and a
/// page that exists locally is strictly better than one that exists nowhere.
/// What these tools must stop doing is answering a bare `ok: true`, which an
/// agent reads as "shared with the team" and then tells the user so. The write
/// lands, the server 403s on the next tick, `engine::record_forbidden` drops it
/// from the dirty set at debug level — deliberately quiet — and the page never
/// reaches a single teammate while everyone involved believes it did.
///
/// The wording is deliberately about what is observable rather than about
/// permissions. The ACL design keeps a restricted directory's existence away
/// from a device that is not granted it: the refusal is logged at debug rather
/// than warn, kept out of the error counts, and expires so a later grant heals
/// silently. Saying "not syncing" honours that; saying "you lack access to
/// this directory" would not.
///
/// Absence of these fields is **not** a promise that the page will sync. It
/// means no refusal has been recorded — which is also the answer for a team
/// that has never had a sync failure at all.
fn team_sync_fields(blocked: &ForbiddenPaths, rel: &str) -> Option<(&'static str, String)> {
    if !blocked.blocks(&sync_path(rel), now_secs()) {
        return None;
    }
    Some((
        "not-syncing",
        "saved on this device; this path is not currently syncing to the team".to_string(),
    ))
}

/// Merge [`team_sync_fields`] into a reply body.
fn with_team_sync(mut body: serde_json::Map<String, Value>, note: Option<(&str, String)>) -> Value {
    if let Some((status, message)) = note {
        body.insert("teamSync".into(), Value::String(status.to_string()));
        body.insert("teamSyncNote".into(), Value::String(message));
    }
    Value::Object(body)
}

pub(super) fn str_field<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// `offset` for a read: where to resume a page an earlier read cut short.
pub(crate) fn read_offset(payload: &Value, refs: usize) -> Result<usize, String> {
    let offset = payload.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    if offset > 0 && refs != 1 {
        return Err(err(
            "invalid_query",
            "offset continues one page; pass exactly one sourceRef with it",
        ));
    }
    Ok(offset)
}

/// Run one knowledge command and answer on `reply_tx`.
///
/// A free function on a blocking pool, not a method awaited inline. It never
/// touched `DaemonServer` — taking `&self` was the only thing keeping it on the
/// socket select loop — and `search` now reads every page in the vault with
/// blocking IO, so it is the last thing that should hold that loop. Its
/// neighbour `CursorPermission` spawns for exactly this reason, with a comment
/// saying it must never run inline there.
pub(crate) fn spawn_knowledge(payload: Value, reply_tx: tokio::sync::oneshot::Sender<String>) {
    tokio::task::spawn_blocking(move || {
        let _ = reply_tx.send(handle_knowledge_inner(payload));
    });
}

fn handle_knowledge_inner(payload: Value) -> String {
    let action = str_field(&payload, "action").unwrap_or("");
    let team_id = match active_team_id() {
        Ok(id) => id,
        Err(e) => return e,
    };
    let root = vault_root(&team_id);
    // Read once per command rather than per file. Cheap (one small JSON) and
    // only for the actions that write — `search` and `health` have nothing to
    // say about whether a page reaches the team.
    let blocked = match action {
        "create" | "write" | "salvage" | "publish" => LocalSyncState::peek_forbidden(&team_id),
        _ => ForbiddenPaths::default(),
    };
    let inbox = inbox::inbox_dir(&team_id);
    let quota = match action {
        // A write that landed while the team is over its ceiling must not come
        // back as a bare ok. Search and read have nothing to say about it.
        "create" | "write" | "salvage" | "publish" => LocalSyncState::peek_quota(&team_id),
        _ => None,
    };
    let reply = match action {
        "create" => knowledge_create(&root, &payload, &blocked),
        "write" => knowledge_write(&root, &payload, &blocked),
        "salvage" => knowledge_salvage(&root, &payload, &blocked),
        "propose" => inbox::propose(&team_id, &inbox, &payload),
        "inbox_list" => inbox::inbox_list(&inbox),
        "inbox_get" => inbox::inbox_get(&inbox, &payload),
        "inbox_discard" => inbox::inbox_discard(&inbox, &payload),
        "publish" => inbox::publish(
            &inbox,
            &root,
            &inbox::Library::for_team(&team_id),
            &payload,
            &blocked,
        ),
        "search" => search::search(&root, &stale_index_root(&team_id), &payload),
        "read" => read::read(&root, &payload),
        "manifest_get" => manifest_get(&root),
        "manifest_set" => manifest_set(&root, &payload),
        "health" => health(&root),
        other => err(
            "unknown_action",
            format!(
                "unknown knowledge action '{other}'; expected \
                 create|write|salvage|propose|inbox_list|inbox_get|\
                 inbox_discard|publish|search|read|manifest_get|manifest_set|health"
            ),
        ),
    };
    annotate_quota(reply, quota.as_ref())
}

/// Tell a successful write that the file is local only, because the team is
/// at its sync ceiling.
///
/// The page still exists — refusing the write would lose it. What must not
/// happen is `ok: true` with no note, which an agent reads as "the team has
/// this now". An error reply is left alone: nothing was saved.
pub(crate) fn annotate_quota(
    reply: String,
    quota: Option<&crate::sync::oss::state::QuotaBlock>,
) -> String {
    let Some(quota) = quota else {
        return reply;
    };
    let Ok(mut v) = serde_json::from_str::<Value>(&reply) else {
        return reply;
    };
    if v.get("ok") != Some(&Value::Bool(true)) {
        return reply;
    }
    let Some(result) = v.get_mut("result").and_then(Value::as_object_mut) else {
        return reply;
    };
    result.insert("teamSync".into(), Value::String("quota-exceeded".into()));
    result.insert("teamSyncNote".into(), Value::String(quota_sync_note(quota)));
    serde_json::to_string(&v).unwrap_or(reply)
}

fn quota_sync_note(quota: &crate::sync::oss::state::QuotaBlock) -> String {
    use crate::sync::oss::error::QuotaKind;
    match quota.kind {
        QuotaKind::Files => match (quota.used, quota.limit) {
            (Some(used), Some(limit)) => format!(
                "saved on this device, but not synced to the team: the team file limit is reached ({used} of {limit} files)"
            ),
            _ => "saved on this device, but not synced to the team: the team file limit is reached"
                .to_string(),
        },
        QuotaKind::Bytes => match (quota.used, quota.limit) {
            (Some(used), Some(limit)) => format!(
                "saved on this device, but not synced to the team: team storage is full ({used} of {limit} bytes)"
            ),
            _ => "saved on this device, but not synced to the team: team storage is full".to_string(),
        },
    }
}

// --- create / write / salvage --------------------------------------------

/// Build the page body for `create` / `salvage`. `template:` is optional;
/// `content:` overrides the template body when given.
/// The bytes a new page starts life with.
///
/// `kind` used to be accepted here as a second spelling of `template`, and the
/// MCP manifest never mentioned it — a parameter an agent could only find by
/// reading this file. The manifest is the contract; `template` is what it
/// documents, so that is now the only spelling.
fn page_body(
    template: Option<&str>,
    title: &str,
    content: Option<&str>,
    today: &str,
) -> Result<String, String> {
    let k = template.unwrap_or("page");
    // A caller-supplied body always wins — the template is only the default.
    if let Some(body) = content {
        // Stamped, unless the caller brought their own frontmatter. Without a
        // `type` and an `updated`, `health()` reads no date off the page and it
        // never counts toward the freshness figures — and pages written through
        // these tools are exactly the ones whose freshness is worth watching.
        //
        // Content that already opens with `---` is written verbatim: frontmatter
        // is only frontmatter at the very start of the file, so prepending a
        // `# {title}` heading would turn the block into body text and lose the
        // very fields the caller set. Bring your own frontmatter and you own the
        // whole page, heading included.
        if body.trim_start().starts_with("---") {
            let body = body.trim_start();
            return Ok(if body.ends_with('\n') {
                body.to_string()
            } else {
                format!("{body}\n")
            });
        }
        return Ok(format!(
            "---\ntype: {k}\nupdated: {today}\n---\n\n# {title}\n\n{body}\n"
        ));
    }
    let raw = match k {
        "adr" => include_str!("../../../assets/knowledge-templates/adr-template.md"),
        "runbook" => include_str!("../../../assets/knowledge-templates/runbook-template.md"),
        "domain-index" => domain_index_template(),
        "page" => "# {{TITLE}}\n",
        other => {
            return Err(format!(
                "unknown kind/template '{other}'; expected adr | runbook | domain-index | page"
            ))
        }
    };
    Ok(raw.replace("{{TITLE}}", title).replace("{{DATE}}", today))
}

pub(super) fn create_or_write(
    root: &Path,
    payload: &Value,
    overwrite: bool,
    blocked: &ForbiddenPaths,
) -> String {
    let Some(path) = str_field(payload, "path") else {
        return err("invalid_path", "path is required (relative to the vault)");
    };
    let target = match resolve_in_vault(root, path) {
        Ok(t) => t,
        Err(e) => return e,
    };
    if let Err(e) = refuse_wiki_write(path) {
        return e;
    }
    if !overwrite && target.exists() {
        return err(
            "already_exists",
            format!("'{path}' already exists; refusing to overwrite"),
        );
    }
    let title = str_field(payload, "title").unwrap_or("Untitled");
    let content = str_field(payload, "content");
    let template = str_field(payload, "template");
    let today = today_iso();
    let body = match page_body(template, title, content, &today) {
        Ok(b) => b,
        Err(e) => return err("invalid_kind", e),
    };
    if let Some(parent) = target.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return err("write_failed", format!("creating parent dirs failed: {e}"));
        }
    }
    // Before the write: afterwards the file exists by definition, so this
    // reported `overwritten: true` for every `write`, including one that
    // created the page.
    let existed = target.exists();
    match std::fs::write(&target, body) {
        Ok(()) => {
            let rel = target
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| target.to_string_lossy().into_owned());
            let mut body = serde_json::Map::new();
            body.insert("path".into(), Value::String(rel.clone()));
            body.insert("overwritten".into(), Value::Bool(overwrite && existed));
            ok(with_team_sync(body, team_sync_fields(blocked, &rel)))
        }
        Err(e) => err("write_failed", format!("write failed: {e}")),
    }
}

fn knowledge_create(root: &Path, payload: &Value, blocked: &ForbiddenPaths) -> String {
    create_or_write(root, payload, false, blocked)
}

fn knowledge_write(root: &Path, payload: &Value, blocked: &ForbiddenPaths) -> String {
    create_or_write(root, payload, true, blocked)
}

fn knowledge_salvage(root: &Path, payload: &Value, blocked: &ForbiddenPaths) -> String {
    let Some(content) = str_field(payload, "content") else {
        return err("invalid_content", "content is required for salvage");
    };
    let title = str_field(payload, "title").unwrap_or("salvaged-note");
    let source = str_field(payload, "source").unwrap_or("unknown");
    let session_id = str_field(payload, "session_id").unwrap_or("");
    let today = today_iso();
    let slug = slugify(title);
    let body = format!(
        "---\ntype: salvage\nsource: {source}\nsession-id: {session_id}\nsalvaged: {today}\n---\n\n# {title}\n\n{content}\n"
    );
    let dir = match resolve_in_vault(root, SALVAGE_DIR) {
        Ok(d) => d,
        Err(e) => return e,
    };
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err("write_failed", format!("creating salvage dir failed: {e}"));
    }

    // Two conclusions salvaged the same day can legitimately share a slug.
    // Refusing the second one loses it — the content exists nowhere but the
    // conversation the caller is salvaging *from*. Take the next free suffix
    // instead, with `create_new` so the check and the write are one step.
    for n in 1..=MAX_SALVAGE_SUFFIX {
        let name = if n == 1 {
            format!("{today}-{slug}.md")
        } else {
            format!("{today}-{slug}-{n}.md")
        };
        let target = dir.join(&name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(mut file) => {
                return match std::io::Write::write_all(&mut file, body.as_bytes()) {
                    Ok(()) => {
                        let rel = format!("{SALVAGE_DIR}/{name}");
                        let mut body = serde_json::Map::new();
                        body.insert("path".into(), Value::String(rel.clone()));
                        ok(with_team_sync(body, team_sync_fields(blocked, &rel)))
                    }
                    Err(e) => err("write_failed", format!("write failed: {e}")),
                };
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return err("write_failed", format!("write failed: {e}")),
        }
    }
    err(
        "already_exists",
        format!("'{SALVAGE_DIR}/{today}-{slug}' already has {MAX_SALVAGE_SUFFIX} notes"),
    )
}

/// Filename slug for a human title. Keeps letters and digits of any script,
/// turns every other run into a single `-`.
///
/// It used to keep only `is_ascii_alphanumeric`, and to *skip* whitespace
/// rather than separate on it. Both halves were wrong for the language this
/// vault is mostly written in: a title of pure Chinese produced an empty slug
/// and fell back to `note`, so every Chinese salvage on a given day landed on
/// the same filename — and salvage refused to overwrite, which meant the
/// second note of the day was simply lost. `Push 文案公式` kept only `push`
/// and `Push outage runbook` came out as `pushoutagerunbook`.
fn slugify(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    // Truncate first, then trim: cutting at 48 can land on a separator.
    let capped: String = out.trim_matches('-').chars().take(48).collect();
    let trimmed = capped.trim_matches('-');
    if trimmed.is_empty() {
        "note".to_string()
    } else {
        trimmed.to_string()
    }
}

// --- manifest (lenient YAML subset — the manifest is user-edited) ---------

const MANIFEST: &str = "knowledge.manifest.yaml";

fn manifest_get(root: &Path) -> String {
    let path = root.join(MANIFEST);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return err("no_manifest", "this team has no knowledge.manifest.yaml");
    };
    ok(json!({ "raw": raw }))
}

fn manifest_set(root: &Path, payload: &Value) -> String {
    let path = root.join(MANIFEST);
    let Ok(mut raw) = std::fs::read_to_string(&path) else {
        return err("no_manifest", "this team has no knowledge.manifest.yaml");
    };
    let mut updates: Vec<(&str, &str)> = Vec::new();
    // Visibility flips demand an explicit confirm flag — an agent must not
    // silently open the vault to the org (附录 D 安全约束).
    if let Some(vis) = str_field(payload, "visibility") {
        let confirm = payload
            .get("confirm")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !confirm {
            return err(
                "confirm_required",
                "visibility change requires confirm=true (publishing is a considered action)",
            );
        }
        if vis != "private" && vis != "org" {
            return err("invalid_value", "visibility must be 'private' or 'org'");
        }
        updates.push(("visibility", vis));
    }
    for key in ["summary", "team", "title"] {
        if let Some(value) = str_field(payload, key) {
            updates.push((key, value));
        }
    }
    if updates.is_empty() {
        return err(
            "nothing_to_set",
            "give at least one of visibility, summary, team, title",
        );
    }

    // All or nothing. A key the manifest does not have cannot be written by a
    // line rewriter, and answering `ok` for it — which is what happened before
    // — tells the caller a setting took effect that does not exist anywhere.
    let mut missing = Vec::new();
    for (key, value) in &updates {
        match replace_lenient_yaml_scalar(&raw, key, value) {
            Some(next) => raw = next,
            None => missing.push(*key),
        }
    }
    if !missing.is_empty() {
        return err(
            "unknown_key",
            format!(
                "{MANIFEST} has no {} to set; nothing was written",
                missing.join(", ")
            ),
        );
    }

    match std::fs::write(&path, &raw) {
        Ok(()) => {
            let keys: Vec<&str> = updates.iter().map(|(k, _)| *k).collect();
            ok(json!({ "written": MANIFEST, "keys": keys }))
        }
        Err(e) => err("write_failed", format!("manifest write failed: {e}")),
    }
}

/// A value rendered as a YAML scalar, quoted and escaped when a bare word
/// would not survive being read back.
///
/// The escaping is the point. The previous version wrapped the value in quotes
/// without touching its contents, so a summary containing a quote — `他说"好"`
/// — was written as `summary: "他说"好""`, which is not YAML at all: the next
/// read of the manifest fails, and the tool that produced it reported success.
fn yaml_scalar(value: &str) -> String {
    let bare_is_safe = !value.is_empty()
        && value.trim() == value
        && !value.contains(['"', '\'', '#', ':', '\n', '\r', '\t', '\\'])
        // A leading indicator changes what YAML thinks the value *is*.
        && !value.starts_with([
            '&', '*', '!', '|', '>', '%', '@', '`', '-', '?', '{', '[', ',',
        ]);
    if bare_is_safe {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The ` # …` a line ends with, whitespace included, or `""`.
///
/// The rewrite replaces the whole line, and the manifest template ships its
/// documentation *on* those lines — `visibility: private  # private | org —
/// 默认仅团队可见`. Setting a value used to delete the sentence explaining what
/// the value may be, in a file whose whole point is that a human edits it in
/// Obsidian.
///
/// A `#` inside the old value is not a comment, so quotes are tracked rather
/// than searched past.
fn trailing_comment(value_part: &str) -> String {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    // Where the run of whitespace before the current character started, so the
    // gap separating the comment comes back with it.
    let mut gap_start = 0usize;
    let mut prev_was_space = true;
    for (at, c) in value_part.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' if in_double => escaped = true,
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            // YAML wants whitespace before an inline comment; `a#b` is a value.
            '#' if !in_single && !in_double && prev_was_space => {
                return value_part[gap_start..].to_string();
            }
            _ => {}
        }
        if !c.is_whitespace() {
            gap_start = at + c.len_utf8();
        }
        prev_was_space = c.is_whitespace();
    }
    String::new()
}

/// Minimal line-based YAML scalar rewriter. Handles scalar values only —
/// `version: 1`, `visibility: private`. List/map blocks pass through
/// unchanged; users edit those by hand in Obsidian anyway.
///
/// `None` when the key is not in the file. That distinction is the caller's
/// whole basis for not reporting a write it never made: this used to return the
/// input unchanged, and `manifest_set` wrote it back and answered `ok`.
fn replace_lenient_yaml_scalar(raw: &str, key: &str, value: &str) -> Option<String> {
    let mut next = Vec::with_capacity(raw.lines().count());
    let mut found = false;
    for line in raw.lines() {
        if let Some((k, rest)) = line.split_once(':') {
            if !found && k.trim() == key && !line.trim_start().starts_with('#') {
                let indent = &line[..line.len() - line.trim_start().len()];
                next.push(format!(
                    "{indent}{key}: {}{}",
                    yaml_scalar(value),
                    trailing_comment(rest)
                ));
                found = true;
                continue;
            }
        }
        next.push(line.to_string());
    }
    found.then(|| next.join("\n") + if raw.ends_with('\n') { "\n" } else { "" })
}

// --- health (freshness / coverage) -----------------------------------------

/// Stale pages listed by name; the counts always cover all of them.
const MAX_STALE_LISTED: usize = 50;

/// `health` for the desktop, which lists the stale pages above the vault tree.
pub(crate) fn vault_health(team_id: &str) -> String {
    health(&vault_root(team_id))
}

fn health(root: &Path) -> String {
    if !root.is_dir() {
        return ok(json!({ "vaultExists": false }));
    }
    let mut files = Vec::new();
    collect_md_files(root, root, &mut files);
    let today = today_iso();
    let mut stale_runbook = 0usize;
    let mut stale_updated = 0usize;
    let mut total = 0usize;
    let mut stale: Vec<(i64, Value)> = Vec::new();
    for (rel, abs) in &files {
        total += 1;
        let Ok(raw) = std::fs::read_to_string(abs) else {
            continue;
        };
        let raw = source_ref::without_bom(&raw);
        let (kind, _owner, verified, updated) = parse_frontmatter(raw);
        // Asked once. `FRESH_KINDS.contains(&kind)` and `kind == "runbook"`
        // were two spellings of the same question, three lines apart, free to
        // drift into disagreeing.
        let is_runbook = kind == "runbook";
        let window = if is_runbook {
            STALE_DAYS_RUNBOOK
        } else {
            STALE_DAYS_UPDATED
        };
        let date = if is_runbook {
            verified.as_deref().or(updated.as_deref())
        } else {
            updated.as_deref()
        };
        if let Some(d) = date {
            if let Some(days) = days_between(d, &today).filter(|n| *n > window) {
                let path = rel.to_string_lossy().replace('\\', "/");
                let title = source_ref::page_title(raw);
                stale.push((
                    days,
                    json!({
                        "title": if title.is_empty() { path.clone() } else { title },
                        "path": path,
                        "date": d,
                        "days": days,
                    }),
                ));
                if is_runbook {
                    stale_runbook += 1;
                } else {
                    stale_updated += 1;
                }
            }
        }
    }
    // Longest unattended first.
    stale.sort_by_key(|(days, _)| std::cmp::Reverse(*days));
    let stale_pages: Vec<Value> = stale
        .into_iter()
        .take(MAX_STALE_LISTED)
        .map(|(_, page)| page)
        .collect();
    // Measured against the Wiki, not a directory layout: no team is expected
    // to have any particular hand-written folder.
    let wiki_pages_dir = Path::new(WIKI_DIR).join("pages");
    let wiki_pages = files
        .iter()
        .filter(|(rel, _)| rel.starts_with(&wiki_pages_dir))
        .count();
    let coverage = json!({
        "hasWiki": root.join(WIKI_DIR).join("index.md").is_file(),
        "wikiPages": wiki_pages,
        "hasSchema": root.join("_schema.md").is_file(),
        "hasManifest": root.join(MANIFEST).exists(),
    });
    ok(json!({
        "vaultExists": true,
        "totalPages": total,
        "staleRunbooks": stale_runbook,
        "staleUpdatedPages": stale_updated,
        "stalePages": stale_pages,
        "coverage": coverage,
        "staleWindowDays": {
            "runbook": STALE_DAYS_RUNBOOK,
            "updated": STALE_DAYS_UPDATED,
        },
    }))
}

/// Pull (type, owner, last-verified, updated) out of a YAML frontmatter
/// block. Absence of a block is fine — all four come back None.
fn parse_frontmatter(raw: &str) -> (String, Option<String>, Option<String>, Option<String>) {
    let mut kind = String::new();
    let mut owner = None;
    let mut verified = None;
    let mut updated = None;
    let mut reviewed = None;
    let mut lines = raw.lines();
    if lines.next().map(|l| l.trim()) != Some("---") {
        // runbook detection falls back to path-free inference in health();
        // kind stays empty here.
        let first = raw.lines().next().unwrap_or("");
        if first.starts_with("#") {
            return ("page".to_string(), None, None, None);
        }
        return (kind, owner, verified, updated);
    }
    for line in lines {
        let line = line.trim();
        if line == "---" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let k = k.trim();
            let v = v.trim().trim_matches(['"', '\'']);
            match k {
                "type" => kind = v.to_string(),
                "owner" => owner = Some(v.to_string()),
                "last-verified" => verified = Some(v.to_string()),
                "updated" => updated = Some(v.to_string()),
                "reviewed" => reviewed = Some(v.to_string()),
                _ => {}
            }
        }
    }
    // A page published from the inbox carries `reviewed` and no `updated`.
    (kind, owner, verified, updated.or(reviewed))
}

fn days_between(from: &str, to: &str) -> Option<i64> {
    let from_days = iso_to_days(from)?;
    let to_days = iso_to_days(to)?;
    Some(to_days - from_days)
}

fn iso_to_days(s: &str) -> Option<i64> {
    let mut it = s.split('-');
    let y: i64 = it.next()?.parse().ok()?;
    let m: i64 = it.next()?.parse().ok()?;
    // Obsidian writes `2026-09-01T10:30:00` for a date with a time.
    let day: String = it
        .next()?
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    let d: i64 = day.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Howard Hinnant's days-from-civil, inverse of today_iso.
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = (y_adj - era * 400) as u64;
    let (m_adj, d_adj) = if m > 2 { (m - 3, d) } else { (m + 9, d) };
    let doy = (153 * (m_adj as u64) + 2) / 5 + (d_adj as u64) - 1;
    let doc = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146097 + doc as i64 - 719468)
}

fn collect_md_files(root: &Path, dir: &Path, out: &mut Vec<(PathBuf, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || name == "attachments" {
            continue;
        }
        if path.is_dir() {
            collect_md_files(root, &path, out);
        } else if name.ends_with(".md") {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push((rel.to_path_buf(), path.clone()));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_in_vault_rejects_traversal() {
        let root = Path::new("/vault");
        assert!(resolve_in_vault(root, "../escape.md").is_err());
        assert!(resolve_in_vault(root, "/abs/path.md").is_err());
        assert!(resolve_in_vault(root, "a/../../b.md").is_err());
        assert!(resolve_in_vault(root, "  ").is_err());
        let ok = resolve_in_vault(root, "30-decisions/0001-x.md").unwrap();
        assert_eq!(ok, root.join("30-decisions/0001-x.md"));
    }

    #[test]
    fn manifest_scalar_rewrite_preserves_lists() {
        let raw = "version: 1\nvisibility: private\ncollections:\n  - name: x\n";
        let next = replace_lenient_yaml_scalar(raw, "visibility", "org").unwrap();
        assert!(next.contains("visibility: org"));
        assert!(next.contains("collections:"));
        assert!(next.contains("  - name: x"));
        // A key the file does not have is reported, not silently skipped.
        assert!(replace_lenient_yaml_scalar(raw, "summary", "x").is_none());
    }

    /// The manifest has to be readable again afterwards. A value carrying a
    /// quote used to be wrapped in quotes without escaping, producing
    /// `summary: "他说"好""` — which no YAML reader accepts.
    #[test]
    fn a_value_with_quotes_still_round_trips() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(
            root.join(MANIFEST),
            "version: 1\nsummary: \"\"\nvisibility: private\n",
        )
        .unwrap();

        let hostile = "他说\"好\" — a: b #tag \\ end";
        let reply = manifest_set(root, &json!({ "summary": hostile }));
        assert!(reply.contains("\"ok\":true"), "{reply}");

        let raw = std::fs::read_to_string(root.join(MANIFEST)).unwrap();
        let line = raw
            .lines()
            .find(|l| l.starts_with("summary:"))
            .expect("summary line");
        assert_eq!(
            read_double_quoted(line.trim_start_matches("summary:").trim()).as_deref(),
            Some(hostile),
            "value must survive intact; line was {line}"
        );
        // The neighbours are untouched.
        assert!(raw.contains("visibility: private"), "{raw}");
        assert!(raw.contains("version: 1"), "{raw}");
    }

    /// Decode one YAML double-quoted scalar, refusing anything that does not
    /// terminate cleanly.
    ///
    /// No YAML crate is in this tree, and adding one to assert a single line
    /// would be a strange trade. This reads exactly the shape [`yaml_scalar`]
    /// writes, which is what needs proving: the old output for a value holding
    /// a quote — `summary: "他说"好""` — closes after 他说 and leaves `好""`
    /// dangling, so this returns `None` for it.
    fn read_double_quoted(text: &str) -> Option<String> {
        let mut chars = text.chars();
        if chars.next()? != '"' {
            return None;
        }
        let mut out = String::new();
        loop {
            match chars.next()? {
                '"' => break,
                '\\' => out.push(match chars.next()? {
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    other => other,
                }),
                c => out.push(c),
            }
        }
        // Nothing but a comment may follow the closing quote.
        let rest = chars.as_str().trim();
        (rest.is_empty() || rest.starts_with('#')).then_some(out)
    }

    #[test]
    fn the_test_reader_rejects_the_old_unescaped_output() {
        // Guards the guard: if this ever accepts the broken shape, the test
        // above stops proving anything.
        assert_eq!(read_double_quoted(r#""plain""#).as_deref(), Some("plain"));
        assert!(read_double_quoted(r#""他说"好""#).is_none());
        assert_eq!(
            read_double_quoted(&yaml_scalar("他说\"好\"")).as_deref(),
            Some("他说\"好\"")
        );
    }

    /// Every requested key must exist, and a miss must leave the file alone —
    /// a half-applied manifest is worse than a refused one.
    #[test]
    fn setting_a_key_the_manifest_lacks_writes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let before = "version: 1\nvisibility: private\n";
        std::fs::write(root.join(MANIFEST), before).unwrap();

        let reply = manifest_set(root, &json!({ "summary": "新的一句话" }));
        assert!(reply.contains("unknown_key"), "{reply}");
        assert_eq!(
            std::fs::read_to_string(root.join(MANIFEST)).unwrap(),
            before
        );

        // And a batch where only one key is missing changes nothing either.
        let reply = manifest_set(
            root,
            &json!({ "visibility": "org", "confirm": true, "title": "t" }),
        );
        assert!(reply.contains("unknown_key"), "{reply}");
        assert_eq!(
            std::fs::read_to_string(root.join(MANIFEST)).unwrap(),
            before
        );
    }

    #[test]
    fn manifest_set_requires_confirm_for_visibility() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join(MANIFEST), "version: 1\nvisibility: private\n").unwrap();
        let bad = manifest_set(root, &json!({ "visibility": "org" }));
        assert!(bad.contains("confirm_required"));
        let good = manifest_set(root, &json!({ "visibility": "org", "confirm": true }));
        assert!(good.contains("\"ok\":true"));
        let raw = std::fs::read_to_string(root.join(MANIFEST)).unwrap();
        assert!(raw.contains("visibility: org"));
    }

    #[test]
    fn frontmatter_parses_runbook_dates() {
        let raw = "---\ntype: runbook\nowner: 老周\nlast-verified: 2026-06-01\n---\n\n# x\n";
        let (kind, owner, verified, _updated) = parse_frontmatter(raw);
        assert_eq!(kind, "runbook");
        assert_eq!(owner.as_deref(), Some("老周"));
        assert_eq!(verified.as_deref(), Some("2026-06-01"));
    }

    #[test]
    fn days_between_handles_quotes_and_order() {
        let raw = "---\ntype: runbook\nlast-verified: \"2026-06-01\"\n---\n";
        let (_, _, verified, _) = parse_frontmatter(raw);
        let today = "2026-09-04";
        let n = days_between(verified.as_deref().unwrap(), today).unwrap();
        assert!(n > 90);
    }

    #[test]
    fn slugify_keeps_cjk_and_separates_on_space() {
        // The four titles from the review, and what each used to produce.
        assert_eq!(slugify("Push 文案公式"), "push-文案公式"); // was "push"
        assert_eq!(slugify("双11备战复盘"), "双11备战复盘"); // was "11"
        assert_eq!(slugify("对账口径"), "对账口径"); // was "note"
        assert_eq!(slugify("Push outage runbook"), "push-outage-runbook"); // was one word

        // Separator runs collapse, edges are trimmed, and a title with nothing
        // to keep still yields a usable name.
        assert_eq!(slugify("  a --- b  "), "a-b");
        assert_eq!(slugify("!!!"), "note");
        assert_eq!(slugify(""), "note");
        assert!(slugify(&"字".repeat(80)).chars().count() <= 48);
        assert!(!slugify("abc ---").ends_with('-'));
    }

    /// Two Chinese titles on the same day used to slug identically, and the
    /// second salvage was refused — losing a conclusion that existed nowhere
    /// else. Distinct titles must now get distinct files either way.
    #[test]
    fn salvage_suffixes_instead_of_losing_the_note() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let salvage = |title: &str, content: &str| {
            let reply = knowledge_salvage(
                root,
                &json!({ "title": title, "content": content }),
                &ForbiddenPaths::default(),
            );
            let v: Value = serde_json::from_str(&reply).unwrap();
            assert_eq!(v["ok"], true, "{v}");
            v["result"]["path"].as_str().unwrap().to_string()
        };

        let first = salvage("对账口径", "一");
        let second = salvage("对账口径", "二");
        assert_ne!(first, second);
        assert!(second.ends_with("-2.md"), "unexpected second path {second}");

        // Both notes are on disk, with their own content.
        assert!(std::fs::read_to_string(root.join(&first))
            .unwrap()
            .contains('一'));
        assert!(std::fs::read_to_string(root.join(&second))
            .unwrap()
            .contains('二'));

        // A different Chinese title is a different file, not another suffix.
        let other = salvage("渠道状态", "三");
        assert!(other.contains("渠道状态"), "unexpected path {other}");
    }

    #[test]
    fn salvage_names_slug_and_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let payload = json!({
            "title": "Push 文案公式",
            "content": "标题 + 利益点 + 行动指令",
            "source": "chat",
        });
        let reply = knowledge_salvage(root, &payload, &ForbiddenPaths::default());
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["ok"], true);
        let path = v["result"]["path"].as_str().unwrap();
        assert!(path.starts_with("00-salvage/"));
        assert!(path.ends_with(".md"));
        let raw = std::fs::read_to_string(root.join(path)).unwrap();
        assert!(raw.contains("type: salvage"));
        assert!(raw.contains("source: chat"));
    }

    /// The refusals the sync engine would have on record, as of now.
    fn refused(paths: &[&str]) -> ForbiddenPaths {
        ForbiddenPaths::from_entries(paths.iter().map(|p| {
            (
                (*p).to_string(),
                crate::sync::oss::state::ForbiddenPath {
                    last_tried_at: now_secs(),
                    reason: "not accessible".into(),
                },
            )
        }))
    }

    /// A page written into a directory the server refuses must not come back
    /// as a bare `ok` — that is what an agent turns into "saved for the team".
    #[test]
    fn a_write_into_a_refused_directory_says_so() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();

        // The refusal the engine recorded for a sibling. A page written into
        // the same directory for the first time has no entry of its own, which
        // is exactly the case this has to catch.
        let blocked = refused(&["knowledge/hr/salary.md"]);

        let reply = create_or_write(
            root,
            &json!({ "path": "hr/onboarding.md", "title": "Onboarding", "content": "x" }),
            false,
            &blocked,
        );
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["ok"], true, "the page still gets written: {v}");
        assert_eq!(v["result"]["teamSync"], "not-syncing", "{v}");
        assert!(
            root.join("hr/onboarding.md").exists(),
            "page must exist locally"
        );

        // A page somewhere else in the vault is untouched by that refusal.
        let elsewhere = create_or_write(
            root,
            &json!({ "path": "20-domains/pricing.md", "title": "Pricing", "content": "x" }),
            false,
            &blocked,
        );
        let v2: Value = serde_json::from_str(&elsewhere).unwrap();
        assert!(v2["result"].get("teamSync").is_none(), "{v2}");
    }

    #[test]
    fn writes_into_the_wiki_subtree_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let blocked = refused(&[]);
        for path in [
            "wiki/pages/leave.md",
            "wiki/index.md",
            "./wiki/x.md",
            "WIKI/pages/x.md",
        ] {
            for overwrite in [false, true] {
                let reply = create_or_write(
                    root,
                    &json!({ "path": path, "title": "X", "content": "x" }),
                    overwrite,
                    &blocked,
                );
                let v: Value = serde_json::from_str(&reply).unwrap();
                assert_eq!(v["errorCode"], "wiki_read_only", "{path}: {v}");
            }
        }
        assert!(
            !root.join("wiki").exists(),
            "nothing may be created under wiki/"
        );

        let reply = create_or_write(
            root,
            &json!({ "path": "notes/wiki-howto.md", "title": "X", "content": "x" }),
            false,
            &blocked,
        );
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["ok"], true, "only the top-level wiki/ is reserved: {v}");
    }

    #[test]
    fn salvage_reports_a_refused_path_too() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let blocked = refused(&[&sync_path("00-salvage/2026-01-01-old.md")]);
        let reply = knowledge_salvage(
            root,
            &json!({ "title": "对账口径", "content": "一" }),
            &blocked,
        );
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["result"]["teamSync"], "not-syncing", "{v}");
    }

    /// A ceiling is a property of the team, not of one path. The write still
    /// lands. The reply has to say the team does not have the file.
    #[test]
    fn a_write_while_storage_is_full_says_it_stayed_local() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let reply = knowledge_write(
            root,
            &json!({ "path": "20-domains/daily.md", "title": "Daily", "content": "x" }),
            &ForbiddenPaths::default(),
        );
        let quota = crate::sync::oss::state::QuotaBlock {
            kind: crate::sync::oss::error::QuotaKind::Bytes,
            used: Some(2_147_485_553),
            limit: Some(2_147_483_648),
            observed_at: 1,
            retry_at: 2,
        };
        let annotated = annotate_quota(reply, Some(&quota));
        let v: Value = serde_json::from_str(&annotated).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["teamSync"], "quota-exceeded", "{v}");
        let note = v["result"]["teamSyncNote"].as_str().unwrap();
        assert!(
            note.contains("saved on this device, but not synced to the team"),
            "{note}"
        );
        assert!(note.contains("team storage is full"), "{note}");
        assert!(
            root.join("20-domains/daily.md").exists(),
            "the page is on disk"
        );

        // A failed write saved nothing, so it must not grow a quota note.
        let failed = annotate_quota(err("write_failed", "disk full"), Some(&quota));
        let bad: Value = serde_json::from_str(&failed).unwrap();
        assert!(bad.get("result").is_none(), "{bad}");
    }

    /// `overwritten` used to be computed after the write, when the file exists
    /// by definition — so `write` reported it for pages it had just created.
    #[test]
    fn overwritten_distinguishes_a_create_from_a_replace() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let page = json!({ "path": "20-domains/pricing.md", "title": "Pricing", "content": "x" });

        let first: Value =
            serde_json::from_str(&knowledge_write(root, &page, &ForbiddenPaths::default()))
                .unwrap();
        assert_eq!(first["result"]["overwritten"], false, "{first}");

        let second: Value =
            serde_json::from_str(&knowledge_write(root, &page, &ForbiddenPaths::default()))
                .unwrap();
        assert_eq!(second["result"]["overwritten"], true, "{second}");
    }

    /// Pages written through these tools carried no frontmatter, so `health()`
    /// found no date on them and they never counted toward freshness.
    #[test]
    fn a_written_page_is_visible_to_health() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        knowledge_write(
            root,
            &json!({ "path": "20-domains/x.md", "title": "X", "content": "body" }),
            &ForbiddenPaths::default(),
        );
        let raw = std::fs::read_to_string(root.join("20-domains/x.md")).unwrap();
        let (kind, _owner, _verified, updated) = parse_frontmatter(&raw);
        assert_eq!(kind, "page", "{raw}");
        assert_eq!(updated.as_deref(), Some(today_iso().as_str()), "{raw}");

        // A caller who brought their own frontmatter keeps it, and it stays at
        // the top of the file where frontmatter is frontmatter.
        knowledge_write(
            root,
            &json!({
                "path": "20-domains/y.md",
                "title": "Y",
                "content": "---\ntype: runbook\nlast-verified: 2026-01-01\n---\n\nbody",
            }),
            &ForbiddenPaths::default(),
        );
        let raw = std::fs::read_to_string(root.join("20-domains/y.md")).unwrap();
        assert!(
            raw.starts_with("---"),
            "frontmatter must lead the file: {raw}"
        );
        assert_eq!(
            raw.matches("---").count(),
            2,
            "no second frontmatter: {raw}"
        );
        let (kind, _, verified, _) = parse_frontmatter(&raw);
        assert_eq!(kind, "runbook");
        assert_eq!(verified.as_deref(), Some("2026-01-01"));
    }

    /// The manifest template documents each value in a comment on its own line.
    /// Rewriting the line used to take the sentence with it.
    #[test]
    fn setting_a_value_keeps_the_line_that_explains_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(
            root.join(MANIFEST),
            "version: 1\nvisibility: private  # private | org — 默认仅团队可见\n",
        )
        .unwrap();

        let reply = manifest_set(root, &json!({ "visibility": "org", "confirm": true }));
        assert!(reply.contains("\"ok\":true"), "{reply}");
        let raw = std::fs::read_to_string(root.join(MANIFEST)).unwrap();
        assert!(raw.contains("visibility: org"), "{raw}");
        assert!(
            raw.contains("# private | org — 默认仅团队可见"),
            "the explanation must survive: {raw}"
        );
    }

    #[test]
    fn a_hash_inside_a_value_is_not_a_comment() {
        // ` #` starts a comment; `a#b` does not, and neither does one in quotes.
        assert_eq!(trailing_comment(" private  # why"), "  # why");
        assert_eq!(trailing_comment(" tag#1"), "");
        assert_eq!(trailing_comment(" \"a # b\""), "");
        assert_eq!(trailing_comment(" \"a # b\"  # real"), "  # real");
        assert_eq!(trailing_comment(" plain"), "");
    }

    #[test]
    fn health_counts_stale_runbooks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("40-runbooks")).unwrap();
        std::fs::write(
            root.join("40-runbooks/old.md"),
            "---\ntype: runbook\nlast-verified: 2026-01-01\n---\n# x\n",
        )
        .unwrap();
        std::fs::write(root.join("00-home.md"), "# Home\n").unwrap();
        let reply = health(root);
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["ok"], true);
        assert!(v["result"]["staleRunbooks"].as_u64().unwrap() >= 1);
        let listed = v["result"]["stalePages"].as_array().unwrap();
        assert_eq!(listed.len(), 1, "{v}");
        assert_eq!(listed[0]["path"], "40-runbooks/old.md");
        assert_eq!(listed[0]["date"], "2026-01-01");
        assert_eq!(v["result"]["coverage"]["hasWiki"], false);
    }

    #[test]
    fn health_coverage_reads_the_wiki_not_a_folder_layout() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("wiki/pages")).unwrap();
        std::fs::write(root.join("wiki/index.md"), "# LLM Wiki\n").unwrap();
        std::fs::write(root.join("wiki/pages/leave.md"), "# 请假\n").unwrap();
        std::fs::write(root.join("wiki/pages/hours.md"), "# 工时\n").unwrap();
        std::fs::write(root.join("_schema.md"), "# rules\n").unwrap();
        let v: Value = serde_json::from_str(&health(root)).unwrap();
        let coverage = &v["result"]["coverage"];
        assert_eq!(coverage["hasWiki"], true, "{v}");
        assert_eq!(coverage["wikiPages"], 2, "{v}");
        assert_eq!(coverage["hasSchema"], true, "{v}");
        assert!(coverage.get("hasHome").is_none(), "{v}");
        assert!(coverage.get("domainsDir").is_none(), "{v}");
    }

    #[test]
    fn partner_read_only_mount_is_searchable_and_readable_but_refuses_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mount_dir = root.join("_partner/betly/guide");
        std::fs::create_dir_all(&mount_dir).unwrap();
        std::fs::write(
            mount_dir.join("metrics.md"),
            "# Betly 客流口径\n\n同城瞬移按闸机刷卡时间窗口统计。\n",
        )
        .unwrap();

        // Search finds pages inside _partner/betly/guide
        let search_reply = search::search(
            root,
            &root.join(".no-stale"),
            &json!({ "query": "同城瞬移" }),
        );
        let sv: Value = serde_json::from_str(&search_reply).unwrap();
        assert_eq!(sv["ok"], true, "{sv}");
        let hits = sv["result"]["results"].as_array().unwrap();
        assert_eq!(hits.len(), 1, "{sv}");
        assert_eq!(hits[0]["path"], "_partner/betly/guide/metrics.md");
        let source_ref = hits[0]["sourceRef"].as_str().unwrap().to_string();

        // Read returns content from _partner/betly/guide
        let read_reply = read::read(root, &json!({ "sourceRefs": [source_ref] }));
        let rv: Value = serde_json::from_str(&read_reply).unwrap();
        assert_eq!(rv["ok"], true, "{rv}");
        let chunks = rv["result"]["chunks"].as_array().unwrap();
        assert_eq!(chunks.len(), 1, "{rv}");
        assert!(chunks[0]["content"].as_str().unwrap().contains("同城瞬移"));

        // Write and create inside _partner/ are rejected with read_only_mount
        let blocked = ForbiddenPaths::default();
        let write_reply = knowledge_write(
            root,
            &json!({
                "path": "_partner/betly/guide/metrics.md",
                "content": "tampered"
            }),
            &blocked,
        );
        let wv: Value = serde_json::from_str(&write_reply).unwrap();
        assert_eq!(wv["ok"], false);
        assert_eq!(wv["errorCode"], "read_only_mount");

        let create_reply = knowledge_create(
            root,
            &json!({
                "path": "_partner/betly/guide/new.md",
                "title": "New"
            }),
            &blocked,
        );
        let cv: Value = serde_json::from_str(&create_reply).unwrap();
        assert_eq!(cv["ok"], false);
        assert_eq!(cv["errorCode"], "read_only_mount");
    }
}
