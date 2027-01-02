//! Reconciles partner-managed `org_required` capability packs inside `amuxd`.
//!
//! Design: `docs/specs/2027-01-01-partner-capability-packs-design.md` (§4.4, §4.7, §7.1).
//!
//! Running this reconciler inside `amuxd` (sibling to `TeamSkillReconciler`)
//! guarantees that BOTH personal desktop `amuxd` and headless shared `amuxd`
//! automatically:
//!   1. Install, upgrade, and roll back locked partner CLI connectors.
//!   2. Materialize, atomically update, roll back, and prune read-only partner
//!      knowledge mounts under `<team>/shared/team-sync/knowledge/_partner/<provider>/<mountKey>/`.
//!   3. Unpack one-time `knowledgeSeeds` into editable `knowledge/<targetPrefix>/`
//!      with strict `create_new` (never overwrite existing team files) + idempotent ack.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use teamclu_skillpack::{sanitize_zip_path, sha256_hex};
use tokio::sync::Mutex as AsyncMutex;

use crate::backend::{
    Backend, TeamCapabilityPackKnowledgeMountRow, TeamCapabilityPackKnowledgeSeedRow,
    TeamCapabilityPackRow,
};
use crate::config::global_team_store::{global_team_cloud_dir, sync_content_root};
use crate::tools_install;

/// How often partner capability packs are re-checked on the background timer.
pub const TEAM_CAPABILITY_PACKS_TTL: Duration = Duration::from_secs(600);

