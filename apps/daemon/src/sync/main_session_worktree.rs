//! An app's main session runs in a git worktree of its own
//! (docs/specs/2026-11-29-app-agent-session-design.md §4.1): next to the
//! app's checkout, at `<checkout's parent>/.teamclu-main/<app>`, on branch
//! `teamclu/main-session`.
//!
//! Two things depend on it. What the main session changes stays out of the
//! owner's own checkout until they merge it. And pi keys its hosts on the
//! worktree, so the main session gets a host of its own, which is how
//! `/v1/app-ops` on the socket recognises it and refuses deploying (§4.7).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::http::app_ops::main_session_worktree_dir_name;
use crate::process_util::CommandNoWindow;

pub const MAIN_SESSION_BRANCH: &str = "teamclu/main-session";

fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let git = crate::runtime::well_known_bin::resolve_binary("git", None, &[]);
    let out = Command::new(git)
        .no_window()
        .current_dir(cwd)
        .env("PATH", crate::runtime::well_known_bin::augmented_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("git {}: {e}", args.join(" ")))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Where the main session's worktree goes for this checkout.
///
/// Named by the app's id, like the checkout itself: an app's name or slug
/// may be all CJK (nothing left once made path-safe) and two names may
/// reduce to the same ASCII (`test-联动` and `test-招聘` are both `test`),
/// and since [`ensure`] reuses a folder that is already there, the second
/// app's main session would work in the first app's code.
pub fn worktree_path(checkout: &Path, app_id: &str) -> Option<PathBuf> {
    let label: String = app_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let label = label.trim_matches('-');
    if label.is_empty() {
        return None;
    }
    Some(
        checkout
            .parent()?
            .join(main_session_worktree_dir_name())
            .join(label),
    )
}

/// The main session's worktree for `checkout`, made if it is not there.
///
/// An existing folder is used as it is. An existing branch is checked out as
/// it is, never reset: it may hold the main session's unmerged work from
/// before the worktree folder was removed.
pub fn ensure(checkout: &Path, app_id: &str) -> Result<PathBuf, String> {
    ensure_branch(checkout, app_id, MAIN_SESSION_BRANCH)
}

#[cfg(test)]
fn ensure_environment(
    checkout: &Path,
    target: &teamclu_apps::EnvironmentTarget,
) -> Result<PathBuf, String> {
    prepare_environment(checkout, target).map(|p| p.path)
}

pub struct Prepared {
    pub path: PathBuf,
    created: Option<(PathBuf, String, String, bool)>,
}

impl Prepared {
    /// Only compensate a definite refusal. Git itself refuses a dirty or locked
    /// worktree. Do not remove ignored files either, or delete an advanced ref.
    pub fn rollback(self) -> Result<(), String> {
        let Some((checkout, branch, sha, new_branch)) = self.created else {
            return Ok(());
        };
        verify_slot(&checkout, &self.path, &branch)?;
        if git(&self.path, &["rev-parse", "HEAD"])? != sha
            || !git(
                &self.path,
                &[
                    "status",
                    "--porcelain",
                    "--ignored",
                    "--untracked-files=all",
                ],
            )?
            .is_empty()
        {
            return Err("Runtime checkout changed; preserving it".into());
        }
        git(
            &checkout,
            &[
                "worktree",
                "remove",
                self.path.to_str().ok_or("Invalid worktree path")?,
            ],
        )?;
        if new_branch {
            git(
                &checkout,
                &["update-ref", "-d", &format!("refs/heads/{branch}"), &sha],
            )?;
        }
        Ok(())
    }
}

pub fn prepare_environment(
    checkout: &Path,
    target: &teamclu_apps::EnvironmentTarget,
) -> Result<Prepared, String> {
    prepare(
        checkout,
        &format!("{}-{}", target.app_id, target.app_environment_id),
        &format!("{MAIN_SESSION_BRANCH}-{}", target.app_environment_id),
    )
}

fn absolute_git_path(dir: &Path, flag: &str) -> Result<PathBuf, String> {
    PathBuf::from(git(dir, &["rev-parse", "--path-format=absolute", flag])?)
        .canonicalize()
        .map_err(|e| e.to_string())
}

