//! The one-time seeding of a freshly registered workspace folder (ADR-0017):
//! starter `AGENTS.md` / `CLAUDE.md` and the `.gitignore` entry for the meta
//! dir.
//!
//! The desktop used to do this from `setWorkspace` through the webview's fs
//! plugin. It no longer knows which folders are workspaces, so the daemon
//! writes the files when it registers one. (The system prompt that used to sit
//! in the workspace config is device-wide now: `config::system_prompt`.)
//!
//! Paths go through the brand-aware helpers in `teamclu-runtime-env`: a
//! white-label build keeps its meta dir at `.{brand}/`.

use std::path::Path;

use teamclu_runtime_env::{brand_display_name_from_env, workspace_meta_dir_from_env};

// ── Seeding ──────────────────────────────────────────────────────────────────

const AGENTS_TEMPLATE: &str = include_str!("workspace_seed/AGENTS.default.md");
const CLAUDE_TEMPLATE: &str = include_str!("workspace_seed/CLAUDE.default.md");

/// Names that do not count as project content for the "nearly empty" check:
/// VCS/OS noise, the meta dir, and the team links the daemon itself creates.
fn is_ignorable_entry(name: &str, meta_dir_name: &str) -> bool {
    matches!(
        name,
        ".git" | ".gitignore" | ".DS_Store" | "team-knowledge" | "team-documents" | "teamclu-team"
    ) || name == meta_dir_name
}

/// Minimal mustache-ish renderer, the same one the frontend used:
/// `{{name}}`, `{{#name}}…{{/name}}` (kept when truthy), `{{^name}}…{{/name}}`
/// (kept when falsy). Only `workspaceName` and `teamName` exist.
pub fn render_instruction_template(
    template: &str,
    workspace_name: &str,
    team_name: Option<&str>,
) -> String {
    let team_name = team_name.map(str::trim).unwrap_or("");
    let value = |key: &str| -> &str {
        match key {
            "workspaceName" => workspace_name,
            "teamName" => team_name,
            _ => "",
        }
    };

    fn sections(input: &str, sigil: char, keep: &dyn Fn(&str) -> bool) -> String {
        let mut out = String::with_capacity(input.len());
        let mut rest = input;
        let open_prefix = format!("{{{{{sigil}");
        while let Some(start) = rest.find(&open_prefix) {
            let after_open = &rest[start + open_prefix.len()..];
            let Some(name_end) = after_open.find("}}") else {
                break;
            };
            let name = &after_open[..name_end];
            let body_start = &after_open[name_end + 2..];
            let close = format!("{{{{/{name}}}}}");
            let Some(body_end) = body_start.find(&close) else {
                break;
            };
            out.push_str(&rest[..start]);
            if keep(name) {
                out.push_str(&body_start[..body_end]);
            }
            rest = &body_start[body_end + close.len()..];
        }
        out.push_str(rest);
        out
    }

    let out = sections(template, '#', &|k| !value(k).is_empty());
    let out = sections(&out, '^', &|k| value(k).is_empty());
    let mut rendered = String::with_capacity(out.len());
    let mut rest = out.as_str();
    while let Some(start) = rest.find("{{") {
        let Some(end) = rest[start..].find("}}") else {
            break;
        };
        rendered.push_str(&rest[..start]);
        rendered.push_str(value(&rest[start + 2..start + end]));
        rest = &rest[start + end + 2..];
    }
    rendered.push_str(rest);

    // Collapse 3+ newlines to 2 and drop leading blank lines.
    let mut collapsed = String::with_capacity(rendered.len());
    let mut newlines = 0;
    for ch in rendered.chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines > 2 {
                continue;
            }
        } else {
            newlines = 0;
        }
        collapsed.push(ch);
    }
    collapsed.trim_start_matches('\n').to_string()
}

