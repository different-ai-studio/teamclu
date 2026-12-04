//! The Tauri commands the settings UI calls: read, reveal, set and delete
//! an environment variable.
//!
//! None of these is per-workspace. Personal values and their index are
//! machine-global (`~/.{brand}/secrets`); team values live in the Cloud API.
//! They used to resolve "the current workspace" through the window registry
//! only to read a legacy `envVars` copy out of its `teamclu.json` — the desktop
//! no longer owns workspaces, and a `workspacePath` argument is now ignored.

use super::blob::read_env_blob;
use super::blob::write_env_blob;
use super::index::case_variant_keys_in_blob;
use super::index::env_keys_match;
use super::index::read_env_index;
use super::index::write_env_index;
use super::index::EnvVarEntry;
use tauri::{AppHandle, State};

/// Serialises every personal env-var write in this process.
///
/// Set and delete each read the whole encrypted blob, change one key and write
/// it back, then do the same to the index. The MCP sidecar runs each request
/// on its own task, so an agent setting two variables in one turn issued two
/// overlapping writes: both reported ok and the later write dropped the
/// earlier key.
static PERSONAL_ENV_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// ─── Tauri Commands ─────────────────────────────────────────────────────

/// Internal: write env var to the encrypted blob and the personal index.
/// Shared between the Tauri command and `introspect_api` (HTTP path).
pub(crate) async fn env_var_set(
    key: String,
    value: String,
    description: Option<String>,
) -> Result<(), String> {
    let _write = PERSONAL_ENV_WRITE.lock().await;
    let key_clone = key.clone();
    let value_clone = value.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let mut blob = read_env_blob()?;
        for variant in case_variant_keys_in_blob(&blob, &key_clone) {
            blob.remove(&variant);
        }
        blob.insert(key_clone, serde_json::Value::String(value_clone));
        write_env_blob(&blob)
    })
    .await
    .map_err(|e| e.to_string())??;

    let mut entries = read_env_index();

    entries.retain(|e| !env_keys_match(&e.key, &key));
    entries.push(EnvVarEntry {
        key,
        description,
        category: None,
    });

    write_env_index(&entries)
}

/// What `env_var_get` hands the webview in place of a stored value.
pub(crate) const ENV_VAR_MASKED: &str = "••••••••";

/// Read one value from the local encrypted store, or `Err` when the key is
/// absent. Shared by the masked and the explicit-reveal command.
async fn read_env_value(key: &str) -> Result<String, String> {
    let blob = tokio::task::spawn_blocking(read_env_blob)
        .await
        .map_err(|e| e.to_string())??;
    blob.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("Key '{}' not found", key))
}

/// Tell the webview whether a value exists for `key`, without the value.
///
/// Returns [`ENV_VAR_MASKED`] when the key is set and `Err` when it is not, so
/// callers that only test presence keep working. The plaintext used to come
/// back from here (SEC-8); the origin that renders agent output is not the one
/// that should hold decrypted credentials by default. Plaintext is a separate,
/// explicit step: [`env_var_reveal`].
#[tauri::command]
pub async fn env_var_get(key: String) -> Result<String, String> {
    read_env_value(&key).await?;
    Ok(ENV_VAR_MASKED.to_string())
}

/// Plaintext for one key, on an explicit user action (the reveal / copy button
/// in settings). Separate from [`env_var_get`] so a caller that only needs
/// presence never receives the secret, and logged so a reveal leaves a trace.
#[tauri::command]
pub async fn env_var_reveal(key: String) -> Result<String, String> {
    let value = read_env_value(&key).await?;
    log::info!("[EnvVars] value revealed to the webview: {}", key);
    Ok(value)
}

/// Internal: delete env var from the blob and the personal index.
/// Shared between the Tauri command and `introspect_api` (HTTP path).
pub(crate) async fn env_var_delete(key: String) -> Result<(), String> {
    let _write = PERSONAL_ENV_WRITE.lock().await;
    let mut entries = read_env_index();

    if let Some(entry) = entries.iter().find(|e| env_keys_match(&e.key, &key)) {
        match entry.category.as_deref() {
            Some("system") | Some("system-shared") => {
                return Err(format!("System variable '{}' cannot be deleted", entry.key));
            }
            _ => {}
        }
    }

    let key_for_blob = key.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let mut blob = read_env_blob()?;
        for variant in case_variant_keys_in_blob(&blob, &key_for_blob) {
            blob.remove(&variant);
        }
        write_env_blob(&blob)
    })
    .await
    .map_err(|e| e.to_string())??;

    entries.retain(|e| !env_keys_match(&e.key, &key));
    write_env_index(&entries)
}

