use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(target_os = "macos")]
use flate2::read::GzDecoder;
use futures_util::StreamExt;
use minisign_verify::{PublicKey, Signature};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, USER_AGENT};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::io::Cursor;
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager, Runtime};

const DEFAULT_REPO_OWNER: &str = "different-ai-studio";
const DEFAULT_REPO_NAME: &str = "teamclu";
const DEFAULT_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDFEMDg3REY5MEI2RDAyMzMKUldRekFtMEwrWDBJSFhTdHYvbStkclEvTEVRNFlpZExxSHNTSTA2V2ZHS0xPUEZ4WnF5d2RxQ0gK";
const APP_USER_AGENT: &str = concat!("teamclu-updater/", env!("CARGO_PKG_VERSION"));
const UPDATER_INSTALL_ID_FILE: &str = "updater-install-id";

static UPDATER_INSTALL_ID: OnceLock<String> = OnceLock::new();

fn has_custom_endpoints() -> bool {
    custom_endpoint_list().next().is_some()
}

fn custom_endpoint_list() -> impl Iterator<Item = &'static str> {
    option_env!("UPDATER_ENDPOINTS")
        .into_iter()
        .flat_map(|raw| raw.split(','))
        .map(str::trim)
        .filter(|endpoint| !endpoint.is_empty())
}

fn get_updater_pubkey() -> &'static str {
    option_env!("UPDATER_PUBKEY").unwrap_or(DEFAULT_PUBKEY)
}

// ---------- Types ----------

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub notes: String,
    pub download_url: String,
    pub signature: String,
}

/// Progress events emitted during download
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub downloaded: u64,
    pub content_length: Option<u64>,
}

// GitHub API response types
#[derive(Debug, Deserialize)]
#[allow(dead_code)]
struct GhRelease {
    tag_name: String,
    body: Option<String>,
    assets: Vec<GhAsset>,
}

#[derive(Debug, Deserialize)]
struct GhAsset {
    name: String,
    url: String, // api.github.com asset URL
}

/// Tauri updater static JSON format (latest.json)
#[derive(Debug, Clone, Deserialize)]
struct UpdateManifest {
    version: String,
    notes: Option<String>,
    platforms: HashMap<String, PlatformEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct PlatformEntry {
    signature: String,
    url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RolloutStatus {
    Rolling,
    Paused,
    Promoted,
    Aborted,
}

/// Staged rollout policy served alongside `latest.json` as `rollout.json`.
#[derive(Debug, Clone, Deserialize)]
struct RolloutPolicy {
    status: RolloutStatus,
    rollout_id: String,
    candidate: UpdateManifest,
    #[serde(default)]
    percentage: u8,
    #[serde(default)]
    allow_device_ids: Vec<String>,
    #[serde(default)]
    allow_team_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
struct RolloutContext<'a> {
    install_id: &'a str,
    channel: &'a str,
    team_id: Option<&'a str>,
    target: &'a str,
}

// ---------- Helpers ----------

fn get_token() -> Option<&'static str> {
    option_env!("UPDATER_GITHUB_TOKEN")
}

fn build_headers(token: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", token)).unwrap(),
    );
    headers.insert(USER_AGENT, HeaderValue::from_static(APP_USER_AGENT));
    headers
}

fn current_target() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        #[cfg(target_arch = "aarch64")]
        return "darwin-aarch64";
        #[cfg(target_arch = "x86_64")]
        return "darwin-x86_64";
    }
    #[cfg(target_os = "linux")]
    {
        #[cfg(target_arch = "x86_64")]
        return "linux-x86_64";
        #[cfg(target_arch = "aarch64")]
        return "linux-aarch64";
    }
    #[cfg(target_os = "windows")]
    {
        #[cfg(target_arch = "x86_64")]
        return "windows-x86_64";
        #[cfg(target_arch = "aarch64")]
        return "windows-aarch64";
    }
}

/// Resolve this machine's persisted rollout installation ID.
///
/// Prefers an existing `<brand_home>/updater-install-id`, otherwise adopts the
/// stable hardware/daemon device ID when available so operators can target the
/// same `device_id` already reported in the backend, falling back to a random
/// UUID persisted on disk so pre-login bucketing remains stable across runs.
fn resolve_updater_install_id(path: &Path, stable_device_id: Option<String>) -> String {
    if let Ok(contents) = std::fs::read_to_string(path) {
        let trimmed = contents.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let id = stable_device_id
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, format!("{id}\n"));
    id
}

pub fn updater_install_id() -> String {
    UPDATER_INSTALL_ID
        .get_or_init(|| {
            let path = crate::commands::brand_home_dir().join(UPDATER_INSTALL_ID_FILE);
            resolve_updater_install_id(
                &path,
                crate::commands::stable_device_id::read_stable_device_id(),
            )
        })
        .clone()
}

/// Deterministic rollout bucket in `0..=99` from `SHA-256("{install_id}:{channel}")`.
fn rollout_bucket(install_id: &str, channel: &str) -> u8 {
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    hasher.update(install_id.as_bytes());
    hasher.update(b":");
    hasher.update(channel.as_bytes());
    let digest = hasher.finalize();
    let prefix = u64::from_be_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ]);
    (prefix % 100) as u8
}