/// Seed root `AGENTS.md` / `CLAUDE.md` into a nearly empty workspace. Missing
/// files only; never overwrites; no-op on a folder with any project content.
pub fn seed_default_instructions(workspace: &Path, team_name: Option<&str>) -> Result<(), String> {
    let meta_dir_name = workspace_meta_dir_from_env(workspace)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let entries =
        std::fs::read_dir(workspace).map_err(|e| format!("read {}: {e}", workspace.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !is_ignorable_entry(&name.to_string_lossy(), &meta_dir_name) {
            return Ok(());
        }
    }
    let workspace_name = workspace
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| workspace.display().to_string());
    for (file, template) in [
        ("AGENTS.md", AGENTS_TEMPLATE),
        ("CLAUDE.md", CLAUDE_TEMPLATE),
    ] {
        let path = workspace.join(file);
        if path.exists() {
            continue;
        }
        let content = render_instruction_template(template, &workspace_name, team_name);
        std::fs::write(&path, content).map_err(|e| format!("write {}: {e}", path.display()))?;
    }
    Ok(())
}

/// Make sure `.gitignore` lists the workspace meta dir. Creates the file when
/// missing; appends the entry (with a one-time header) when absent.
pub fn ensure_gitignore_entries(workspace: &Path) -> Result<(), String> {
    let meta_dir_name = workspace_meta_dir_from_env(workspace)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| teamclu_runtime_env::WORKSPACE_META_DIR.to_string());
    let entry = format!("{meta_dir_name}/");
    let header = format!("# {} system directories", brand_display_name_from_env());
    let path = workspace.join(".gitignore");

    let existing = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return std::fs::write(&path, format!("{header}\n{entry}\n"))
                .map_err(|e| format!("write {}: {e}", path.display()));
        }
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    };
    let lines: Vec<&str> = existing.lines().map(str::trim).collect();
    let bare = entry.trim_end_matches('/');
    if lines.iter().any(|line| line.trim_end_matches('/') == bare) {
        return Ok(());
    }
    let mut next = existing.clone();
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    if lines.iter().any(|line| *line == header) {
        next.push('\n');
    } else {
        next.push('\n');
        next.push_str(&header);
        next.push('\n');
    }
    next.push_str(&entry);
    next.push('\n');
    std::fs::write(&path, next).map_err(|e| format!("write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_sections_like_the_frontend() {
        let with_team = render_instruction_template(AGENTS_TEMPLATE, "proj", Some("Acme"));
        assert!(with_team.starts_with("# proj\n"));
        assert!(with_team.contains("- Team: Acme"));
        assert!(!with_team.contains("{{"));

        let without = render_instruction_template(AGENTS_TEMPLATE, "proj", None);
        assert!(!without.contains("Team:"));
        assert!(without.contains("- Workspace: proj"));
        assert!(!without.contains("\n\n\n"));
    }

    #[test]
    fn seeds_only_nearly_empty_folders_and_never_overwrites() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("proj");
        std::fs::create_dir_all(ws.join(".git")).unwrap();
        std::fs::write(ws.join("CLAUDE.md"), "mine").unwrap();
        // CLAUDE.md is project content → no seeding at all.
        seed_default_instructions(&ws, None).unwrap();
        assert!(!ws.join("AGENTS.md").exists());

        std::fs::remove_file(ws.join("CLAUDE.md")).unwrap();
        seed_default_instructions(&ws, None).unwrap();
        assert!(ws.join("AGENTS.md").exists());
        assert!(ws.join("CLAUDE.md").exists());

        std::fs::write(ws.join("AGENTS.md"), "edited").unwrap();
        seed_default_instructions(&ws, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(ws.join("AGENTS.md")).unwrap(),
            "edited"
        );
    }

    #[test]
    fn gitignore_entry_is_added_once() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        ensure_gitignore_entries(ws).unwrap();
        // The entry is the brand's meta dir, resolved like the code under test
        // does — never a hand-written dir name (storage_lint).
        let entry = format!("{}/", teamclu_runtime_env::WORKSPACE_META_DIR);
        let first = std::fs::read_to_string(ws.join(".gitignore")).unwrap();
        assert!(first.contains(&entry));
        ensure_gitignore_entries(ws).unwrap();
        assert_eq!(
            std::fs::read_to_string(ws.join(".gitignore")).unwrap(),
            first
        );

        std::fs::write(ws.join(".gitignore"), "node_modules").unwrap();
        ensure_gitignore_entries(ws).unwrap();
        let appended = std::fs::read_to_string(ws.join(".gitignore")).unwrap();
        assert!(appended.starts_with("node_modules\n"));
        assert_eq!(appended.matches(entry.as_str()).count(), 1);
    }
}