const CONNECTOR_ENV_FILE: &str = "connector-runtime-env.json";
const KNOWLEDGE_STATE_FILE: &str = "partner-knowledge-mounts.json";
const MAX_KNOWLEDGE_ZIP_BYTES: usize = 20 * 1024 * 1024;
const MAX_KNOWLEDGE_FILES: usize = 500;

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamCapabilityPackReconcileOutcome {
    pub reconciled_connectors: usize,
    pub upgraded_connectors: usize,
    pub failed_connectors: usize,
    pub reconciled_knowledge_mounts: usize,
    pub updated_knowledge_mounts: usize,
    pub removed_knowledge_mounts: usize,
    pub applied_knowledge_seeds: usize,
    pub failed_knowledge: usize,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedConnectorRuntimeEnv {
    #[serde(default)]
    runtime_env: HashMap<String, String>,
    #[serde(default)]
    connector_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedKnowledgeMount {
    pub provider: String,
    pub pack_slug: String,
    pub mount_key: String,
    pub title: String,
    pub content_hash: String,
    pub mount_path: String,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedKnowledgeState {
    #[serde(default)]
    mounts: HashMap<String, PersistedKnowledgeMount>,
    #[serde(default)]
    applied_seeds: HashSet<String>,
}

/// `~/.amuxd/teams/<team_id>/cloud/connector-runtime-env.json`.
pub fn team_connector_env_path(team_id: &str) -> PathBuf {
    global_team_cloud_dir(team_id).join(CONNECTOR_ENV_FILE)
}

/// `~/.amuxd/teams/<team_id>/cloud/partner-knowledge-mounts.json`.
pub fn team_knowledge_state_path(team_id: &str) -> PathBuf {
    global_team_cloud_dir(team_id).join(KNOWLEDGE_STATE_FILE)
}

/// `~/.amuxd/teams/<team_id>/connector-home/<connector_key>` — per-team
/// isolated home directory used on multi-team shared hosts so one team's
/// local CLI credentials can never leak into another team.
pub fn team_connector_home_dir(team_id: &str, connector_key: &str) -> PathBuf {
    crate::config::layout::team_dir(team_id)
        .join("connector-home")
        .join(connector_key)
}

/// True when this `amuxd` hosts more than one team (shared multi-team host) or
/// when `AMUXD_ISOLATE_CONNECTOR_HOME=1` is explicitly set.
pub fn should_isolate_connector_home() -> bool {
    if std::env::var("AMUXD_ISOLATE_CONNECTOR_HOME")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    {
        return true;
    }
    let teams_dir = crate::config::layout::teams_dir();
    let Ok(entries) = fs::read_dir(teams_dir) else {
        return false;
    };
    let count = entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .take(2)
        .count();
    count > 1
}

/// Additional isolation environment variables for one connector on a given team
/// (currently `BETLY_HOME` for `betly-cli` on multi-team shared hosts).
pub fn connector_isolation_env(
    team_id: &str,
    connector_key: &str,
    isolate: bool,
) -> HashMap<String, String> {
    let mut env = HashMap::new();
    if !isolate {
        return env;
    }
    if connector_key == "betly-cli" {
        let dir = team_connector_home_dir(team_id, connector_key);
        let _ = fs::create_dir_all(&dir);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        env.insert("BETLY_HOME".to_string(), dir.display().to_string());
    }
    env
}

/// Read the validated static `runtime_env` + multi-team connector home
/// overrides persisted for `team_id`. Safe to call on every agent spawn.
pub fn load_team_connector_runtime_env(team_id: &str) -> HashMap<String, String> {
    let path = team_connector_env_path(team_id);
    let Ok(bytes) = fs::read(&path) else {
        return HashMap::new();
    };
    let Ok(parsed) = serde_json::from_slice::<PersistedConnectorRuntimeEnv>(&bytes) else {
        return HashMap::new();
    };
    let mut env = HashMap::new();
    if tools_install::validate_runtime_env(&parsed.runtime_env).is_ok() {
        env.extend(parsed.runtime_env);
    }
    let isolate = should_isolate_connector_home();
    for key in &parsed.connector_keys {
        for (k, v) in connector_isolation_env(team_id, key, isolate) {
            env.entry(k).or_insert(v);
        }
    }
    env
}

fn persist_team_connector_runtime_env(
    team_id: &str,
    runtime_env: &HashMap<String, String>,
    connector_keys: &[String],
) {
    let path = team_connector_env_path(team_id);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = PersistedConnectorRuntimeEnv {
        runtime_env: runtime_env.clone(),
        connector_keys: connector_keys.to_vec(),
    };
    if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
        let _ = fs::write(&path, bytes);
    }
}

fn load_knowledge_state(path: &Path) -> PersistedKnowledgeState {
    let Ok(bytes) = fs::read(path) else {
        return PersistedKnowledgeState::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_knowledge_state(path: &Path, state: &PersistedKnowledgeState) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(state) {
        let _ = fs::write(path, bytes);
    }
}

fn is_safe_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_lowercase() || b.is_ascii_digit() || (i > 0 && b == b'-'))
}

fn is_safe_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_seed_target_prefix(prefix: &str) -> Result<PathBuf, String> {
    let trimmed = prefix.trim().trim_end_matches('/');
    let Some(rest) = trimmed.strip_prefix("knowledge/") else {
        return Err(format!(
            "seed targetPrefix must start with knowledge/: {trimmed}"
        ));
    };
    if rest.is_empty() || trimmed.contains('\\') || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(format!("invalid seed targetPrefix: {trimmed}"));
    }
    let mut rel = PathBuf::from("knowledge");
    for (idx, seg) in rest.split('/').enumerate() {
        if seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.') {
            return Err(format!("invalid segment in seed targetPrefix: {seg}"));
        }
        if idx == 0 && seg.eq_ignore_ascii_case("_partner") {
            return Err(
                "seed targetPrefix may not target reserved knowledge/_partner/".to_string(),
            );
        }
        rel.push(seg);
    }
    Ok(rel)
}