/// Derive the sibling `rollout.json` URL and stable channel key from a static
/// `.../latest.json` endpoint. Skips GitHub Release endpoints, which are static
/// release attachments and do not host dynamic rollout policies.
fn rollout_endpoint_and_channel(endpoint: &str) -> Option<(String, String)> {
    let mut parsed = url::Url::parse(endpoint).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    if matches!(
        parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("github.com" | "api.github.com")
    ) {
        return None;
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    let path = parsed.path().to_string();
    let channel_path = path.strip_suffix("/latest.json")?;
    parsed.set_path(&format!("{channel_path}/rollout.json"));
    let rollout_url = parsed.to_string();
    parsed.set_path(channel_path);
    let channel = parsed.to_string().trim_end_matches('/').to_string();
    Some((rollout_url, channel))
}

fn list_contains_id(list: &[String], needle: &str) -> bool {
    let needle = needle.trim();
    if needle.is_empty() {
        return false;
    }
    list.iter().any(|entry| {
        let trimmed = entry.trim();
        !trimmed.is_empty() && trimmed.eq_ignore_ascii_case(needle)
    })
}

fn is_rollout_eligible(policy: &RolloutPolicy, ctx: RolloutContext<'_>) -> bool {
    if policy.status != RolloutStatus::Rolling {
        return false;
    }
    if policy.rollout_id.trim().is_empty() || policy.percentage > 100 {
        return false;
    }
    if list_contains_id(&policy.allow_device_ids, ctx.install_id) {
        return true;
    }
    if let Some(team_id) = ctx.team_id {
        if list_contains_id(&policy.allow_team_ids, team_id) {
            return true;
        }
    }
    policy.percentage > 0 && rollout_bucket(ctx.install_id, ctx.channel) < policy.percentage
}

fn select_manifest_for_endpoint(
    stable: UpdateManifest,
    rollout: Option<RolloutPolicy>,
    ctx: RolloutContext<'_>,
) -> Result<UpdateManifest, String> {
    let stable_version = Version::parse(&stable.version)
        .map_err(|e| format!("Invalid remote version '{}': {}", stable.version, e))?;

    let Some(policy) = rollout else {
        return Ok(stable);
    };

    if !is_rollout_eligible(&policy, ctx) {
        return Ok(stable);
    }

    let candidate_version = match Version::parse(&policy.candidate.version) {
        Ok(version) => version,
        Err(e) => {
            log::warn!(
                "[updater] ignoring rollout '{}' with invalid candidate version '{}': {}",
                policy.rollout_id,
                policy.candidate.version,
                e
            );
            return Ok(stable);
        }
    };

    if candidate_version <= stable_version {
        return Ok(stable);
    }

    let has_valid_platform = policy
        .candidate
        .platforms
        .get(ctx.target)
        .is_some_and(|entry| !entry.url.trim().is_empty() && !entry.signature.trim().is_empty());
    if !has_valid_platform {
        log::warn!(
            "[updater] ignoring rollout '{}' because platform '{}' is missing or incomplete",
            policy.rollout_id,
            ctx.target
        );
        return Ok(stable);
    }

    log::info!(
        "[updater] selected rollout '{}' candidate v{} (stable v{})",
        policy.rollout_id,
        policy.candidate.version,
        stable.version
    );
    Ok(policy.candidate)
}

async fn fetch_rollout_policy(
    client: &reqwest::Client,
    rollout_url: &str,
) -> Option<RolloutPolicy> {
    let resp = match client
        .get(rollout_url)
        .header(USER_AGENT, APP_USER_AGENT)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(e) => {
            log::debug!("[updater] rollout policy fetch failed ({rollout_url}): {e}");
            return None;
        }
    };

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return None;
    }

    if !resp.status().is_success() {
        log::warn!(
            "[updater] rollout endpoint returned status {}: {}",
            resp.status(),
            rollout_url
        );
        return None;
    }

    match resp.json::<RolloutPolicy>().await {
        Ok(policy) => Some(policy),
        Err(e) => {
            log::warn!("[updater] failed to parse rollout policy ({rollout_url}): {e}");
            None
        }
    }
}

/// Fetch manifests from every configured endpoint, applying each channel's
/// optional `rollout.json` policy before picking the newest effective version.
async fn fetch_newest_manifest_from_endpoints<'a>(
    client: &reqwest::Client,
    endpoints: impl IntoIterator<Item = &'a str>,
    install_id: &str,
    team_id: Option<&str>,
    target: &str,
) -> Result<UpdateManifest, String> {
    let mut best: Option<UpdateManifest> = None;
    let mut last_err = String::new();

    for endpoint in endpoints {
        match fetch_manifest_from_endpoint(client, endpoint).await {
            Ok(stable) => {
                let effective = match rollout_endpoint_and_channel(endpoint) {
                    Some((rollout_url, channel)) => {
                        let rollout = fetch_rollout_policy(client, &rollout_url).await;
                        let ctx = RolloutContext {
                            install_id,
                            channel: &channel,
                            team_id,
                            target,
                        };
                        match select_manifest_for_endpoint(stable, rollout, ctx) {
                            Ok(manifest) => manifest,
                            Err(e) => {
                                last_err = format!("{} from {}", e, endpoint);
                                continue;
                            }
                        }
                    }
                    None => stable,
                };

                let remote_version = match Version::parse(&effective.version) {
                    Ok(version) => version,
                    Err(e) => {
                        last_err = format!(
                            "Invalid remote version '{}' from {}: {}",
                            effective.version, endpoint, e
                        );
                        continue;
                    }
                };

                let replace = match &best {
                    None => true,
                    Some(current) => Version::parse(&current.version)
                        .map(|current_version| remote_version > current_version)
                        .unwrap_or(true),
                };

                if replace {
                    best = Some(effective);
                }
            }
            Err(e) => {
                log::warn!("Updater endpoint {} failed: {}", endpoint, e);
                last_err = e;
            }
        }
    }

    best.ok_or_else(|| {
        if last_err.is_empty() {
            "No updater endpoints configured".to_string()
        } else {
            format!("All updater endpoints failed; last error: {}", last_err)
        }
    })
}

/// Fetch update manifest directly from configured endpoint
async fn fetch_manifest_from_endpoint(
    client: &reqwest::Client,
    endpoint: &str,
) -> Result<UpdateManifest, String> {
    let resp = client
        .get(endpoint)
        .header(USER_AGENT, APP_USER_AGENT)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch update manifest: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Update endpoint returned status {}: {}",
            resp.status(),
            endpoint
        ));
    }

    resp.json::<UpdateManifest>()
        .await
        .map_err(|e| format!("Failed to parse update manifest: {}", e))
}

/// Fetch the latest GitHub release metadata via the API.
async fn fetch_latest_release(client: &reqwest::Client, token: &str) -> Result<GhRelease, String> {
    let url = format!(
        "https://api.github.com/repos/{}/{}/releases/latest",
        DEFAULT_REPO_OWNER, DEFAULT_REPO_NAME
    );
    let resp = client
        .get(&url)
        .headers(build_headers(token))
        .header(ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Failed to fetch latest release: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!(
            "GitHub API returned status {} when fetching latest release",
            resp.status()
        ));
    }

    resp.json::<GhRelease>()
        .await
        .map_err(|e| format!("Failed to parse release JSON: {}", e))
}

/// Download a release asset by its API URL, returning raw bytes.
async fn download_asset(
    client: &reqwest::Client,
    token: &str,
    api_url: &str,
) -> Result<Vec<u8>, String> {
    let mut headers = build_headers(token);
    headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));

    let resp = client
        .get(api_url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("Failed to download asset: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Asset download returned status {}", resp.status()));
    }

    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("Failed to read asset bytes: {}", e))
}

