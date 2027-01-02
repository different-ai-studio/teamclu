//! Reconciles partner-managed `org_required` capability packs inside `amuxd`.
//!
//! Design: `docs/specs/2027-01-01-partner-capability-packs-design.md` (§4.4, §7.1).
//!
//! Running this reconciler inside `amuxd` (sibling to `TeamSkillReconciler`)
//! guarantees that BOTH personal desktop `amuxd` and headless shared `amuxd`
//! automatically install, upgrade, and roll back locked partner CLI connectors
//! without requiring any user click.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Mutex as AsyncMutex;

use crate::backend::{Backend, TeamCapabilityPackRow};
use crate::config::global_team_store::global_team_cloud_dir;
use crate::tools_install;

/// How often partner capability packs are re-checked on the background timer.
pub const TEAM_CAPABILITY_PACKS_TTL: Duration = Duration::from_secs(600);

const CONNECTOR_ENV_FILE: &str = "connector-runtime-env.json";

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamCapabilityPackReconcileOutcome {
    pub reconciled_connectors: usize,
    pub upgraded_connectors: usize,
    pub failed_connectors: usize,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedConnectorRuntimeEnv {
    #[serde(default)]
    runtime_env: HashMap<String, String>,
    #[serde(default)]
    connector_keys: Vec<String>,
}

/// `~/.amuxd/teams/<team_id>/cloud/connector-runtime-env.json`.
pub fn team_connector_env_path(team_id: &str) -> PathBuf {
    global_team_cloud_dir(team_id).join(CONNECTOR_ENV_FILE)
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

pub struct TeamCapabilityPackReconciler {
    backend: Arc<dyn Backend>,
    tools_root: PathBuf,
    last_fetch: AsyncMutex<HashMap<String, Instant>>,
    reconcile_lock: AsyncMutex<()>,
}

impl TeamCapabilityPackReconciler {
    pub fn new(backend: Arc<dyn Backend>) -> Self {
        Self::with_tools_root(backend, tools_install::tools_root())
    }

    pub fn with_tools_root(backend: Arc<dyn Backend>, tools_root: PathBuf) -> Self {
        Self {
            backend,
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

        let outcome = reconcile_packs_in(&self.tools_root, team_id, &packs).await;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::TeamCapabilityPackConnectorRow;
    use crate::test_brand_env::BrandEnvGuard;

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
}