/// Extract a verified partner knowledge ZIP into `dest`.
///
/// - When `create_new_only == false` (`knowledgeMounts`): writes into a clean
///   staging dir, overwriting nothing external.
/// - When `create_new_only == true` (`knowledgeSeeds`): skips any file that
///   already exists on disk so customer-authored files are NEVER overwritten.
fn extract_knowledge_zip(
    zip_bytes: &[u8],
    dest: &Path,
    create_new_only: bool,
) -> Result<usize, String> {
    if zip_bytes.len() > MAX_KNOWLEDGE_ZIP_BYTES {
        return Err(format!(
            "knowledge zip exceeds max size ({MAX_KNOWLEDGE_ZIP_BYTES} bytes)"
        ));
    }
    let mut archive =
        zip::ZipArchive::new(Cursor::new(zip_bytes)).map_err(|e| format!("open zip: {e}"))?;
    let mut extracted = 0usize;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("read zip entry {i}: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry
            .name()
            .map_err(|e| format!("invalid zip entry name: {e}"))?
            .into_owned();
        // Reject symlinks encoded via POSIX file mode bits.
        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err(format!(
                    "knowledge zip contains disallowed symlink: {raw_name}"
                ));
            }
        }
        let Some(rel) = sanitize_zip_path(&raw_name) else {
            return Err(format!("knowledge zip contains unsafe path: {raw_name}"));
        };
        // Skip any hidden dot-prefixed file or folder inside the archive.
        if Path::new(&rel).components().any(|c| {
            c.as_os_str()
                .to_str()
                .is_some_and(|part| part.starts_with('.'))
        }) {
            continue;
        }
        extracted += 1;
        if extracted > MAX_KNOWLEDGE_FILES {
            return Err(format!(
                "knowledge zip exceeds max file count ({MAX_KNOWLEDGE_FILES})"
            ));
        }

        let out_path = dest.join(&rel);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create dir: {e}"))?;
        }

        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("read entry {raw_name}: {e}"))?;

        if create_new_only {
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&out_path)
            {
                Ok(mut f) => {
                    f.write_all(&buf)
                        .map_err(|e| format!("write {}: {e}", out_path.display()))?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Never overwrite an existing customer file.
                    continue;
                }
                Err(e) => return Err(format!("create {}: {e}", out_path.display())),
            }
        } else {
            fs::write(&out_path, &buf).map_err(|e| format!("write {}: {e}", out_path.display()))?;
        }
    }

    Ok(extracted)
}

/// Verify `zip_bytes` against `expected_hash` and atomically swap it into
/// `<content_root>/knowledge/_partner/<provider>/<mount_key>`.
pub fn apply_knowledge_mount_zip(
    content_root: &Path,
    provider: &str,
    mount_key: &str,
    zip_bytes: &[u8],
    expected_hash: &str,
) -> Result<PathBuf, String> {
    if !is_safe_slug(provider) {
        return Err(format!("invalid partner provider: {provider}"));
    }
    if !is_safe_slug(mount_key) {
        return Err(format!("invalid knowledge mountKey: {mount_key}"));
    }
    if !is_safe_sha256(expected_hash) {
        return Err(format!("invalid knowledge contentHash: {expected_hash}"));
    }
    let actual = sha256_hex(zip_bytes);
    if !actual.eq_ignore_ascii_case(expected_hash) {
        return Err(format!(
            "knowledge mount hash mismatch: expected {expected_hash}, got {actual}"
        ));
    }

    let parent = content_root
        .join("knowledge")
        .join("_partner")
        .join(provider);
    fs::create_dir_all(&parent).map_err(|e| format!("create _partner dir: {e}"))?;

    let staging = tempfile::Builder::new()
        .prefix(&format!(".{mount_key}.staging."))
        .tempdir_in(&parent)
        .map_err(|e| format!("create staging dir: {e}"))?;
    extract_knowledge_zip(zip_bytes, staging.path(), false)?;

    let target = parent.join(mount_key);
    let backup = parent.join(format!(".{mount_key}.prev.{}", std::process::id()));
    if backup.exists() {
        let _ = fs::remove_dir_all(&backup);
    }
    let had_target = target.exists();
    if had_target {
        fs::rename(&target, &backup).map_err(|e| format!("move previous mount: {e}"))?;
    }

    let staged_path = staging.keep();
    if let Err(err) = fs::rename(&staged_path, &target) {
        let _ = fs::remove_dir_all(&staged_path);
        if had_target {
            let _ = fs::rename(&backup, &target);
        }
        return Err(format!("activate knowledge mount: {err}"));
    }
    if had_target {
        let _ = fs::remove_dir_all(&backup);
    }

    Ok(target)
}

/// Verify `zip_bytes` against `expected_hash` and unpack into
/// `<content_root>/<target_prefix>` with `create_new` (never overwriting
/// existing customer files).
pub fn apply_knowledge_seed_zip(
    content_root: &Path,
    target_prefix: &str,
    zip_bytes: &[u8],
    expected_hash: &str,
) -> Result<usize, String> {
    let rel_dest = validate_seed_target_prefix(target_prefix)?;
    if !is_safe_sha256(expected_hash) {
        return Err(format!(
            "invalid knowledge seed contentHash: {expected_hash}"
        ));
    }
    let actual = sha256_hex(zip_bytes);
    if !actual.eq_ignore_ascii_case(expected_hash) {
        return Err(format!(
            "knowledge seed hash mismatch: expected {expected_hash}, got {actual}"
        ));
    }
    let dest = content_root.join(rel_dest);
    fs::create_dir_all(&dest).map_err(|e| format!("create seed dir: {e}"))?;
    extract_knowledge_zip(zip_bytes, &dest, true)
}