/// Download a release asset with progress events emitted to the frontend.
/// Retries up to MAX_DOWNLOAD_RETRIES times with exponential backoff on network errors.
async fn download_asset_with_progress<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    token: &str,
    api_url: &str,
) -> Result<Vec<u8>, String> {
    let mut last_err = String::new();

    for attempt in 0..=MAX_DOWNLOAD_RETRIES {
        if attempt > 0 {
            let delay = RETRY_BASE_DELAY_MS * 2u64.pow(attempt - 1);
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            let _ = app.emit(
                "update-download-progress",
                DownloadProgress {
                    downloaded: 0,
                    content_length: None,
                },
            );
        }

        match try_download_asset(app, client, token, api_url).await {
            Ok(bytes) => return Ok(bytes),
            Err(e) => {
                last_err = e;
                if attempt < MAX_DOWNLOAD_RETRIES {
                    log::warn!(
                        "Asset download attempt {}/{} failed: {}. Retrying...",
                        attempt + 1,
                        MAX_DOWNLOAD_RETRIES + 1,
                        last_err
                    );
                }
            }
        }
    }

    Err(format!(
        "Download failed after {} attempts: {}",
        MAX_DOWNLOAD_RETRIES + 1,
        last_err
    ))
}

/// Single asset download attempt with progress events.
async fn try_download_asset<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    token: &str,
    api_url: &str,
) -> Result<Vec<u8>, String> {
    let mut headers = build_headers(token);
    headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));

    let resp = client
        .get(api_url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("Failed to download asset: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Asset download returned status {}", resp.status()));
    }

    let content_length = resp.content_length();
    let mut downloaded: u64 = 0;
    let mut buffer = Vec::new();
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Download stream error: {}", e))?;
        downloaded += chunk.len() as u64;
        buffer.extend_from_slice(&chunk);

        if downloaded % (100 * 1024) < chunk.len() as u64
            || content_length.is_some_and(|cl| downloaded >= cl)
        {
            let _ = app.emit(
                "update-download-progress",
                DownloadProgress {
                    downloaded,
                    content_length,
                },
            );
        }
    }

    let _ = app.emit(
        "update-download-progress",
        DownloadProgress {
            downloaded,
            content_length,
        },
    );

    Ok(buffer)
}

/// Normalize signature string so minisign_verify can parse it.
/// Handles: CRLF/CR line endings; signature stored as single-line base64 (decode to get 4-line .sig content).
fn normalize_signature(s: &str) -> String {
    let trimmed = s.trim();
    // If it looks like a single line of base64 (no newline, alphanumeric+/=), decode to get .sig text
    if !trimmed.contains('\n') && trimmed.len() > 100 {
        if let Ok(decoded) = STANDARD.decode(trimmed) {
            if let Ok(text) = String::from_utf8(decoded) {
                if text.contains("untrusted comment:") && text.contains("trusted comment:") {
                    return text;
                }
            }
        }
    }
    // Normalize line endings so minisign_verify's .lines() and base64 decode don't see \r
    trimmed
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .to_string()
}

fn verify_signature(data: &[u8], release_signature: &str, pub_key_str: &str) -> Result<(), String> {
    // Decode base64-encoded minisign public key format
    let decoded_key = STANDARD
        .decode(pub_key_str)
        .map_err(|e| format!("Failed to decode base64 public key: {}", e))?;
    let key_string = String::from_utf8(decoded_key)
        .map_err(|e| format!("Invalid UTF-8 in decoded public key: {}", e))?;

    let pub_key =
        PublicKey::decode(&key_string).map_err(|e| format!("Invalid public key: {}", e))?;
    let normalized = normalize_signature(release_signature);
    let signature =
        Signature::decode(&normalized).map_err(|e| format!("Invalid signature: {}", e))?;
    pub_key
        .verify(data, &signature, false)
        .map_err(|e| format!("Signature verification failed: {}", e))
}

/// Extract the .app bundle path from the current executable.
/// e.g. /Applications/TeamClu.app/Contents/MacOS/TeamClu -> /Applications/TeamClu.app
#[cfg(target_os = "macos")]
fn get_app_bundle_path() -> Result<PathBuf, String> {
    let exe = tauri::utils::platform::current_exe()
        .map_err(|e| format!("Cannot get current exe: {}", e))?;
    // exe:        .../TeamClu.app/Contents/MacOS/TeamClu
    // parent 1:   .../TeamClu.app/Contents/MacOS
    // parent 2:   .../TeamClu.app/Contents
    // parent 3:   .../TeamClu.app
    exe.parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "Cannot determine .app bundle path from executable".to_string())
}

/// The `.app` bundle path captured before any update replaces it on disk.
#[cfg(target_os = "macos")]
static STARTING_BUNDLE_PATH: OnceLock<PathBuf> = OnceLock::new();

/// Record the running `.app` bundle path at startup.
///
/// `install_update` renames the live bundle away and moves a fresh one into its
/// place, so anything resolved *after* an install can point at a bundle that no
/// longer exists. Restart must relaunch the path captured here.
pub fn remember_app_bundle_path() {
    #[cfg(target_os = "macos")]
    match get_app_bundle_path() {
        Ok(path) => {
            let _ = STARTING_BUNDLE_PATH.set(path);
        }
        Err(e) => log::warn!("[updater] cannot resolve .app bundle path at startup: {e}"),
    }
}

/// Returns true when `path` looks like a macOS application bundle directory.
#[cfg(target_os = "macos")]
fn is_app_bundle(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "app")
        && path.is_dir()
        && path.join("Contents/MacOS").is_dir()
}

/// Find a `.app` bundle under `root`, searching up to `max_depth` levels deep.
#[cfg(target_os = "macos")]
fn find_app_bundle(root: &Path, max_depth: u32) -> Option<PathBuf> {
    if max_depth == 0 {
        return None;
    }

    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if is_app_bundle(&path) {
            return Some(path);
        }
        if path.is_dir() && max_depth > 1 {
            if let Some(found) = find_app_bundle(&path, max_depth - 1) {
                return Some(found);
            }
        }
    }

    None
}

/// Extract updater tar.gz bytes into `dest`.
#[cfg(target_os = "macos")]
fn extract_updater_archive(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let archive = Cursor::new(bytes);
    let decoder = GzDecoder::new(archive);
    let mut archive = tar::Archive::new(decoder);
    archive
        .unpack(dest)
        .map_err(|e| format!("Failed to extract archive: {}", e))
}

