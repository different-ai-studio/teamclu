//! Shared secrets — team env vars, encrypted with the team key.
//!
//! Writes are routed through `env_catalog_set` / `env_catalog_delete`; this module
//! owns encryption and the in-memory cache.
//!
//! # Storage
//!
//! Values live in the Cloud API (`/v1/teams/:id/env-secrets`). The legacy
//! `<team_dir>/_secrets/*.enc.json` files are not read here any more: finding
//! them meant resolving a team folder through a workspace (`<ws>/teamclu-team`,
//! `<ws>/.teamclu/teamclu.json`), and the desktop no longer owns workspaces —
//! the daemon does, and it still folds those files into what agents see.
//! See `docs/architecture/team-mcp-and-env-cloud.md`.
//!
//! Encryption still happens here, on this machine, with the team key. The
//! server stores an opaque `{v, nonce, ciphertext}` envelope and cannot read
//! it. The key is the team secret saved in this machine's personal secret
//! store (`_team_secret.<team_id>`, see `team_secret_store`).

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter};

use super::shared_secrets_crypto::{
    decrypt_secret_for_team, derive_key, encrypt_secret, EncryptedEnvelope, SecretEntry,
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

pub struct SharedSecretsState {
    pub secrets: Mutex<HashMap<String, SecretEntry>>,
    pub derived_key: Mutex<Option<[u8; 32]>>,
    /// Raw team secret hex — needed so reads can fall back to the pre-rename
    /// HKDF salt via [`decrypt_secret_for_team`]. Encrypt still uses
    /// [`derived_key`] (current salt only).
    pub team_secret: Mutex<Option<String>>,
}

impl Default for SharedSecretsState {
    fn default() -> Self {
        Self {
            secrets: Mutex::new(HashMap::new()),
            derived_key: Mutex::new(None),
            team_secret: Mutex::new(None),
        }
    }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/// Validate that `key_id` is lowercase alphanumeric + underscores, 1–64 chars.
pub fn validate_key_id(key_id: &str) -> Result<(), String> {
    if key_id.is_empty() || key_id.len() > 64 {
        return Err(format!(
            "key_id must be 1–64 characters, got {}",
            key_id.len()
        ));
    }
    if !key_id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        return Err(format!(
            "key_id '{}' must contain only lowercase letters, digits, or underscores",
            key_id
        ));
    }
    Ok(())
}

/// Name of the legacy per-team secrets folder. Only diagnostics mention it now.
pub const SECRETS_DIR: &str = "_secrets";

/// Resolve (and cache) the team encryption key from this machine's personal
/// secret store (`_team_secret.<team_id>`).
fn ensure_derived_key(state: &SharedSecretsState, team_id: &str) -> Result<[u8; 32], String> {
    let env_secret = super::team_secret_store::load_team_secret(team_id)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            "Missing team encryption key (not initialized). Configure it under Settings → Daemon → General, then try again.".to_string()
        })?;
    let derived_key = derive_key(&env_secret)?;
    {
        let mut dk = state
            .derived_key
            .lock()
            .map_err(|e| format!("ensure_derived_key: lock derived_key: {e}"))?;
        *dk = Some(derived_key);
    }
    {
        let mut ts = state
            .team_secret
            .lock()
            .map_err(|e| format!("ensure_derived_key: lock team_secret: {e}"))?;
        *ts = Some(env_secret);
    }
    Ok(derived_key)
}