async fn download_verified_zip(
    http: &reqwest::Client,
    url: &str,
    expected_hash: &str,
    expected_size: i64,
) -> Result<Vec<u8>, String> {
    let resp = http
        .get(url)
        .send()
        .await
        .map_err(|e| format!("download knowledge zip: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "knowledge download returned HTTP {}",
            resp.status()
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read knowledge zip body: {e}"))?;
    if bytes.len() > MAX_KNOWLEDGE_ZIP_BYTES {
        return Err(format!(
            "knowledge zip exceeds max size ({MAX_KNOWLEDGE_ZIP_BYTES} bytes)"
        ));
    }
    if expected_size > 0 && expected_size as usize != bytes.len() {
        return Err(format!(
            "knowledge zip size mismatch: expected {expected_size}, got {}",
            bytes.len()
        ));
    }
    let actual = sha256_hex(&bytes);
    if !actual.eq_ignore_ascii_case(expected_hash) {
        return Err(format!(
            "knowledge zip hash mismatch: expected {expected_hash}, got {actual}"
        ));
    }
    Ok(bytes.to_vec())
}

pub struct TeamCapabilityPackReconciler {
    backend: Arc<dyn Backend>,
    http: reqwest::Client,
    tools_root: PathBuf,
    last_fetch: AsyncMutex<HashMap<String, Instant>>,
    reconcile_lock: AsyncMutex<()>,
}

impl TeamCapabilityPackReconciler {
    pub fn new(backend: Arc<dyn Backend>) -> Self {
        Self::with_tools_root(backend, tools_install::tools_root())
    }

    pub fn with_tools_root(backend: Arc<dyn Backend>, tools_root: PathBuf) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            backend,
            http,
            tools_root,
            last_fetch: AsyncMutex::new(HashMap::new()),
            reconcile_lock: AsyncMutex::new(()),
        }
    }

    pub async fn reconcile(&self, team_id: &str) -> TeamCapabilityPackReconcileOutcome {
        let due = {
            let guard = self.last_fetch.lock().await;
            guard
                .get(team_id)
                .is_none_or(|t| t.elapsed() >= TEAM_CAPABILITY_PACKS_TTL)
        };
        if !due {
            return TeamCapabilityPackReconcileOutcome::default();
        }
        self.reconcile_now(team_id).await
    }

    pub async fn reconcile_now(&self, team_id: &str) -> TeamCapabilityPackReconcileOutcome {
        let _guard = self.reconcile_lock.lock().await;
        let packs = match self.backend.team_capability_packs(team_id).await {
            Ok(rows) => rows,
            Err(err) => {
                tracing::debug!(
                    team_id = %team_id,
                    error = %err,
                    "team capability packs fetch skipped or failed"
                );
                return TeamCapabilityPackReconcileOutcome::default();
            }
        };

        let mut outcome = reconcile_packs_in(&self.tools_root, team_id, &packs).await;
        let content_root = sync_content_root(team_id);
        let state_path = team_knowledge_state_path(team_id);
        reconcile_knowledge_in(
            self.backend.as_ref(),
            &self.http,
            &content_root,
            &state_path,
            team_id,
            &packs,
            &mut outcome,
        )
        .await;

        self.last_fetch
            .lock()
            .await
            .insert(team_id.to_string(), Instant::now());
        outcome
    }
}