/// Install the update by extracting the tar.gz and replacing the .app bundle (macOS).
#[cfg(target_os = "macos")]
fn install_update(bytes: &[u8], _signature: &str) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Auto-update installation is disabled in development builds".to_string());
    }

    let app_path = get_app_bundle_path()?;
    let parent_dir = app_path
        .parent()
        .ok_or_else(|| "Cannot determine parent dir of .app bundle".to_string())?;

    // Create a temp dir on the same volume for atomic move
    let tmp_dir = tempfile::Builder::new()
        .prefix("teamclu-updater-")
        .tempdir_in(parent_dir)
        .map_err(|e| format!("Cannot create temp dir: {}", e))?;

    // Backup current app
    let backup_path = tmp_dir.path().join("backup.app");
    std::fs::rename(&app_path, &backup_path)
        .map_err(|e| format!("Cannot backup current app: {}", e))?;

    let staging_dir = tmp_dir.path().join("staging");
    std::fs::create_dir_all(&staging_dir)
        .map_err(|e| format!("Cannot create staging dir: {}", e))?;

    let result = (|| -> Result<(), String> {
        extract_updater_archive(bytes, &staging_dir)?;

        let extracted_app = find_app_bundle(&staging_dir, 2).ok_or_else(|| {
            format!(
                "Extracted archive does not contain a .app bundle (expected {})",
                app_path.display()
            )
        })?;

        if extracted_app != app_path {
            if app_path.exists() {
                std::fs::remove_dir_all(&app_path)
                    .map_err(|e| format!("Cannot remove existing app bundle: {}", e))?;
            }
            std::fs::rename(&extracted_app, &app_path).map_err(|e| {
                format!(
                    "Cannot move extracted {} to {}: {}",
                    extracted_app.display(),
                    app_path.display(),
                    e
                )
            })?;
        }

        Ok(())
    })();

    match result {
        Ok(()) => {
            // Clean up backup
            let _ = std::fs::remove_dir_all(&backup_path);
            Ok(())
        }
        Err(e) => {
            // Restore from backup
            if backup_path.exists() {
                let _ = std::fs::remove_dir_all(&app_path);
                let _ = std::fs::rename(&backup_path, &app_path);
            }
            Err(format!("Installation failed (restored backup): {}", e))
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod install_tests {
    use super::*;
    use std::fs;

    fn write_fake_app_bundle(root: &Path, name: &str) -> PathBuf {
        let app_path = root.join(name);
        fs::create_dir_all(app_path.join("Contents/MacOS")).unwrap();
        fs::write(app_path.join("Contents/MacOS/app"), b"bin").unwrap();
        app_path
    }

    #[test]
    fn find_app_bundle_detects_nested_bundle() {
        let tmp = tempfile::tempdir().unwrap();
        let nested = tmp.path().join("release");
        fs::create_dir_all(&nested).unwrap();
        let app = write_fake_app_bundle(&nested, "TeamClu.app");
        assert_eq!(find_app_bundle(tmp.path(), 2), Some(app));
    }

    #[test]
    fn find_app_bundle_ignores_non_app_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("payload")).unwrap();
        assert!(find_app_bundle(tmp.path(), 2).is_none());
    }
}

/// Where the downloaded Windows installer waits between "install" and "restart".
///
/// macOS replaces the bundle in place while the app runs, so its install step
/// really installs. An NSIS installer cannot patch an install that is still
/// running, so on Windows "install" can only mean *stage*: write the verified
/// installer out and leave it for [`relaunch_and_exit`] to run on the way out.
/// The app's two-step UI — install, then "Restart to apply" — already has the
/// shape that needs, so the split costs the user nothing.
///
/// The consequence worth knowing: on Windows, quitting instead of restarting
/// drops the update on the floor and the next launch offers it again. On macOS
/// the bytes are already on disk by then.
#[cfg(target_os = "windows")]
static STAGED_INSTALLER: std::sync::Mutex<Option<StagedInstaller>> = std::sync::Mutex::new(None);

/// A staged installer and the signature it was accepted under.
///
/// The signature is kept because staging and launching are separated by however
/// long the user takes to click Restart, and what is launched runs elevated.
#[cfg(target_os = "windows")]
#[derive(Clone)]
struct StagedInstaller {
    path: PathBuf,
    signature: String,
}

/// A fresh, randomly-named staging directory per download.
///
/// The first version used one fixed path, reasoning that overwriting it could
/// not grow without bound. That is true and beside the point: a predictable,
/// user-writable path holding something we later hand to `ShellExecuteW` — which
/// raises a UAC prompt naming *our* installer — is a swap window for any code
/// already running as the user. Randomizing removes the prediction, and
/// `create_new` refuses a directory (or junction) somebody pre-created.
/// tauri-plugin-updater randomizes for the same reason.
///
/// Old staging directories are swept on the way in, so nothing accumulates.
#[cfg(target_os = "windows")]
fn new_staging_dir() -> Result<PathBuf, String> {
    const PREFIX: &str = "teamclu-update-";
    let temp = std::env::temp_dir();

    // Best-effort sweep of previous runs. A directory still in use by another
    // instance fails to remove and is left alone, which is the safe outcome.
    if let Ok(entries) = std::fs::read_dir(&temp) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(PREFIX) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    let dir = temp.join(format!("{PREFIX}{}", nanoid::nanoid!(16)));
    std::fs::create_dir(&dir).map_err(|e| format!("Cannot create {}: {}", dir.display(), e))?;
    Ok(dir)
}

/// Write the verified installer where [`run_windows_installer`] can find it.
///
/// Deliberately not a `NamedTempFile`: the file has to outlive this process —
/// the installer runs while the app is exiting, and a temp handle dropped at
/// exit would delete the .exe out from under it.
#[cfg(target_os = "windows")]
fn stage_windows_installer(bytes: &[u8]) -> Result<PathBuf, String> {
    // The signature already proved these bytes are ours; this only catches a
    // manifest pointing at the wrong *kind* of artifact (a .msi, a zip), which
    // would otherwise fail much later as an unhelpful shell error.
    if !bytes.starts_with(b"MZ") {
        return Err("Downloaded update is not a Windows installer executable".to_string());
    }
    let path = new_staging_dir()?.join("update-setup.exe");
    std::fs::write(&path, bytes).map_err(|e| format!("Cannot write {}: {}", path.display(), e))?;
    Ok(path)
}

/// Stage the update. See [`STAGED_INSTALLER`] for why this does not install.
#[cfg(target_os = "windows")]
fn install_update(bytes: &[u8], signature: &str) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Auto-update installation is disabled in development builds".to_string());
    }

    let path = stage_windows_installer(bytes)?;
    log::info!("[updater] staged installer at {}", path.display());
    *STAGED_INSTALLER.lock().unwrap_or_else(|e| e.into_inner()) = Some(StagedInstaller {
        path,
        signature: signature.to_string(),
    });
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn install_update(_bytes: &[u8], _signature: &str) -> Result<(), String> {
    Err("Auto-update installation is not supported on this platform yet".to_string())
}