fn verify_slot(checkout: &Path, path: &Path, branch: &str) -> Result<(), String> {
    let real = path.canonicalize().map_err(|e| e.to_string())?;
    let common = absolute_git_path(checkout, "--git-common-dir")?;
    let gitdir = absolute_git_path(path, "--git-dir")?;
    let backlink = std::fs::read_to_string(gitdir.join("gitdir")).map_err(|e| e.to_string())?;
    let backlink = PathBuf::from(backlink.trim_end());
    let backlink = if backlink.is_absolute() {
        backlink
    } else {
        gitdir.join(backlink)
    };
    if path.is_symlink()
        || path.parent().is_some_and(Path::is_symlink)
        || path.join(".git").is_symlink()
        || absolute_git_path(path, "--show-toplevel")? != real
        || absolute_git_path(path, "--git-common-dir")? != common
        || gitdir.parent() != Some(common.join("worktrees").as_path())
        || backlink.canonicalize().ok() != Some(real.join(".git"))
        || git(path, &["symbolic-ref", "HEAD"])? != format!("refs/heads/{branch}")
    {
        return Err("Runtime checkout does not match the registered worktree and branch".into());
    }
    Ok(())
}

fn ensure_branch(checkout: &Path, app_id: &str, branch: &str) -> Result<PathBuf, String> {
    prepare(checkout, app_id, branch).map(|p| p.path)
}