/// The Cloud API client for team-secret calls, or `None` when there is no
/// signed-in session to authenticate with.
///
/// `cloud_api_url` is the renderer's *effective* endpoint
/// (`getEffectiveServerConfigSync().cloudApiUrl`), which honours a runtime
/// server switch. It has to be threaded through rather than read from the build
/// config, because the endpoint and the bearer are a matched pair: the token was
/// minted by whichever server the renderer is pointed at, so sending it to the
/// compiled-in host is a guaranteed 401 the moment the two differ.
///
/// This is the same contract `team_share/join.rs` and friends already follow —
/// see `resolve_runtime_fc_endpoint`, whose whole purpose is that runtime server
/// selection lives in the renderer. Falling back to the build config keeps
/// callers that predate the parameter working unchanged.
fn fc_client_for(
    access_token: Option<&str>,
    cloud_api_url: Option<&str>,
) -> Option<super::oss_sync::fc_client::FcClient> {
    let token = access_token.map(str::trim).filter(|t| !t.is_empty())?;
    let endpoint = match cloud_api_url.map(str::trim).filter(|u| !u.is_empty()) {
        Some(url) => super::oss_sync::resolve_runtime_fc_endpoint(url).ok()?,
        None => super::oss_sync::get_fc_endpoint(),
    };
    Some(super::oss_sync::fc_client::FcClient::new(
        endpoint,
        token.to_string(),
    ))
}

// ---------------------------------------------------------------------------
// Internal write helpers (used by env_catalog commands)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_team_env_secret(
    app_handle: &AppHandle,
    state: &SharedSecretsState,
    key_id: String,
    value: String,
    description: String,
    category: String,
    node_id: String,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<(), String> {
    validate_key_id(&key_id)?;

    let team_id = team_id
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| "teamId is required for team env vars".to_string())?;

    let derived_key = ensure_derived_key(state, &team_id)?;

    let created_by = {
        let secrets = state
            .secrets
            .lock()
            .map_err(|e| format!("set_team_env_secret: lock secrets: {e}"))?;
        secrets
            .get(&key_id)
            .map(|e| e.created_by.clone())
            .unwrap_or_else(|| node_id.clone())
    };

    let now = chrono::Utc::now().to_rfc3339();
    let entry = SecretEntry {
        key_id: key_id.clone(),
        key: value,
        description,
        category,
        created_by,
        updated_by: node_id,
        updated_at: now,
    };

    let envelope = encrypt_secret(&entry, &derived_key)?;

    // Ciphertext only past this point — the plaintext never leaves the process.
    let client =
        fc_client_for(access_token.as_deref(), cloud_api_url.as_deref()).ok_or_else(|| {
            "Not signed in — team env vars are stored in the team's cloud account".to_string()
        })?;
    let body = serde_json::json!({ "envelope": envelope });
    client
        .put_json(
            &format!("/v1/teams/{}/env-secrets/{}", team_id, key_id),
            &body,
        )
        .await
        .map_err(|e| format!("Failed to save team env var: {e}"))?;

    // Only mirror into the cache once the write is durable, so a failed request
    // cannot leave this machine believing a value it never stored.
    {
        let mut secrets = state
            .secrets
            .lock()
            .map_err(|e| format!("set_team_env_secret: lock secrets: {e}"))?;
        secrets.insert(key_id.clone(), entry);
    }

    app_handle.emit("secrets-changed", ()).ok();
    // Best-effort: kick the daemon cache so the new value is injectable without
    // waiting for the 300s background tick. A failure here must not undo the
    // durable Cloud API write — the tick will catch up.
    notify_daemon_team_cloud_reconcile(&team_id).await;
    log::info!("shared_secrets: set secret '{}'", key_id);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn delete_team_env_secret(
    app_handle: &AppHandle,
    state: &SharedSecretsState,
    key_id: String,
    node_id: String,
    role: String,
    team_id: Option<String>,
    access_token: Option<String>,
    cloud_api_url: Option<String>,
) -> Result<(), String> {
    validate_key_id(&key_id)?;

    let team_id = team_id
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| "teamId is required for team env vars".to_string())?;

    // A local pre-check purely so the common case fails fast with a sentence a
    // person can act on. It is NOT the security boundary — RLS decides, and it
    // sees the real actor rather than this machine's node id. Note the cache can
    // be empty (nothing loaded yet), in which case this simply defers to the
    // server, which is the correct outcome either way.
    {
        let secrets = state
            .secrets
            .lock()
            .map_err(|e| format!("delete_team_env_secret: lock secrets: {e}"))?;
        if let Some(entry) = secrets.get(&key_id) {
            let is_owner = role == "owner";
            let is_creator = entry.created_by == node_id;
            if !is_owner && !is_creator {
                return Err(
                    "Permission denied: only the team owner or the secret creator can delete this secret"
                        .to_string(),
                );
            }
        }
    }

    let client =
        fc_client_for(access_token.as_deref(), cloud_api_url.as_deref()).ok_or_else(|| {
            "Not signed in — team env vars are stored in the team's cloud account".to_string()
        })?;
    client
        .delete_json(&format!("/v1/teams/{}/env-secrets/{}", team_id, key_id))
        .await
        .map_err(|e| format!("Failed to delete team env var: {e}"))?;

    {
        let mut secrets = state
            .secrets
            .lock()
            .map_err(|e| format!("delete_team_env_secret: lock secrets: {e}"))?;
        secrets.remove(&key_id);
    }

    app_handle.emit("secrets-changed", ()).ok();
    notify_daemon_team_cloud_reconcile(&team_id).await;
    log::info!("shared_secrets: deleted secret '{}'", key_id);
    Ok(())
}