/// Hand the staged NSIS installer to the shell so it can replace this install.
///
/// `ShellExecuteW`, not `Command::spawn`: a per-machine install lives under
/// Program Files and its installer asks for elevation in its manifest.
/// `CreateProcess` — what `Command` uses — refuses that outright with
/// ERROR_ELEVATION_REQUIRED instead of showing the UAC prompt. The shell's
/// "open" verb is what raises it. This is the same call tauri-plugin-updater
/// makes, and the flags are its `Passive` mode:
///
/// - `/P` — progress window, nothing to click
/// - `/R` — relaunch the app once the install finishes
/// - `/UPDATE` — tells the Tauri NSIS template this replaces an existing
///   install (it closes the running app itself) rather than being a first run
#[cfg(target_os = "windows")]
fn run_windows_installer(path: &Path) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOW;

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide(OsStr::new("open"));
    let file = wide(path.as_os_str());
    let parameters = wide(OsStr::new("/P /R /UPDATE"));

    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            parameters.as_ptr(),
            std::ptr::null(),
            SW_SHOW,
        )
    };
    // ShellExecuteW returns a fake HINSTANCE; anything <= 32 is an error code,
    // and 1223 (ERROR_CANCELLED) specifically means the user declined UAC.
    let code = result as isize;
    if code <= 32 {
        return Err(format!(
            "Failed to launch the update installer (ShellExecute returned {code})"
        ));
    }
    Ok(())
}

/// Maximum number of download retry attempts
const MAX_DOWNLOAD_RETRIES: u32 = 3;
/// Base delay between retries in milliseconds (doubles each attempt)
const RETRY_BASE_DELAY_MS: u64 = 2000;

/// Download file with progress events (for custom endpoint mode).
/// Retries up to MAX_DOWNLOAD_RETRIES times with exponential backoff on network errors.
async fn download_file_with_progress<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    url: &str,
) -> Result<Vec<u8>, String> {
    let mut last_err = String::new();

    for attempt in 0..=MAX_DOWNLOAD_RETRIES {
        if attempt > 0 {
            let delay = RETRY_BASE_DELAY_MS * 2u64.pow(attempt - 1);
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            // Reset progress so the UI shows the retry starting fresh
            let _ = app.emit(
                "update-download-progress",
                DownloadProgress {
                    downloaded: 0,
                    content_length: None,
                },
            );
        }

        match try_download_file(app, client, url).await {
            Ok(bytes) => return Ok(bytes),
            Err(e) => {
                last_err = e;
                if attempt < MAX_DOWNLOAD_RETRIES {
                    log::warn!(
                        "Download attempt {}/{} failed: {}. Retrying...",
                        attempt + 1,
                        MAX_DOWNLOAD_RETRIES + 1,
                        last_err
                    );
                }
            }
        }
    }

    Err(format!(
        "Download failed after {} attempts: {}",
        MAX_DOWNLOAD_RETRIES + 1,
        last_err
    ))
}

/// Single download attempt with progress events.
async fn try_download_file<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    url: &str,
) -> Result<Vec<u8>, String> {
    let resp = client
        .get(url)
        .header(USER_AGENT, APP_USER_AGENT)
        .send()
        .await
        .map_err(|e| format!("Failed to download file: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Download returned status {}", resp.status()));
    }

    let content_length = resp.content_length();
    let mut downloaded: u64 = 0;
    let mut buffer = Vec::new();
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Download stream error: {}", e))?;
        downloaded += chunk.len() as u64;
        buffer.extend_from_slice(&chunk);

        if downloaded % (100 * 1024) < chunk.len() as u64
            || content_length.is_some_and(|cl| downloaded >= cl)
        {
            let _ = app.emit(
                "update-download-progress",
                DownloadProgress {
                    downloaded,
                    content_length,
                },
            );
        }
    }

    let _ = app.emit(
        "update-download-progress",
        DownloadProgress {
            downloaded,
            content_length,
        },
    );

    Ok(buffer)
}

// ---------- Tauri Commands ----------

#[tauri::command]
pub fn get_updater_device_id() -> String {
    updater_install_id()
}

#[tauri::command]
pub async fn check_update<R: Runtime>(app: AppHandle<R>) -> Result<Option<UpdateInfo>, String> {
    if cfg!(debug_assertions) {
        return Ok(None);
    }

    let client = reqwest::Client::builder()
        .user_agent(APP_USER_AGENT)
        .use_rustls_tls()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Cannot create HTTP client: {}", e))?;

    let current_version = app.package_info().version.clone();
    let target = current_target();
    let install_id = updater_install_id();
    let current_team_id = match app.try_state::<crate::local_cache::commands::LocalCacheState>() {
        Some(cache_state) => cache_state.current_team_id.read().await.clone(),
        None => None,
    };

    // Check if custom endpoints are configured (from build.config.json)
    let manifest = if has_custom_endpoints() {
        // Mode 1: Fetch from configured endpoints; apply each channel's rollout
        // policy before picking the newest effective manifest.
        fetch_newest_manifest_from_endpoints(
            &client,
            custom_endpoint_list(),
            &install_id,
            current_team_id.as_deref(),
            target,
        )
        .await?
    } else {
        // Mode 2: Fetch from GitHub API (fallback)
        let token = match get_token() {
            Some(t) if !t.is_empty() => t,
            _ => {
                return Err(
                    "Updater token not configured (GitHub mode requires UPDATER_GITHUB_TOKEN)"
                        .to_string(),
                )
            }
        };

        let release = fetch_latest_release(&client, token).await?;
        let manifest_asset = release
            .assets
            .iter()
            .find(|a| a.name == "latest.json")
            .ok_or_else(|| "No latest.json asset found in the latest release".to_string())?;

        let manifest_bytes = download_asset(&client, token, &manifest_asset.url).await?;
        serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("Failed to parse latest.json: {}", e))?
    };

    // Compare versions
    let remote_version = Version::parse(&manifest.version)
        .map_err(|e| format!("Invalid remote version '{}': {}", manifest.version, e))?;

    if remote_version <= current_version {
        return Ok(None); // up to date
    }

    // Find the platform entry
    let platform = manifest
        .platforms
        .get(target)
        .ok_or_else(|| format!("No update available for platform '{}'", target))?;

    // For custom endpoint mode, use the URL directly from manifest
    // For GitHub mode, we need to map to API asset URL
    let download_url = if has_custom_endpoints() {
        // Custom endpoint: use URL as-is (should be direct download URL)
        platform.url.clone()
    } else {
        // GitHub mode: map web URL to API asset URL
        let token = get_token().unwrap();
        let release = fetch_latest_release(&client, token).await?;
        let binary_filename = platform
            .url
            .rsplit('/')
            .next()
            .ok_or_else(|| "Cannot extract filename from download URL".to_string())?;

        let binary_asset = release
            .assets
            .iter()
            .find(|a| a.name == binary_filename)
            .ok_or_else(|| {
                format!(
                    "Binary asset '{}' not found in release assets",
                    binary_filename
                )
            })?;
        binary_asset.url.clone()
    };

    Ok(Some(UpdateInfo {
        version: manifest.version,
        notes: manifest.notes.unwrap_or_default(),
        download_url,
        signature: platform.signature.clone(),
    }))
}