fn prepare(checkout: &Path, app_id: &str, branch: &str) -> Result<Prepared, String> {
    let path = worktree_path(checkout, app_id).ok_or("No room for a runtime worktree")?;
    let parent = path.parent().ok_or("Missing worktree parent")?;
    if parent.is_symlink() || path.is_symlink() {
        return Err("Runtime worktree links are not allowed".into());
    }
    if absolute_git_path(checkout, "--show-toplevel").ok() != checkout.canonicalize().ok()
        || !checkout.is_dir()
    {
        return Err(
            "Expected an app repository root; pass --worktree <dir> for a legacy app".into(),
        );
    }
    if path.try_exists().map_err(|e| e.to_string())? {
        verify_slot(checkout, &path, branch)?;
        return Ok(Prepared {
            path,
            created: None,
        });
    }
    let target = path.to_str().ok_or("Invalid worktree path")?;
    let existing = git(
        checkout,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .ok();
    let sha = match &existing {
        Some(head) => head.clone(),
        None => git(checkout, &["rev-parse", "--verify", "HEAD"])?,
    };
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    if existing.is_some() {
        git(checkout, &["worktree", "add", target, branch])?;
    } else {
        git(checkout, &["worktree", "add", "-b", branch, target, &sha])?;
    }
    verify_slot(checkout, &path, branch)?;
    Ok(Prepared {
        path,
        created: Some((
            checkout.to_owned(),
            branch.to_string(),
            sha,
            existing.is_none(),
        )),
    })
}
#[cfg(test)]
mod tests {
    use super::*;

    fn git_ok(dir: &Path, args: &[&str]) {
        assert!(git(dir, args).is_ok(), "git {args:?}");
    }

    fn repo() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let checkout = root.path().join("ledger");
        std::fs::create_dir_all(&checkout).unwrap();
        git_ok(&checkout, &["init", "-q"]);
        git_ok(&checkout, &["config", "user.email", "t@example.com"]);
        git_ok(&checkout, &["config", "user.name", "t"]);
        std::fs::write(checkout.join("a.txt"), "1").unwrap();
        git_ok(&checkout, &["add", "."]);
        git_ok(&checkout, &["commit", "-q", "-m", "one"]);
        (root, checkout)
    }

    #[test]
    fn the_worktree_sits_beside_the_checkout_under_the_main_folder() {
        let _brand = crate::test_brand_env::BrandEnvGuard::set("teamclu");
        let id = "8d7aa3c6-55c5-462f-b047-2d11a8b3c098";
        let p = worktree_path(Path::new(&format!("/u/apps/{id}")), id).unwrap();
        assert_eq!(p, PathBuf::from(format!("/u/apps/.teamclu-main/{id}")));
        assert!(crate::http::app_ops::is_main_session_worktree(
            &p.to_string_lossy()
        ));
        assert_eq!(worktree_path(Path::new("/u/apps/x"), "账本"), None);
    }

    #[test]
    fn b2_environment_rejects_foreign_or_unregistered_slots() {
        let (_root, checkout) = repo();
        let (_other, foreign) = repo();
        let target = teamclu_apps::EnvironmentTarget {
            app_id: uuid::Uuid::new_v4(),
            app_environment_id: uuid::Uuid::new_v4(),
        };
        let path = worktree_path(
            &checkout,
            &format!("{}-{}", target.app_id, target.app_environment_id),
        )
        .unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&foreign, &path).unwrap();
            assert!(ensure_environment(&checkout, &target).is_err());
            std::fs::remove_file(&path).unwrap();
        }
        let branch = format!("{MAIN_SESSION_BRANCH}-{}", target.app_environment_id);
        git_ok(
            &foreign,
            &["worktree", "add", "-b", &branch, path.to_str().unwrap()],
        );
        assert!(ensure_environment(&checkout, &target).is_err());
        git_ok(&foreign, &["worktree", "remove", path.to_str().unwrap()]);
        let slot = ensure_environment(&checkout, &target).unwrap();
        git_ok(&slot, &["checkout", "-b", "other"]);
        assert!(ensure_environment(&checkout, &target).is_err());
        git_ok(&slot, &["checkout", &branch]);
        let moved = slot.with_extension("other");
        git_ok(
            &checkout,
            &[
                "worktree",
                "move",
                slot.to_str().unwrap(),
                moved.to_str().unwrap(),
            ],
        );
        std::fs::create_dir(&slot).unwrap();
        std::fs::copy(moved.join(".git"), slot.join(".git")).unwrap();
        assert!(ensure_environment(&checkout, &target).is_err());
    }

    #[test]
    fn b2_environment_refusal_only_undoes_new_unchanged_worktrees() {
        let (_tmp, checkout) = repo();
        let target = teamclu_apps::EnvironmentTarget {
            app_id: uuid::Uuid::new_v4(),
            app_environment_id: uuid::Uuid::new_v4(),
        };
        let before = git(&checkout, &["branch", "--list"]).unwrap();
        let prepared = prepare_environment(&checkout, &target).unwrap();
        let path = prepared.path.clone();
        prepared.rollback().unwrap();
        assert!(!path.exists());
        assert_eq!(git(&checkout, &["branch", "--list"]).unwrap(), before);
        let prepared = prepare_environment(&checkout, &target).unwrap();
        std::fs::write(path.join("user"), "keep").unwrap();
        assert!(prepared.rollback().is_err());
        prepare_environment(&checkout, &target)
            .unwrap()
            .rollback()
            .unwrap();
        assert!(path.join("user").is_file());
    }

    #[test]
    fn b2_environment_main_sessions_use_independent_slots() {
        let (_tmp, checkout) = repo();
        let mut target = teamclu_apps::EnvironmentTarget {
            app_id: uuid::Uuid::new_v4(),
            app_environment_id: uuid::Uuid::new_v4(),
        };
        let one = ensure_environment(&checkout, &target).unwrap();
        assert_eq!(ensure_environment(&checkout, &target).unwrap(), one);
        target.app_environment_id = uuid::Uuid::new_v4();
        let two = ensure_environment(&checkout, &target).unwrap();
        assert_ne!(one, two);
        assert_ne!(
            git(&one, &["symbolic-ref", "HEAD"]).unwrap(),
            git(&two, &["symbolic-ref", "HEAD"]).unwrap()
        );
    }

    /// Two apps whose names differ only in CJK used to share one folder,
    /// and `ensure` reuses a folder that exists: the second app's main
    /// session worked in the first app's code.
    #[test]
    fn two_apps_never_share_a_worktree() {
        let root = tempfile::tempdir().unwrap();
        let mut made = Vec::new();
        for id in [
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
        ] {
            let checkout = root.path().join(id);
            std::fs::create_dir_all(&checkout).unwrap();
            git_ok(&checkout, &["init", "-q"]);
            git_ok(&checkout, &["config", "user.email", "t@example.com"]);
            git_ok(&checkout, &["config", "user.name", "t"]);
            std::fs::write(checkout.join("app.txt"), id).unwrap();
            git_ok(&checkout, &["add", "."]);
            git_ok(&checkout, &["commit", "-q", "-m", "one"]);
            let wt = ensure(&checkout, id).unwrap();
            assert_eq!(std::fs::read_to_string(wt.join("app.txt")).unwrap(), id);
            made.push(wt);
        }
        assert_ne!(made[0], made[1]);
    }

    #[test]
    fn ensure_makes_the_worktree_on_its_branch_and_keeps_it() {
        let (_root, checkout) = repo();
        let wt = ensure(&checkout, "ledger").unwrap();
        assert!(wt.join("a.txt").is_file());
        assert_eq!(
            git(&wt, &["branch", "--show-current"]).unwrap(),
            MAIN_SESSION_BRANCH
        );

        // Work on the branch survives the folder being removed and made again.
        std::fs::write(wt.join("b.txt"), "2").unwrap();
        git_ok(&wt, &["add", "."]);
        git_ok(&wt, &["commit", "-q", "-m", "two"]);
        git_ok(
            &checkout,
            &["worktree", "remove", "--force", &wt.to_string_lossy()],
        );
        let again = ensure(&checkout, "ledger").unwrap();
        assert!(again.join("b.txt").is_file(), "the branch was not reset");
    }

    #[test]
    fn a_folder_that_is_not_a_repo_is_refused_with_the_way_out() {
        let root = tempfile::tempdir().unwrap();
        let checkout = root.path().join("plain");
        std::fs::create_dir_all(&checkout).unwrap();
        let err = ensure(&checkout, "plain").unwrap_err();
        assert!(err.contains("--worktree"), "{err}");
    }
}
