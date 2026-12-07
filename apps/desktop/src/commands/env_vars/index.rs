//! The personal env index: the key/description/category list the settings UI
//! renders. Values never live here — see `blob` for the secrets.

use serde::{Deserialize, Serialize};

/// A single environment variable entry (key + description, no value).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvVarEntry {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>, // "system" | None
}

// ─── Internal helpers ───────────────────────────────────────────────────

pub(crate) fn env_keys_match(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

pub(crate) fn case_variant_keys_in_blob(
    blob: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Vec<String> {
    blob.keys()
        .filter(|k| env_keys_match(k, key))
        .filter(|k| !teamclu_runtime_env::is_internal_personal_blob_key(k))
        .cloned()
        .collect()
}

// ── Personal env index ──────────────────────────────────────────────────────
//
// The index (key + description + category) is machine-global, next to the
// encrypted blob it describes: `~/.{brand}/secrets/env-index.json`. It used to be
// an `envVars` array inside every workspace's meta config. The desktop no longer
// reads workspace files for it; a leftover workspace copy is the daemon's to fold
// in (`teamclu_runtime_env::env_catalog`), and the keys themselves come back
// from the blob (`derive_personal_env_index_from_blob`).

fn brand() -> &'static str {
    crate::commands::APP_SHORT_NAME
}

fn to_index_entries(entries: Vec<EnvVarEntry>) -> Vec<teamclu_runtime_env::PersonalEnvIndexEntry> {
    entries
        .into_iter()
        .map(|e| teamclu_runtime_env::PersonalEnvIndexEntry {
            key: e.key,
            description: e.description,
            category: e.category,
        })
        .collect()
}

fn from_index_entries(
    entries: Vec<teamclu_runtime_env::PersonalEnvIndexEntry>,
) -> Vec<EnvVarEntry> {
    entries
        .into_iter()
        .map(|e| EnvVarEntry {
            key: e.key,
            description: e.description,
            category: e.category,
        })
        .collect()
}

/// The machine-level personal env index.
pub(crate) fn read_env_index() -> Vec<EnvVarEntry> {
    from_index_entries(teamclu_runtime_env::read_personal_env_index_for_brand(
        brand(),
    ))
}

/// Persist the machine-level personal env index.
pub(crate) fn write_env_index(entries: &[EnvVarEntry]) -> Result<(), String> {
    teamclu_runtime_env::write_personal_env_index_for_brand(
        brand(),
        &to_index_entries(entries.to_vec()),
    )
    .map_err(|e| format!("Failed to write personal env index: {e}"))
}
