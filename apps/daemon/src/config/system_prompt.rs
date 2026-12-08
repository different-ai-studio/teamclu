//! The device-wide system prompt (ADR-0017).
//!
//! One prompt for every workspace this daemon runs agents in, stored at
//! `<amuxd home>/system-prompt.md`. It lives at the home root rather than in a
//! team's state dir because it is the user's own instruction to *their*
//! agent on this machine, like the app language — switching teams must not
//! silently swap it.
//!
//! It used to be per workspace (`systemPrompt` in `<ws>/.teamclu/teamclu.json`),
//! edited by the desktop for whatever folder the window showed. A missing file
//! means "not migrated yet": [`adopt_legacy_system_prompt`] copies the first
//! non-empty workspace value it is offered and writes the file. An existing
//! file — even an empty one, which is how "no prompt" is saved — is never
//! overwritten by that adoption.

use std::path::{Path, PathBuf};

const FILE_NAME: &str = "system-prompt.md";

/// `<amuxd home>/system-prompt.md` for this brand.
pub fn global_system_prompt_path() -> PathBuf {
    teamclu_runtime_env::amuxd_home_from_env().join(FILE_NAME)
}

/// The prompt verbatim (the settings editor round-trips it); "" when unset.
pub fn load_global_system_prompt_raw() -> Result<String, String> {
    read_raw(&global_system_prompt_path())
}

/// The prompt as runtimes receive it: trimmed, "" when unset or unreadable.
pub fn load_global_system_prompt() -> String {
    load_global_system_prompt_raw()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

pub fn save_global_system_prompt(prompt: &str) -> Result<(), String> {
    write(&global_system_prompt_path(), prompt)
}

/// One-shot migration from the per-workspace `systemPrompt`. When the global
/// file does not exist, adopt the first non-empty value among `workspaces`
/// (callers pass the agent's default workspace first) and write it. Returns
/// the workspace it was adopted from. Does nothing once the file exists.
pub fn adopt_legacy_system_prompt(workspaces: &[PathBuf]) -> Result<Option<PathBuf>, String> {
    adopt_into(&global_system_prompt_path(), workspaces)
}

fn read_raw(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("read {}: {e}", path.display())),
    }
}

fn write(path: &Path, prompt: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    teamclu_runtime_env::atomic_write::atomic_write(path, prompt)
        .map_err(|e| format!("write {}: {e}", path.display()))
}

fn adopt_into(target: &Path, workspaces: &[PathBuf]) -> Result<Option<PathBuf>, String> {
    if target.exists() {
        return Ok(None);
    }
    for ws in workspaces {
        let legacy = super::load_system_prompt(ws);
        if legacy.is_empty() {
            continue;
        }
        write(target, &legacy)?;
        tracing::info!(
            workspace = %ws.display(),
            "system prompt: adopted the workspace systemPrompt as the device-wide prompt"
        );
        return Ok(Some(ws.clone()));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace_with_prompt(prompt: Option<&str>) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        if let Some(prompt) = prompt {
            let cfg = teamclu_runtime_env::workspace_config_path_from_env(dir.path());
            std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
            std::fs::write(
                &cfg,
                serde_json::json!({ "systemPrompt": prompt }).to_string(),
            )
            .unwrap();
        }
        dir
    }

    #[test]
    fn missing_file_reads_empty_and_round_trips_verbatim() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join(FILE_NAME);
        assert_eq!(read_raw(&path).unwrap(), "");
        write(&path, "  请用中文\n").unwrap();
        assert_eq!(read_raw(&path).unwrap(), "  请用中文\n");
    }

    #[test]
    fn adopts_first_non_empty_workspace_prompt_in_order() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let home = tempfile::tempdir().unwrap();
        let target = home.path().join(FILE_NAME);
        let empty = workspace_with_prompt(Some("   "));
        let none = workspace_with_prompt(None);
        let first = workspace_with_prompt(Some("default ws prompt"));
        let second = workspace_with_prompt(Some("other ws prompt"));

        let from = adopt_into(
            &target,
            &[
                empty.path().to_path_buf(),
                none.path().to_path_buf(),
                first.path().to_path_buf(),
                second.path().to_path_buf(),
            ],
        )
        .unwrap();
        assert_eq!(from.as_deref(), Some(first.path()));
        assert_eq!(read_raw(&target).unwrap(), "default ws prompt");

        // The workspace key is left alone.
        assert_eq!(
            super::super::load_system_prompt(first.path()),
            "default ws prompt"
        );
    }

    #[test]
    fn never_overwrites_an_existing_file_even_an_empty_one() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let home = tempfile::tempdir().unwrap();
        let target = home.path().join(FILE_NAME);
        write(&target, "").unwrap();
        let ws = workspace_with_prompt(Some("legacy"));
        assert_eq!(
            adopt_into(&target, &[ws.path().to_path_buf()]).unwrap(),
            None
        );
        assert_eq!(read_raw(&target).unwrap(), "");
    }

    #[test]
    fn nothing_to_adopt_leaves_no_file() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let home = tempfile::tempdir().unwrap();
        let target = home.path().join(FILE_NAME);
        let ws = workspace_with_prompt(None);
        assert_eq!(
            adopt_into(&target, &[ws.path().to_path_buf()]).unwrap(),
            None
        );
        assert!(!target.exists());
    }
}