/// The personal half of the catalog: the machine index, with every user key
/// the blob holds (the blob is authoritative for which keys exist).
pub(super) fn personal_listings() -> Vec<teamclu_runtime_env::env_catalog::PersonalEnvListing> {
    use teamclu_runtime_env::env_catalog::PersonalEnvListing;
    let mut by_lower: std::collections::HashMap<String, PersonalEnvListing> = read_env_index()
        .into_iter()
        .map(|e| {
            (
                e.key.to_ascii_lowercase(),
                PersonalEnvListing {
                    key: e.key,
                    description: e.description,
                    category: e.category,
                },
            )
        })
        .collect();
    match read_env_blob() {
        Ok(blob) => {
            for (key, value) in blob {
                if !value.is_string() || teamclu_runtime_env::is_internal_personal_blob_key(&key) {
                    continue;
                }
                by_lower
                    .entry(key.to_ascii_lowercase())
                    .and_modify(|existing| existing.key = key.clone())
                    .or_insert(PersonalEnvListing {
                        key,
                        description: None,
                        category: None,
                    });
            }
        }
        Err(e) => log::warn!("env_catalog_list: personal secret store unreadable: {e}"),
    }
    let mut out: Vec<_> = by_lower.into_values().collect();
    out.sort_by(|a, b| a.key.cmp(&b.key));
    out
}

/// Unified env catalog: personal keys from the machine store plus the team's
/// env from the Cloud API.
#[tauri::command]
pub async fn env_catalog_list(
    shared_secrets: State<'_, crate::commands::shared_secrets::SharedSecretsState>,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<teamclu_runtime_env::env_catalog::EnvCatalog, String> {
    let team_id = team_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let personal = tokio::task::spawn_blocking(personal_listings)
        .await
        .map_err(|e| e.to_string())?;

    // Failures are logged, not surfaced: personal vars are already loaded and
    // are worth returning on their own.
    let team = match crate::commands::shared_secrets::team_listings_from_cloud(
        &shared_secrets,
        team_id,
        access_token.as_deref(),
        cloud_api_url.as_deref(),
    )
    .await
    {
        Ok(cloud) => cloud,
        Err(e) => {
            log::warn!("env_catalog_list: cloud team env unavailable: {e}");
            Vec::new()
        }
    };

    Ok(teamclu_runtime_env::env_catalog::EnvCatalog { personal, team })
}

fn parse_env_scope(scope: &str) -> Result<&'static str, String> {
    match scope {
        "personal" => Ok("personal"),
        "team" => Ok("team"),
        other => Err(format!(
            "Invalid scope '{other}'. Expected 'personal' or 'team'."
        )),
    }
}

/// Unified write entry point for personal and team env vars.
pub(crate) async fn env_catalog_set_scoped(
    app_handle: &AppHandle,
    shared_secrets: &crate::commands::shared_secrets::SharedSecretsState,
    scope: &str,
    key: String,
    value: String,
    description: Option<String>,
    category: Option<String>,
    node_id: Option<String>,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<(), String> {
    match parse_env_scope(scope)? {
        "personal" => env_var_set(key, value, description).await,
        "team" => {
            let node_id = node_id
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| "nodeId is required for team env vars".to_string())?;
            crate::commands::shared_secrets::set_team_env_secret(
                app_handle,
                shared_secrets,
                key,
                value,
                description.unwrap_or_default(),
                category.unwrap_or_else(|| "custom".to_string()),
                node_id,
                team_id,
                access_token,
                cloud_api_url,
            )
            .await
        }
        _ => unreachable!(),
    }
}

/// Unified delete entry point for personal and team env vars.
pub(crate) async fn env_catalog_delete_scoped(
    app_handle: &AppHandle,
    shared_secrets: &crate::commands::shared_secrets::SharedSecretsState,
    scope: &str,
    key: String,
    node_id: Option<String>,
    role: Option<String>,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<(), String> {
    match parse_env_scope(scope)? {
        "personal" => env_var_delete(key).await,
        "team" => {
            let node_id = node_id
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| "nodeId is required for team env vars".to_string())?;
            crate::commands::shared_secrets::delete_team_env_secret(
                app_handle,
                shared_secrets,
                key,
                node_id,
                role.unwrap_or_default(),
                team_id,
                access_token,
                cloud_api_url,
            )
            .await
        }
        _ => unreachable!(),
    }
}

/// Create or update a personal or team environment variable.
#[tauri::command]
pub async fn env_catalog_set(
    app_handle: AppHandle,
    shared_secrets: State<'_, crate::commands::shared_secrets::SharedSecretsState>,
    scope: String,
    key: String,
    value: String,
    description: Option<String>,
    category: Option<String>,
    node_id: Option<String>,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<(), String> {
    env_catalog_set_scoped(
        &app_handle,
        &shared_secrets,
        &scope,
        key,
        value,
        description,
        category,
        node_id,
        team_id,
        access_token,
        cloud_api_url,
    )
    .await
}

/// Delete a personal or team environment variable.
#[tauri::command]
pub async fn env_catalog_delete(
    app_handle: AppHandle,
    shared_secrets: State<'_, crate::commands::shared_secrets::SharedSecretsState>,
    scope: String,
    key: String,
    node_id: Option<String>,
    role: Option<String>,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<(), String> {
    env_catalog_delete_scoped(
        &app_handle,
        &shared_secrets,
        &scope,
        key,
        node_id,
        role,
        team_id,
        access_token,
        cloud_api_url,
    )
    .await
}