async fn notify_daemon_team_cloud_reconcile(team_id: &str) {
    if let Err(e) = super::team_sync_proxy::daemon_team_cloud_reconcile(team_id).await {
        log::warn!(
            "shared_secrets: daemon cloud-config reconcile failed (will retry on tick): {e}"
        );
    }
}

/// Pull team env from the Cloud API into the in-memory cache.
///
/// A fetch failure leaves the cache alone rather than clearing it. An empty map
/// and "we could not ask" are different facts, and conflating them would blank
/// the user's team env whenever the network hiccups.
pub(crate) async fn refresh_team_secrets_from_cloud(
    state: &SharedSecretsState,
    team_id: Option<&str>,
    access_token: Option<&str>,
    cloud_api_url: Option<&str>,
) -> Result<Vec<String>, String> {
    let Some(team_id) = team_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return Ok(Vec::new());
    };
    let _derived_key = ensure_derived_key(state, team_id)?;
    let team_secret = {
        let ts = state
            .team_secret
            .lock()
            .map_err(|e| format!("refresh_team_secrets_from_cloud: lock team_secret: {e}"))?;
        ts.clone()
            .ok_or_else(|| "refresh_team_secrets_from_cloud: team_secret not set".to_string())?
    };
    let Some(client) = fc_client_for(access_token, cloud_api_url) else {
        return Ok(Vec::new());
    };

    let resp = client
        .get_json(&format!("/v1/teams/{}/env-secrets", team_id))
        .await
        .map_err(|e| format!("Failed to load team env vars: {e}"))?;

    let items = resp
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut fetched: HashMap<String, SecretEntry> = HashMap::new();
    // Key ids whose envelope did not open. Kept rather than dropped: a key the
    // user configured but this machine cannot read is a state they need to SEE
    // — silently omitting it looks identical to "never configured", which is
    // how someone ends up retyping a secret they already have.
    let mut undecryptable: Vec<String> = Vec::new();
    for item in items {
        let Some(key_id) = item.get("keyId").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(envelope) = item.get("envelope") else {
            continue;
        };
        let envelope: EncryptedEnvelope = match serde_json::from_value(envelope.clone()) {
            Ok(e) => e,
            Err(e) => {
                log::warn!("shared_secrets: bad envelope for '{key_id}': {e}");
                undecryptable.push(key_id.to_string());
                continue;
            }
        };
        // Undecryptable rows are skipped, not fatal: a key rotation would
        // otherwise make the whole list unreadable instead of just its stale part.
        match decrypt_secret_for_team(&envelope, &team_secret) {
            Ok(entry) => {
                fetched.insert(key_id.to_string(), entry);
            }
            Err(e) => {
                log::warn!("shared_secrets: cannot decrypt '{key_id}': {e}");
                undecryptable.push(key_id.to_string());
            }
        }
    }

    {
        let mut secrets = state
            .secrets
            .lock()
            .map_err(|e| format!("refresh_team_secrets_from_cloud: lock secrets: {e}"))?;
        for (key, entry) in fetched {
            secrets.insert(key, entry);
        }
    }
    Ok(undecryptable)
}