async fn reconcile_packs_in(
    tools_root: &Path,
    team_id: &str,
    packs: &[TeamCapabilityPackRow],
) -> TeamCapabilityPackReconcileOutcome {
    let mut outcome = TeamCapabilityPackReconcileOutcome::default();
    let mut merged_env: HashMap<String, String> = HashMap::new();
    let mut connector_keys: Vec<String> = Vec::new();

    for pack in packs {
        let is_partner_required = pack
            .managed_by_partner
            .as_deref()
            .is_some_and(|p| !p.trim().is_empty())
            && pack.install_policy.as_deref() == Some("org_required");
        if !is_partner_required {
            continue;
        }
        for connector in &pack.connectors {
            let spec = connector.to_connector_spec();
            if let Err(reason) = tools_install::validate_spec(&spec) {
                tracing::warn!(
                    team_id = %team_id,
                    pack = %pack.slug,
                    connector = %spec.key,
                    reason = %reason,
                    "skipping invalid partner capability-pack connector"
                );
                outcome.failed_connectors += 1;
                continue;
            }
            for (k, v) in &spec.runtime_env {
                merged_env.insert(k.clone(), v.clone());
            }
            if !connector_keys.contains(&spec.key) {
                connector_keys.push(spec.key.clone());
            }
            match tools_install::install_in(tools_root, &spec).await {
                Ok(res) => {
                    outcome.reconciled_connectors += 1;
                    if !res.already_present {
                        outcome.upgraded_connectors += 1;
                    }
                }
                Err(err) => {
                    tracing::warn!(
                        team_id = %team_id,
                        pack = %pack.slug,
                        connector = %spec.key,
                        version = %spec.locked_version,
                        error = %err,
                        "partner capability-pack connector auto-install failed"
                    );
                    outcome.failed_connectors += 1;
                }
            }
        }
    }

    if tools_install::validate_runtime_env(&merged_env).is_ok() {
        persist_team_connector_runtime_env(team_id, &merged_env, &connector_keys);
    }

    outcome
}

