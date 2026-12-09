//! The personal secret blob: the encrypted, machine-global store the values
//! actually live in, and its one-way migration from the legacy plaintext file.
//!
//! Nothing here is per-workspace. The old per-workspace migration marker (a key
//! in each workspace's `teamclu.json`) is gone with the desktop's workspace
//! concept: the legacy file is machine-global, so "migrated" is a fact about the
//! machine, and an existing encrypted store already means it happened.

use crate::commands::local_secret_store;

/// Disk-based path for the legacy plaintext env blob written by older versions.
/// Read-only now (kept as a one-time migration source); never written.
fn env_blob_fallback_path() -> std::path::PathBuf {
    crate::commands::brand_home_dir().join("env-blob.json")
}

/// Read the env blob from the disk fallback file.
fn read_env_blob_from_disk() -> Option<serde_json::Map<String, serde_json::Value>> {
    let path = env_blob_fallback_path();
    let content = std::fs::read_to_string(&path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&content).ok()?;
    match val {
        serde_json::Value::Object(map) => Some(map),
        _ => None,
    }
}

fn personal_secret_store_paths() -> Result<local_secret_store::SecretStorePaths, String> {
    local_secret_store::SecretStorePaths::for_home_dir()
}

/// Read the legacy plaintext env blob from the disk fallback file, if present.
///
/// The macOS/Windows keychain is no longer read — the disk fallback
/// (`~/.<app>/env-blob.json`, written by older versions) is the only remaining
/// legacy migration source.
pub(crate) fn read_legacy_disk_blob(
) -> Result<Option<serde_json::Map<String, serde_json::Value>>, String> {
    if let Some(disk_blob) = read_env_blob_from_disk() {
        if !disk_blob.is_empty() {
            log::info!(
                "[EnvVars] Restored {} entries from legacy disk fallback",
                disk_blob.len()
            );
            return Ok(Some(disk_blob));
        }
    }
    Ok(None)
}

/// Read the store at `paths`; when it does not exist yet, create it from what
/// `legacy_reader` returns.
pub(crate) fn read_personal_secret_blob_with_reader<F>(
    paths: &local_secret_store::SecretStorePaths,
    legacy_reader: F,
) -> Result<serde_json::Map<String, serde_json::Value>, String>
where
    F: Fn() -> Result<Option<serde_json::Map<String, serde_json::Value>>, String>,
{
    if !paths.blob_path.exists() {
        return local_secret_store::read_or_migrate_secret_blob(paths, legacy_reader);
    }
    local_secret_store::read_secret_blob(paths)
}

/// Read the entire env var blob from the local encrypted personal secret store.
/// On first read, migrate legacy plaintext disk-blob data if present.
pub(crate) fn read_env_blob() -> Result<serde_json::Map<String, serde_json::Value>, String> {
    let paths = personal_secret_store_paths()?;
    read_personal_secret_blob_with_reader(&paths, read_legacy_disk_blob)
}

/// Write the entire env var blob to the local encrypted personal secret store.
pub(crate) fn write_env_blob(
    map: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let paths = personal_secret_store_paths()?;
    local_secret_store::write_secret_blob(&paths, map)
}