#[tauri::command]
pub async fn download_and_install_update<R: Runtime>(
    app: AppHandle<R>,
    download_url: String,
    signature: String,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Auto-update installation is disabled in development builds".to_string());
    }

    let client = reqwest::Client::builder()
        .user_agent(APP_USER_AGENT)
        .use_rustls_tls()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("Cannot create HTTP client: {}", e))?;

    // 1. Download the binary with progress reporting
    let bytes = if has_custom_endpoints() {
        // Custom endpoint mode: direct HTTP download
        download_file_with_progress(&app, &client, &download_url).await?
    } else {
        // GitHub mode: use GitHub API with token
        let token = match get_token() {
            Some(t) if !t.is_empty() => t,
            _ => return Err("Updater token not configured (GitHub mode)".to_string()),
        };
        download_asset_with_progress(&app, &client, token, &download_url).await?
    };

    // 2. Verify signature
    let pubkey = get_updater_pubkey();
    verify_signature(&bytes, &signature, pubkey)?;

    // 3. Install (extract tar.gz and replace .app bundle). Unpacking a whole
    // app bundle and swapping it on disk is seconds of blocking I/O; inline
    // here it held a runtime worker for the duration.
    tokio::task::spawn_blocking(move || install_update(&bytes, &signature))
        .await
        .map_err(|e| format!("Update install did not finish: {e}"))??;

    Ok(())
}

/// Quit and relaunch the app so an installed update takes effect.
///
/// This deliberately does not use `tauri_plugin_process::relaunch`. That path
/// re-execs the binary from inside the dying process and skips LaunchServices,
/// which after an in-place bundle replacement can leave no visible app at all
/// — the window disappears (or never goes away) and nothing comes back.
/// Instead we hand the relaunch to `open(1)` in a detached shell that outlives
/// this process, then exit through the normal Tauri path so `RunEvent::Exit`
/// still stops amuxd.
#[tauri::command]
pub async fn restart_app<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    relaunch_and_exit(app)
}

#[cfg(target_os = "macos")]
fn relaunch_and_exit<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let bundle = STARTING_BUNDLE_PATH
        .get()
        .cloned()
        .or_else(|| get_app_bundle_path().ok())
        .ok_or_else(|| "Cannot determine .app bundle path to relaunch".to_string())?;

    if !bundle.exists() {
        return Err(format!(
            "App bundle {} no longer exists; cannot relaunch",
            bundle.display()
        ));
    }

    // `sleep 1` gives this process time to tear down amuxd before the new
    // instance starts supervising its own daemon. `-n` forces a new instance
    // instead of reactivating the one that is on its way out.
    let script = format!(
        "sleep 1; exec /usr/bin/open -n {}",
        shell_quote(&bundle.to_string_lossy())
    );
    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(&script)
        .spawn()
        .map_err(|e| format!("Failed to schedule relaunch: {e}"))?;

    log::info!("[updater] relaunch scheduled for {}", bundle.display());
    app.exit(0);
    Ok(())
}

/// Windows applies the update here rather than in `install_update`: the NSIS
/// installer replaces a *stopped* install, so it can only run as the app leaves.
///
/// With nothing staged this is a plain restart — the same thing every other
/// non-macOS platform does.
#[cfg(target_os = "windows")]
fn relaunch_and_exit<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    // `try_state` lives on the `Manager` trait (imported at module top).
    // Read, don't take: a launch that fails (a declined UAC prompt) must leave
    // the staged installer where it is. Taking it up front turned the second
    // click of "Restart Now" into a plain restart that silently skipped the
    // update the user had already downloaded.
    let staged: Option<StagedInstaller> = STAGED_INSTALLER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(staged) = staged else {
        app.request_restart();
        return Ok(());
    };
    let path = staged.path.clone();

    // Re-verify the bytes on disk, not the bytes we downloaded. Everything
    // between staging and here is somebody else's opportunity: this file is
    // about to be launched through `ShellExecuteW`, which raises a UAC prompt
    // in our name, so "we verified it earlier" is not the same claim as "this
    // is what we verified".
    let on_disk = std::fs::read(&path).map_err(|e| {
        format!(
            "The staged installer {} could not be read ({e}); download the update again",
            path.display()
        )
    })?;
    verify_signature(&on_disk, &staged.signature, get_updater_pubkey()).map_err(|e| {
        // Do not launch, and do not keep it around to be launched later.
        let _ = std::fs::remove_dir_all(path.parent().unwrap_or(&path));
        *STAGED_INSTALLER.lock().unwrap_or_else(|e| e.into_inner()) = None;
        format!(
            "The staged installer no longer matches its signature ({e}); download the update again"
        )
    })?;

    // Launch before stopping amuxd, not after: ShellExecuteW reports failure
    // synchronously (a declined UAC prompt, most likely), and on that path the
    // app has to stay usable — killing its daemon first would leave it running
    // against nothing.
    run_windows_installer(&path)?;
    log::info!("[updater] launched {}", path.display());
    *STAGED_INSTALLER.lock().unwrap_or_else(|e| e.into_inner()) = None;

    // Then stop amuxd, before the installer gets as far as copying files.
    // Windows will not overwrite a running binary, and `amuxd.exe` sits in the
    // very directory being replaced — the NSIS template closes the app it knows
    // about, not our sidecar.
    //
    // It has to be the *non-waiting* stop. From here the installer is racing us
    // to `<install dir>\<main binary>.exe`, which Windows refuses to overwrite
    // while this process still maps it, and Tauri's NSIS template gives that
    // barely any slack: it sleeps 500 ms after terminating the app it finds,
    // and skips even that when the process is already gone. "Still exiting" is
    // therefore the one state that breaks the install — the user sees "Error
    // opening file for writing", and Retry clears it because a human click
    // takes longer than the rundown.
    //
    // `shutdown_blocking` puts us squarely in that state: on Windows
    // `signal_child_stop` is a no-op, so it waits out the full child grace,
    // waits again after `start_kill`, and then re-runs
    // `<install dir>\amuxd.exe stop` — launching a binary out of the directory
    // being replaced. The PREINSTALL hook already taskkills the sidecars, so
    // none of that buys anything here. Kill the child and leave.
    if let Some(supervisor) = app.try_state::<crate::commands::amuxd_supervisor::AmuxdSupervisor>()
    {
        supervisor.shutdown_fast_no_wait();
    }

    // `/R` brings the app back once the install finishes, so this exit is the
    // end of our part. Exit through Tauri rather than `process::exit` so the
    // rest of `RunEvent::Exit` still run;
    // `shutdown_fast_no_wait` has already flipped the supervisor's once-only
    // flag, so the handler there will not re-enter the blocking stop.
    app.exit(0);
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn relaunch_and_exit<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    app.request_restart();
    Ok(())
}

/// Single-quote a path for `/bin/sh -c`.
#[cfg(target_os = "macos")]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(all(test, target_os = "macos"))]
mod shell_quote_tests {
    use super::shell_quote;