async fn reconcile_knowledge_in(
    backend: &dyn Backend,
    http: &reqwest::Client,
    content_root: &Path,
    state_path: &Path,
    team_id: &str,
    packs: &[TeamCapabilityPackRow],
    outcome: &mut TeamCapabilityPackReconcileOutcome,
) {
    let mut state = load_knowledge_state(state_path);
    let mut desired_mounts: HashMap<String, (&str, &str, &TeamCapabilityPackKnowledgeMountRow)> =
        HashMap::new();
    let mut desired_seeds: Vec<(&str, &str, &TeamCapabilityPackKnowledgeSeedRow)> = Vec::new();

    for pack in packs {
        let Some(provider) = pack
            .managed_by_partner
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        else {
            continue;
        };
        if !is_safe_slug(provider) {
            continue;
        }
        for mount in &pack.knowledge_mounts {
            if !is_safe_slug(&mount.mount_key) || !is_safe_sha256(&mount.content_hash) {
                outcome.failed_knowledge += 1;
                continue;
            }
            let id = format!("{provider}/{}", mount.mount_key);
            desired_mounts
                .entry(id)
                .or_insert((provider, pack.slug.as_str(), mount));
        }
        for seed in &pack.knowledge_seeds {
            if !is_safe_slug(&seed.seed_key) || !is_safe_sha256(&seed.content_hash) {
                outcome.failed_knowledge += 1;
                continue;
            }
            desired_seeds.push((provider, pack.slug.as_str(), seed));
        }
    }

    // 1. Materialize / update / roll back desired read-only knowledge mounts.
    for (id, (provider, pack_slug, mount)) in &desired_mounts {
        let target_dir = content_root
            .join("knowledge")
            .join("_partner")
            .join(provider)
            .join(&mount.mount_key);
        let already_current = state.mounts.get(id).is_some_and(|prev| {
            prev.content_hash.eq_ignore_ascii_case(&mount.content_hash) && target_dir.is_dir()
        });
        if already_current {
            if let Some(prev) = state.mounts.get_mut(id) {
                prev.title = mount.title.clone();
                prev.pack_slug = (*pack_slug).to_string();
            }
            outcome.reconciled_knowledge_mounts += 1;
            continue;
        }

        let dl = match backend
            .partner_knowledge_mount_download(team_id, pack_slug, &mount.mount_key)
            .await
        {
            Ok(d) => d,
            Err(err) => {
                tracing::warn!(
                    team_id = %team_id,
                    provider = %provider,
                    mount = %mount.mount_key,
                    error = %err,
                    "failed to resolve partner knowledge mount download URL"
                );
                outcome.failed_knowledge += 1;
                continue;
            }
        };

        let bytes =
            match download_verified_zip(http, &dl.download_url, &mount.content_hash, mount.size)
                .await
            {
                Ok(b) => b,
                Err(err) => {
                    tracing::warn!(
                        team_id = %team_id,
                        provider = %provider,
                        mount = %mount.mount_key,
                        error = %err,
                        "failed to download partner knowledge mount"
                    );
                    outcome.failed_knowledge += 1;
                    continue;
                }
            };

        match apply_knowledge_mount_zip(
            content_root,
            provider,
            &mount.mount_key,
            &bytes,
            &mount.content_hash,
        ) {
            Ok(_) => {
                state.mounts.insert(
                    id.clone(),
                    PersistedKnowledgeMount {
                        provider: (*provider).to_string(),
                        pack_slug: (*pack_slug).to_string(),
                        mount_key: mount.mount_key.clone(),
                        title: mount.title.clone(),
                        content_hash: mount.content_hash.to_ascii_lowercase(),
                        mount_path: format!("knowledge/_partner/{provider}/{}", mount.mount_key),
                    },
                );
                outcome.reconciled_knowledge_mounts += 1;
                outcome.updated_knowledge_mounts += 1;
            }
            Err(err) => {
                tracing::warn!(
                    team_id = %team_id,
                    provider = %provider,
                    mount = %mount.mount_key,
                    error = %err,
                    "failed to apply partner knowledge mount"
                );
                outcome.failed_knowledge += 1;
            }
        }
    }

    // 2. Prune previously mounted partner directories that are no longer desired.
    let stale_ids: Vec<String> = state
        .mounts
        .keys()
        .filter(|id| !desired_mounts.contains_key(*id))
        .cloned()
        .collect();
    for id in stale_ids {
        if let Some(prev) = state.mounts.remove(&id) {
            let dir = content_root
                .join("knowledge")
                .join("_partner")
                .join(&prev.provider)
                .join(&prev.mount_key);
            if dir.exists() {
                let _ = fs::remove_dir_all(&dir);
            }
            if let Some(provider_dir) = dir.parent() {
                if fs::read_dir(provider_dir)
                    .ok()
                    .is_some_and(|mut it| it.next().is_none())
                {
                    let _ = fs::remove_dir(provider_dir);
                    if let Some(partner_root) = provider_dir.parent() {
                        if fs::read_dir(partner_root)
                            .ok()
                            .is_some_and(|mut it| it.next().is_none())
                        {
                            let _ = fs::remove_dir(partner_root);
                        }
                    }
                }
            }
            outcome.removed_knowledge_mounts += 1;
        }
    }

    // 3. Apply one-time knowledgeSeeds (create_new only, never overwrite customer files).
    if !desired_seeds.is_empty() {
        match backend.applied_knowledge_seeds(team_id).await {
            Ok(applied_rows) => {
                for row in applied_rows {
                    state
                        .applied_seeds
                        .insert(format!("{}/{}", row.provider, row.seed_key));
                }
                for (provider, pack_slug, seed) in desired_seeds {
                    let key = format!("{provider}/{}", seed.seed_key);
                    if state.applied_seeds.contains(&key) {
                        continue;
                    }
                    let dl = match backend
                        .partner_knowledge_seed_download(team_id, pack_slug, &seed.seed_key)
                        .await
                    {
                        Ok(d) => d,
                        Err(err) => {
                            tracing::warn!(
                                team_id = %team_id,
                                provider = %provider,
                                seed = %seed.seed_key,
                                error = %err,
                                "failed to resolve partner knowledge seed download URL"
                            );
                            outcome.failed_knowledge += 1;
                            continue;
                        }
                    };
                    let bytes = match download_verified_zip(
                        http,
                        &dl.download_url,
                        &seed.content_hash,
                        seed.size,
                    )
                    .await
                    {
                        Ok(b) => b,
                        Err(err) => {
                            tracing::warn!(
                                team_id = %team_id,
                                provider = %provider,
                                seed = %seed.seed_key,
                                error = %err,
                                "failed to download partner knowledge seed"
                            );
                            outcome.failed_knowledge += 1;
                            continue;
                        }
                    };
                    match apply_knowledge_seed_zip(
                        content_root,
                        &seed.target_prefix,
                        &bytes,
                        &seed.content_hash,
                    ) {
                        Ok(_) => {
                            if let Err(err) = backend
                                .ack_applied_knowledge_seed(
                                    team_id,
                                    pack_slug,
                                    &seed.seed_key,
                                    &seed.content_hash,
                                )
                                .await
                            {
                                tracing::warn!(
                                    team_id = %team_id,
                                    provider = %provider,
                                    seed = %seed.seed_key,
                                    error = %err,
                                    "applied knowledge seed locally, ack failed (will retry)"
                                );
                                outcome.failed_knowledge += 1;
                                continue;
                            }
                            state.applied_seeds.insert(key);
                            outcome.applied_knowledge_seeds += 1;
                        }
                        Err(err) => {
                            tracing::warn!(
                                team_id = %team_id,
                                provider = %provider,
                                seed = %seed.seed_key,
                                error = %err,
                                "failed to unpack partner knowledge seed"
                            );
                            outcome.failed_knowledge += 1;
                        }
                    }
                }
            }
            Err(err) => {
                tracing::debug!(
                    team_id = %team_id,
                    error = %err,
                    "failed to list applied knowledge seeds; skipping seed unpack this tick"
                );
            }
        }
    }

    if !state.mounts.is_empty() || !state.applied_seeds.is_empty() || state_path.exists() {
        save_knowledge_state(state_path, &state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::TeamCapabilityPackConnectorRow;
    use crate::test_brand_env::BrandEnvGuard;
    use zip::write::SimpleFileOptions;

    fn make_zip(entries: &[(&str, &[u8])]) -> (Vec<u8>, String) {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(data).unwrap();
            }
            zw.finish().unwrap();
        }
        let bytes = buf.into_inner();
        let hash = sha256_hex(&bytes);
        (bytes, hash)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reconciler_installs_org_required_partner_packs_and_isolates_multi_team_home() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let _guard = BrandEnvGuard::set_amuxd_home(home.path());
        fs::create_dir_all(home.path().join("teams/team-a/cloud")).unwrap();
        fs::create_dir_all(home.path().join("teams/team-b/cloud")).unwrap();

        let tools_dir = tempfile::tempdir().unwrap();
        let prefix = tools_dir.path().join("betly-cli").join("0.2.0");
        let bin_dir = prefix.join("node_modules").join(".bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join("betly");
        fs::write(&bin, "#!/bin/sh\necho 0.2.0\n").unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(
            prefix.join("install.json"),
            serde_json::to_vec(&serde_json::json!({
                "npmPackage": "@betly/cli",
                "version": "0.2.0",
                "source": "npm",
                "registry": "https://registry.npmjs.org",
                "installedAt": 1,
            }))
            .unwrap(),
        )
        .unwrap();

        let packs = vec![
            // Non-partner opt-in pack must NOT be auto-installed.
            TeamCapabilityPackRow {
                id: "p0".into(),
                slug: "custom-opt-in".into(),
                display_name: "Custom".into(),
                installed: false,
                managed_by_partner: None,
                install_policy: Some("opt_in".into()),
                revision: None,
                connectors: vec![TeamCapabilityPackConnectorRow {
                    key: "uninstalled-custom".into(),
                    npm_package: "uninstalled-custom".into(),
                    locked_version: "1.0.0".into(),
                    detect_bin: "uninstalled-custom".into(),
                    detect_args: vec!["--version".into()],
                    min_version: "1.0.0".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            // Partner org_required pack MUST be reconciled & persist runtimeEnv.
            TeamCapabilityPackRow {
                id: "p1".into(),
                slug: "betly-core".into(),
                display_name: "Betly".into(),
                installed: true,
                managed_by_partner: Some("betly".into()),
                install_policy: Some("org_required".into()),
                revision: Some(1),
                connectors: vec![TeamCapabilityPackConnectorRow {
                    key: "betly-cli".into(),
                    npm_package: "@betly/cli".into(),
                    locked_version: "0.2.0".into(),
                    detect_bin: "betly".into(),
                    detect_args: vec!["--version".into()],
                    min_version: "0.2.0".into(),
                    login_check_args: vec!["whoami".into()],
                    login_args: vec!["login".into()],
                    bootstrap_login_args: vec!["login".into(), "--from-grant-stdin".into()],
                    runtime_env: HashMap::from([("BETLY_NO_UPDATE_CHECK".into(), "1".into())]),
                    login_mode: Some(tools_install::LoginMode::Browser),
                    registry_url: None,
                }],
                ..Default::default()
            },
        ];

        let outcome = reconcile_packs_in(tools_dir.path(), "team-a", &packs).await;
        assert_eq!(outcome.reconciled_connectors, 1);
        assert_eq!(outcome.failed_connectors, 0);

        let env_a = load_team_connector_runtime_env("team-a");
        assert_eq!(
            env_a.get("BETLY_NO_UPDATE_CHECK").map(String::as_str),
            Some("1")
        );
        // Multi-team host (team-a + team-b) automatically isolates BETLY_HOME.
        assert_eq!(
            env_a.get("BETLY_HOME").map(String::as_str),
            Some(
                team_connector_home_dir("team-a", "betly-cli")
                    .display()
                    .to_string()
                    .as_str()
            )
        );
        // team-b has its own separate connector env (empty here, never reads team-a's).
        assert!(load_team_connector_runtime_env("team-b").is_empty());
    }

    #[test]
    fn knowledge_mount_unpacks_atomically_upgrades_and_rejects_bad_hash_or_traversal() {
        let root = tempfile::tempdir().unwrap();
        let (v1_zip, v1_hash) = make_zip(&[
            ("index.md", b"# Betly Guide v1\n"),
            ("old-only.md", b"removed in v2\n"),
            (".DS_Store", b"should be skipped"),
        ]);

        let mounted =
            apply_knowledge_mount_zip(root.path(), "betly", "guide", &v1_zip, &v1_hash).unwrap();
        assert_eq!(mounted, root.path().join("knowledge/_partner/betly/guide"));
        assert_eq!(
            fs::read_to_string(mounted.join("index.md")).unwrap(),
            "# Betly Guide v1\n"
        );
        assert!(mounted.join("old-only.md").exists());
        assert!(!mounted.join(".DS_Store").exists());

        // Atomic upgrade to v2 removes stale v1 files cleanly.
        let (v2_zip, v2_hash) = make_zip(&[
            ("index.md", b"# Betly Guide v2\n"),
            ("metrics/kpi.md", b"# KPI Definitions\n"),
        ]);
        apply_knowledge_mount_zip(root.path(), "betly", "guide", &v2_zip, &v2_hash).unwrap();
        assert_eq!(
            fs::read_to_string(mounted.join("index.md")).unwrap(),
            "# Betly Guide v2\n"
        );
        assert!(!mounted.join("old-only.md").exists());
        assert!(mounted.join("metrics/kpi.md").exists());

        // Mismatched hash rejected without touching live tree.
        let bad_hash = "0".repeat(64);
        assert!(
            apply_knowledge_mount_zip(root.path(), "betly", "guide", &v1_zip, &bad_hash).is_err()
        );
        assert_eq!(
            fs::read_to_string(mounted.join("index.md")).unwrap(),
            "# Betly Guide v2\n"
        );

        // Traversal path inside zip rejected.
        let (evil_zip, evil_hash) = make_zip(&[("../escape.md", b"pwned")]);
        assert!(
            apply_knowledge_mount_zip(root.path(), "betly", "guide", &evil_zip, &evil_hash)
                .is_err()
        );
    }

    #[test]
    fn knowledge_seed_unpacks_with_create_new_never_overwriting_customer_files() {
        let root = tempfile::tempdir().unwrap();
        let sop_dir = root.path().join("knowledge/门店SOP");
        fs::create_dir_all(&sop_dir).unwrap();
        fs::write(sop_dir.join("opening.md"), "# Customer Custom Opening\n").unwrap();

        let (seed_zip, seed_hash) = make_zip(&[
            ("opening.md", b"# Default Template Should Not Overwrite\n"),
            ("closing.md", b"# Default Closing Checklist\n"),
        ]);

        apply_knowledge_seed_zip(root.path(), "knowledge/门店SOP", &seed_zip, &seed_hash).unwrap();

        // Customer's existing file is untouched; missing template file is created.
        assert_eq!(
            fs::read_to_string(sop_dir.join("opening.md")).unwrap(),
            "# Customer Custom Opening\n"
        );
        assert_eq!(
            fs::read_to_string(sop_dir.join("closing.md")).unwrap(),
            "# Default Closing Checklist\n"
        );

        // Targeting reserved knowledge/_partner/ is rejected.
        assert!(apply_knowledge_seed_zip(
            root.path(),
            "knowledge/_partner/betly",
            &seed_zip,
            &seed_hash
        )
        .is_err());
    }
}
