//! Tests for the env-var commands.

use super::blob::read_env_blob;
use super::blob::read_personal_secret_blob_with_reader;
use super::blob::write_env_blob;
use super::catalog::env_var_delete;
use super::index::read_env_index;
use super::index::write_env_index;
use super::index::EnvVarEntry;
use crate::commands::local_secret_store;

use crate::commands::local_secret_store::SecretStorePaths;
// One lock for every test in the crate that touches HOME — see test_home.
use crate::test_home::HomeGuard;
use tempfile::tempdir;

#[test]
fn read_env_blob_migrates_legacy_disk_snapshot_into_local_encrypted_store() {
    let home_dir = tempdir().unwrap();
    let _home = HomeGuard::set(home_dir.path());

    let legacy_blob_dir = home_dir
        .path()
        .join(format!(".{}", teamclu_runtime_env::OFFICIAL_STORAGE_DIR));
    std::fs::create_dir_all(&legacy_blob_dir).unwrap();

    let mut legacy_blob = serde_json::Map::new();
    legacy_blob.insert(
        "OPENAI_API_KEY".into(),
        serde_json::Value::String("legacy-secret".into()),
    );
    std::fs::write(
        legacy_blob_dir.join("env-blob.json"),
        serde_json::to_vec(&legacy_blob).unwrap(),
    )
    .unwrap();

    let loaded = read_env_blob().unwrap();
    assert_eq!(loaded, legacy_blob);

    let paths = SecretStorePaths::for_home_dir().unwrap();
    assert!(
        paths.blob_path.exists(),
        "expected encrypted blob to be created"
    );
    let meta = crate::commands::local_secret_store::read_meta(&paths).unwrap();
    assert!(meta.migrated_from_keychain);

    std::fs::remove_file(legacy_blob_dir.join("env-blob.json")).unwrap();

    let mut updated_blob = loaded.clone();
    updated_blob.insert(
        "OPENAI_API_KEY".into(),
        serde_json::Value::String("local-secret".into()),
    );
    write_env_blob(&updated_blob).unwrap();

    let reloaded = read_env_blob().unwrap();
    assert_eq!(
        reloaded.get("OPENAI_API_KEY").and_then(|v| v.as_str()),
        Some("local-secret")
    );
}

#[test]
fn existing_blob_never_consults_the_legacy_reader() {
    let home_dir = tempdir().unwrap();
    let _home = HomeGuard::set(home_dir.path());

    let paths = SecretStorePaths::for_home_dir().unwrap();
    let mut blob = serde_json::Map::new();
    blob.insert(
        "OPENAI_API_KEY".into(),
        serde_json::Value::String("local-secret".into()),
    );
    local_secret_store::write_secret_blob(&paths, &blob).unwrap();

    let loaded = read_personal_secret_blob_with_reader(&paths, || {
        Err("legacy reader must not run once the store exists".into())
    })
    .unwrap();
    assert_eq!(
        loaded.get("OPENAI_API_KEY").and_then(|v| v.as_str()),
        Some("local-secret")
    );
}

#[test]
fn first_read_without_legacy_data_creates_an_empty_store() {
    let home_dir = tempdir().unwrap();
    let _home = HomeGuard::set(home_dir.path());

    let loaded = read_env_blob().unwrap();
    assert!(loaded.is_empty());

    let paths = SecretStorePaths::for_home_dir().unwrap();
    assert!(
        paths.blob_path.exists(),
        "expected encrypted blob to be created"
    );
}

#[test]
fn env_var_delete_removes_all_case_variants_from_blob_and_index() {
    let home_dir = tempdir().unwrap();
    let _home = HomeGuard::set(home_dir.path());

    write_env_index(&[
        EnvVarEntry {
            key: "jira_token".into(),
            description: Some("lower".into()),
            category: None,
        },
        EnvVarEntry {
            key: "JIRA_TOKEN".into(),
            description: Some("upper".into()),
            category: None,
        },
    ])
    .unwrap();

    let paths = SecretStorePaths::for_home_dir().unwrap();
    let mut blob = serde_json::Map::new();
    blob.insert(
        "jira_token".into(),
        serde_json::Value::String("secret-lower".into()),
    );
    blob.insert(
        "JIRA_TOKEN".into(),
        serde_json::Value::String("secret-upper".into()),
    );
    local_secret_store::write_secret_blob(&paths, &blob).unwrap();

    tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(env_var_delete("JIRA_TOKEN".into()))
        .unwrap();

    let remaining_blob = read_env_blob().unwrap();
    assert!(!remaining_blob.contains_key("jira_token"));
    assert!(!remaining_blob.contains_key("JIRA_TOKEN"));
    assert!(read_env_index().is_empty());
}

#[test]
fn personal_listings_merge_the_index_with_blob_keys_and_skip_internal_ones() {
    let home_dir = tempdir().unwrap();
    let _home = HomeGuard::set(home_dir.path());

    write_env_index(&[EnvVarEntry {
        key: "tc_api_key".into(),
        description: None,
        category: Some("system".into()),
    }])
    .unwrap();

    let paths = SecretStorePaths::for_home_dir().unwrap();
    let mut blob = serde_json::Map::new();
    blob.insert(
        "tc_api_key".into(),
        serde_json::Value::String("sk-tc-x".into()),
    );
    blob.insert(
        "_team_secret.abc".into(),
        serde_json::Value::String("team".into()),
    );
    blob.insert(
        "ANTHROPIC_AUTH_TOKEN".into(),
        serde_json::Value::String("secret".into()),
    );
    local_secret_store::write_secret_blob(&paths, &blob).unwrap();

    let listings = super::catalog::personal_listings();
    let keys: Vec<_> = listings.iter().map(|e| e.key.as_str()).collect();
    assert!(keys.contains(&"tc_api_key"));
    assert!(keys.contains(&"ANTHROPIC_AUTH_TOKEN"));
    assert!(!keys.iter().any(|k| k.starts_with("_team_secret.")));
    let system = listings.iter().find(|e| e.key == "tc_api_key").unwrap();
    assert_eq!(system.category.as_deref(), Some("system"));
}