    #[test]
    fn quotes_plain_path() {
        assert_eq!(
            shell_quote("/Applications/TeamClu.app"),
            "'/Applications/TeamClu.app'"
        );
    }

    #[test]
    fn quotes_path_with_spaces_and_quote() {
        assert_eq!(
            shell_quote("/My Apps/Team's.app"),
            r"'/My Apps/Team'\''s.app'"
        );
    }
}

#[cfg(test)]
mod signature_regression_tests {
    use super::*;

    // Public prehashed test vector from minisign-verify 0.2.5 (MIT, Frank Denis).
    const PUBLIC_KEY: &str = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
    const SIGNATURE: &str = "untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1556193335\tfile:test\ny/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==";

    #[test]
    fn signed_update_accepts_release_signature_encodings() {
        let key = STANDARD.encode(PUBLIC_KEY);
        for signature in [
            SIGNATURE.to_string(),
            SIGNATURE.replace('\n', "\r\n"),
            STANDARD.encode(SIGNATURE),
        ] {
            verify_signature(b"test", &signature, &key).unwrap();
        }
    }

    #[test]
    fn signed_update_rejects_tampered_payload_and_invalid_signature() {
        let key = STANDARD.encode(PUBLIC_KEY);
        assert!(verify_signature(b"Test", SIGNATURE, &key).is_err());
        assert!(verify_signature(b"test", "invalid signature", &key).is_err());
        assert!(verify_signature(b"test", SIGNATURE, "invalid public key").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_updater_rejects_zip_payload_before_staging() {
        assert!(stage_windows_installer(b"PK\x03\x04zip payload").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_updater_extracts_the_signed_archive_format() {
        let output = tempfile::tempdir().unwrap();
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut archive = tar::Builder::new(gzip);
        let mut header = tar::Header::new_gnu();
        header.set_size(3);
        header.set_mode(0o755);
        header.set_cksum();
        archive
            .append_data(&mut header, "TeamClu.app/Contents/MacOS/app", &b"bin"[..])
            .unwrap();
        let bytes = archive.into_inner().unwrap().finish().unwrap();
        extract_updater_archive(&bytes, output.path()).unwrap();
        assert_eq!(
            std::fs::read(output.path().join("TeamClu.app/Contents/MacOS/app")).unwrap(),
            b"bin"
        );
        assert!(find_app_bundle(output.path(), 2).is_some());
    }
}

#[cfg(test)]
mod rollout_tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn sample_manifest(version: &str, target: &str) -> UpdateManifest {
        let mut platforms = HashMap::new();
        platforms.insert(
            target.to_string(),
            PlatformEntry {
                signature: format!("sig-{version}"),
                url: format!("https://teamclaw.ucar.cc/beta/v{version}/installer.exe"),
            },
        );
        UpdateManifest {
            version: version.to_string(),
            notes: Some(format!("TeamClu v{version}")),
            platforms,
        }
    }

    fn sample_policy(status: RolloutStatus, version: &str, percentage: u8) -> RolloutPolicy {
        RolloutPolicy {
            status,
            rollout_id: format!("rollout-v{version}"),
            candidate: sample_manifest(version, "windows-x86_64"),
            percentage,
            allow_device_ids: Vec::new(),
            allow_team_ids: Vec::new(),
        }
    }

    #[test]
    fn rollout_endpoint_derives_sibling_for_oss_and_skips_github() {
        assert_eq!(
            rollout_endpoint_and_channel("https://teamclaw.ucar.cc/beta/latest.json"),
            Some((
                "https://teamclaw.ucar.cc/beta/rollout.json".to_string(),
                "https://teamclaw.ucar.cc/beta".to_string(),
            ))
        );
        assert_eq!(
            rollout_endpoint_and_channel(
                "https://github.com/different-ai-studio/teamclu/releases/latest/download/latest.json"
            ),
            None
        );
        assert_eq!(
            rollout_endpoint_and_channel("https://teamclaw.ucar.cc/beta/other.json"),
            None
        );
    }

    #[test]
    fn rollout_bucket_is_deterministic_and_monotonic() {
        let channel = "https://teamclaw.ucar.cc/beta";
        let device = "cbeb25f1-bbf8-595d-9d0a-7f32278ddb7c";
        let bucket = rollout_bucket(device, channel);
        // Golden vector shared with scripts/oss_rollout.py:
        // SHA-256("cbeb25f1-bbf8-595d-9d0a-7f32278ddb7c:https://teamclaw.ucar.cc/beta")
        // first 8 bytes big-endian % 100 == 97.
        assert_eq!(bucket, 97);
        assert_eq!(bucket, rollout_bucket(device, channel));
        let mut hit_at_10 = Vec::new();
        for idx in 0..200 {
            let id = format!("device-{idx}");
            let b = rollout_bucket(&id, channel);
            if b < 10 {
                hit_at_10.push(id);
            }
        }
        assert!(!hit_at_10.is_empty());
        for id in &hit_at_10 {
            assert!(
                rollout_bucket(id, channel) < 30,
                "device {id} hit at 10% must stay hit at 30%"
            );
        }
    }

    #[test]
    fn resolve_install_id_prefers_existing_file_then_stable_id_then_random() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("updater-install-id");

        let from_stable = resolve_updater_install_id(&file, Some("stable-device-1".into()));
        assert_eq!(from_stable, "stable-device-1");
        assert_eq!(
            std::fs::read_to_string(&file).unwrap().trim(),
            "stable-device-1"
        );

        // Once persisted, existing file wins even if stable device ID changes.
        let reused = resolve_updater_install_id(&file, Some("other-device".into()));
        assert_eq!(reused, "stable-device-1");

        // Without a file or stable device ID, mints and persists a UUID.
        let random_file = dir.path().join("nested").join("updater-install-id");
        let generated = resolve_updater_install_id(&random_file, None);
        assert!(uuid::Uuid::parse_str(&generated).is_ok());
        assert_eq!(
            resolve_updater_install_id(&random_file, None),
            generated,
            "persisted random install ID must be reused"
        );
    }

    #[test]
    fn select_manifest_respects_status_allowlists_and_percentage() {
        let stable = sample_manifest("0.4.1-beta.144", "windows-x86_64");
        let channel = "https://teamclaw.ucar.cc/beta";
        let device = "dev-allow-1";
        let ctx = RolloutContext {
            install_id: device,
            channel,
            team_id: None,
            target: "windows-x86_64",
        };

        // 0% with empty allowlist stays on stable.
        let policy = sample_policy(RolloutStatus::Rolling, "0.4.1-beta.145", 0);
        let picked = select_manifest_for_endpoint(stable.clone(), Some(policy), ctx).unwrap();
        assert_eq!(picked.version, "0.4.1-beta.144");

        // Device allowlist hits even at 0% and before login.
        let mut policy = sample_policy(RolloutStatus::Rolling, "0.4.1-beta.145", 0);
        policy.allow_device_ids = vec!["DEV-ALLOW-1".into()];
        let picked = select_manifest_for_endpoint(stable.clone(), Some(policy), ctx).unwrap();
        assert_eq!(picked.version, "0.4.1-beta.145");

        // Paused / aborted / promoted never hand out candidate even for allowlisted devices.
        for status in [
            RolloutStatus::Paused,
            RolloutStatus::Aborted,
            RolloutStatus::Promoted,
        ] {
            let mut policy = sample_policy(status, "0.4.1-beta.145", 100);
            policy.allow_device_ids = vec![device.into()];
            let picked = select_manifest_for_endpoint(stable.clone(), Some(policy), ctx).unwrap();
            assert_eq!(picked.version, "0.4.1-beta.144");
        }

        // Team allowlist hits only when logged into that team.
        let mut policy = sample_policy(RolloutStatus::Rolling, "0.4.1-beta.145", 0);
        policy.allow_team_ids = vec!["team-alpha".into()];
        let picked_logged_out =
            select_manifest_for_endpoint(stable.clone(), Some(policy.clone()), ctx).unwrap();
        assert_eq!(picked_logged_out.version, "0.4.1-beta.144");

        let ctx_other_team = RolloutContext {
            team_id: Some("team-beta"),
            ..ctx
        };
        let picked_other =
            select_manifest_for_endpoint(stable.clone(), Some(policy.clone()), ctx_other_team)
                .unwrap();
        assert_eq!(picked_other.version, "0.4.1-beta.144");

        let ctx_matching_team = RolloutContext {
            team_id: Some("TEAM-ALPHA"),
            ..ctx
        };
        let picked_team =
            select_manifest_for_endpoint(stable.clone(), Some(policy), ctx_matching_team).unwrap();
        assert_eq!(picked_team.version, "0.4.1-beta.145");

        // Percentage > 100 fails closed to stable.
        let invalid = sample_policy(RolloutStatus::Rolling, "0.4.1-beta.145", 101);
        let picked_invalid =
            select_manifest_for_endpoint(stable.clone(), Some(invalid), ctx).unwrap();
        assert_eq!(picked_invalid.version, "0.4.1-beta.144");

        // Candidate older than or equal to stable falls back to stable.
        let stale = sample_policy(RolloutStatus::Rolling, "0.4.1-beta.143", 100);
        let picked_stale = select_manifest_for_endpoint(stable.clone(), Some(stale), ctx).unwrap();
        assert_eq!(picked_stale.version, "0.4.1-beta.144");

        // Candidate missing current platform falls back to stable.
        let ctx_mac = RolloutContext {
            target: "darwin-aarch64",
            ..ctx
        };
        let stable_mac = sample_manifest("0.4.1-beta.144", "darwin-aarch64");
        let win_only = sample_policy(RolloutStatus::Rolling, "0.4.1-beta.145", 100);
        let picked_mac = select_manifest_for_endpoint(stable_mac, Some(win_only), ctx_mac).unwrap();
        assert_eq!(picked_mac.version, "0.4.1-beta.144");
    }

    #[tokio::test]
    async fn fetch_endpoints_falls_back_to_stable_when_rollout_missing_or_corrupt() {
        let server = MockServer::start().await;
        let stable_json = serde_json::json!({
            "version": "0.4.1-beta.144",
            "notes": "Stable",
            "platforms": {
                "windows-x86_64": {
                    "signature": "sig-stable",
                    "url": "https://teamclaw.ucar.cc/beta/v0.4.1-beta.144/setup.exe"
                }
            }
        });
        Mock::given(method("GET"))
            .and(path("/beta/latest.json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(&stable_json))
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        let endpoint = format!("{}/beta/latest.json", server.uri());

        // Missing rollout.json (404) -> stable.
        let manifest = fetch_newest_manifest_from_endpoints(
            &client,
            [endpoint.as_str()],
            "dev-1",
            None,
            "windows-x86_64",
        )
        .await
        .unwrap();
        assert_eq!(manifest.version, "0.4.1-beta.144");

        // Corrupt rollout.json -> stable.
        Mock::given(method("GET"))
            .and(path("/beta/rollout.json"))
            .respond_with(ResponseTemplate::new(200).set_body_string("{not json"))
            .mount(&server)
            .await;
        let manifest = fetch_newest_manifest_from_endpoints(
            &client,
            [endpoint.as_str()],
            "dev-1",
            None,
            "windows-x86_64",
        )
        .await
        .unwrap();
        assert_eq!(manifest.version, "0.4.1-beta.144");
    }

    #[tokio::test]
    async fn fetch_endpoints_serves_rollout_candidate_only_to_eligible_clients() {
        let server = MockServer::start().await;
        let stable_json = serde_json::json!({
            "version": "0.4.1-beta.144",
            "notes": "Stable",
            "platforms": {
                "windows-x86_64": {
                    "signature": "sig-stable",
                    "url": "https://teamclaw.ucar.cc/beta/v0.4.1-beta.144/setup.exe"
                }
            }
        });
        let rollout_json = serde_json::json!({
            "status": "rolling",
            "rollout_id": "20261229-beta145",
            "percentage": 0,
            "allow_device_ids": ["canary-device"],
            "allow_team_ids": ["canary-team"],
            "candidate": {
                "version": "0.4.1-beta.145",
                "notes": "Canary",
                "platforms": {
                    "windows-x86_64": {
                        "signature": "sig-canary",
                        "url": "https://teamclaw.ucar.cc/beta/v0.4.1-beta.145/setup.exe"
                    }
                }
            }
        });
        Mock::given(method("GET"))
            .and(path("/beta/latest.json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(&stable_json))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/beta/rollout.json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(&rollout_json))
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        let endpoint = format!("{}/beta/latest.json", server.uri());

        let ineligible = fetch_newest_manifest_from_endpoints(
            &client,
            [endpoint.as_str()],
            "other-device",
            Some("other-team"),
            "windows-x86_64",
        )
        .await
        .unwrap();
        assert_eq!(ineligible.version, "0.4.1-beta.144");

        let by_device = fetch_newest_manifest_from_endpoints(
            &client,
            [endpoint.as_str()],
            "canary-device",
            None,
            "windows-x86_64",
        )
        .await
        .unwrap();
        assert_eq!(by_device.version, "0.4.1-beta.145");

        let by_team = fetch_newest_manifest_from_endpoints(
            &client,
            [endpoint.as_str()],
            "other-device",
            Some("canary-team"),
            "windows-x86_64",
        )
        .await
        .unwrap();
        assert_eq!(by_team.version, "0.4.1-beta.145");
    }
}