/// Refresh from the Cloud API and return the team entries as catalog listings.
///
/// This is the team list the settings UI shows.
pub(crate) async fn team_listings_from_cloud(
    state: &SharedSecretsState,
    team_id: Option<&str>,
    access_token: Option<&str>,
    cloud_api_url: Option<&str>,
) -> Result<Vec<teamclu_runtime_env::env_catalog::TeamEnvListing>, String> {
    let undecryptable =
        refresh_team_secrets_from_cloud(state, team_id, access_token, cloud_api_url).await?;

    let secrets = state
        .secrets
        .lock()
        .map_err(|e| format!("team_listings_from_cloud: lock secrets: {e}"))?;
    let mut out: Vec<_> = secrets
        .values()
        .map(|e| teamclu_runtime_env::env_catalog::TeamEnvListing {
            key_id: e.key_id.clone(),
            description: e.description.clone(),
            category: e.category.clone(),
            created_by: e.created_by.clone(),
            updated_by: e.updated_by.clone(),
            updated_at: e.updated_at.clone(),
            // Everything here came back from `decrypt_secret_for_team`, so by construction
            // it decrypted.
            decrypted: true,
            key_mismatch: false,
        })
        .collect();

    // Rows the team key would not open still get listed, flagged. The UI shows
    // them as "cannot decrypt" instead of hiding them, which is the difference
    // between "your key is wrong" and "this key does not exist".
    //
    // key_mismatch is true rather than false: reaching this point required a
    // derived team key, so a local secret WAS available — it just did not match.
    // The "no local key at all" case fails earlier, in ensure_derived_key.
    // Drop any readable row for a key that also failed to decrypt. The two
    // sources are independent — one walks the decrypted map, the other the
    // failures — so a key whose blob stopped decrypting while a stale plaintext
    // lingered in the map was emitted twice, once readable and once Locked,
    // with the readable row serving a value the blob can no longer produce.
    out.retain(|row| !undecryptable.contains(&row.key_id));

    for key_id in undecryptable {
        out.push(teamclu_runtime_env::env_catalog::TeamEnvListing {
            key_id,
            description: String::new(),
            category: String::new(),
            created_by: String::new(),
            updated_by: String::new(),
            updated_at: String::new(),
            decrypted: false,
            key_mismatch: true,
        });
    }
    out.sort_by(|a, b| a.key_id.cmp(&b.key_id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The endpoint must follow the renderer, not the compiled-in default: the
    /// bearer is minted by whichever server the renderer is pointed at.
    #[test]
    fn fc_client_endpoint_follows_the_renderer_when_supplied() {
        let client = fc_client_for(Some("tok"), Some("http://localhost:9000"))
            .expect("a token is all that is required");
        assert_eq!(client.base_url, "http://localhost:9000");

        // Trailing slashes are normalised so paths do not end up doubled.
        let client = fc_client_for(Some("tok"), Some("http://localhost:9000/")).unwrap();
        assert_eq!(client.base_url, "http://localhost:9000");
    }

    #[test]
    fn fc_client_requires_a_token_and_rejects_a_bad_url() {
        assert!(fc_client_for(None, Some("http://localhost:9000")).is_none());
        assert!(fc_client_for(Some("   "), Some("http://localhost:9000")).is_none());
        // A malformed override must not silently fall back to the build config —
        // that would resurrect exactly the token/endpoint mismatch this avoids.
        assert!(fc_client_for(Some("tok"), Some("not a url")).is_none());
    }
}
