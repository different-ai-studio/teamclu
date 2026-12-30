//! Clone an existing repository into an app's checkout.
//!
//! Used when the user imports an external repo (`gitRemoteUrl` without a deploy
//! key). The Gitea seed-and-push path lives in [`super::app_seed`] +
//! [`super::app_git`] instead.
//!
//! An app created with a repo URL is NOT seeded with a starter template. The
//! repo is the user's own project; writing our `AGENTS.md`/`build.mjs` over the
//! top would rewrite files it may already have.

use crate::process_util::CommandNoWindow;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::sync::app_git;
use crate::sync::bounded_proc::run_bounded;

/// How long a clone may take before it is killed.
///
/// Generous for a real clone over a slow link, short enough that a machine
/// waiting on something invisible gives an answer while the user is still
/// looking at the screen. Five minutes of nothing is a failure worth reporting;
/// a repo that genuinely needs longer is one to clone by hand and import as a
/// local folder.
const CLONE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Marker the desktop turns into an explanation. Kept as one string so the
/// mapping cannot drift from what is thrown.
pub const ERR_CLONE_TIMEOUT: &str = "git clone timed out after 5 minutes";

/// What a clone request did to its target directory.
///
/// A pre-existing checkout is already usable.  Treating it as a success avoids
/// making retry/redeploy flows fail merely because their earlier clone worked.
/// We still never write over it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloneOutcome {
    Cloned,
    AlreadyPresent,
}

/// Whether `dir` has anything in it (a missing directory counts as empty).
fn is_empty_dir(dir: &Path) -> bool {
    match std::fs::read_dir(dir) {
        Ok(mut entries) => entries.next().is_none(),
        Err(_) => true,
    }
}

/// Clone `url` into `workdir`.
///
/// Leaves a non-empty `workdir` untouched and reports it as already present:
/// cloning into an app that already has files would either fail halfway or bury
/// work the agent has already done.
///
/// Runs non-interactively. A private repo the machine has no credential for
/// must fail with an error the user can read, not park a `git` process on a
/// password prompt no one can see — hence `GIT_TERMINAL_PROMPT=0` and ssh's
/// `BatchMode`, and the time limit in [`run_clone`] for the prompts those two
/// cannot reach.
///
/// An http(s) clone runs with `amuxd git-credential` as its credential helper,
/// and the checkout keeps that helper for every later fetch. With `https` — a
/// token the desktop read from the app, or one typed on the create form a
/// moment ago — the helper answers from the clone's environment, and every
/// other helper is switched off for this one command, so a stale keychain
/// entry for the same host cannot be tried first and fail. Without it the
/// machine's own helpers run as before, and ours asks the cloud last.
pub fn clone_app_repo(
    url: &str,
    app_id: &str,
    workdir: &Path,
    https: Option<&app_git::HttpsCredential>,
    branch: Option<&str>,
) -> anyhow::Result<CloneOutcome> {
    let url = app_git::validate_remote_url(url)?;
    if !is_empty_dir(workdir) {
        anyhow::ensure!(
            branch.is_none(),
            "refusing to clone over an existing directory"
        );
        return Ok(CloneOutcome::AlreadyPresent);
    }
    // Resolved before anything touches the disk: a clone that was handed a
    // token and cannot pass it on would only fail later, with a worse reason.
    let helper = if app_git::is_http_remote(&url) {
        match app_git::credential_helper_command(app_id) {
            Ok(command) => Some(CloneHelper {
                command,
                remote: &url,
                https,
            }),
            Err(e) if https.is_some() => return Err(e),
            Err(e) => {
                tracing::warn!(app_id, error = %e, "cloning without the git-credential helper");
                None
            }
        }
    } else {
        None
    };
    if let Some(parent) = workdir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // A directory we created ourselves is fine for `git clone` as long as it is
    // empty, but leaving it behind on failure would make the next attempt look
    // like a half-finished checkout.
    let _ = std::fs::remove_dir(workdir);
    run_clone(&url, workdir, None, helper.as_ref(), branch)?;
    if helper.is_some() {
        // The clone's helper lived on its command line and ended with it.
        // Best-effort, like `set_repo_ssh_command`: the clone is done, and a
        // later `git pull` without it fails with git's own reason.
        if let Err(e) = app_git::set_repo_credential_helper(workdir, app_id, https.is_some()) {
            tracing::warn!(app_id, error = %e, "could not point the clone at git-credential");
        }
    }
    Ok(CloneOutcome::Cloned)
}

/// The credential helper one http(s) clone runs with. See [`clone_app_repo`].
struct CloneHelper<'a> {
    /// The `credential.helper` value, from [`app_git::credential_helper_command`].
    command: String,
    remote: &'a str,
    https: Option<&'a app_git::HttpsCredential>,
}

/// Clone `url` into `workdir` using a Gitea deploy key (on-demand checkout for
/// collaborators — §5.4). A pre-existing checkout is left untouched, as in
/// [`clone_app_repo`].
pub fn clone_app_repo_with_deploy_key(
    url: &str,
    app_id: &str,
    workdir: &Path,
    deploy_key_pem: &str,
    git_user_name: Option<&str>,
    git_user_email: Option<&str>,
    branch: Option<&str>,
) -> anyhow::Result<CloneOutcome> {
    let url = app_git::validate_remote_url(url)?;
    if !is_empty_dir(workdir) {
        anyhow::ensure!(
            branch.is_none(),
            "refusing to clone over an existing directory"
        );
        return Ok(CloneOutcome::AlreadyPresent);
    }
    if let Some(parent) = workdir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_dir(workdir);
    let ssh = app_git::SshEnv::from_deploy_key_pem(deploy_key_pem)?;
    run_clone(&url, workdir, Some(&ssh), None, branch)?;
    // Same identity the seed path writes. Without it a collaborator's checkout
    // has no repo-local `user.name` / `user.email`, so their commits either
    // take that machine's global git config or fail outright with "Please tell
    // me who you are" — and the attribution the deploy-key title provides ends
    // at "which machine pushed", not "who wrote it".
    app_git::set_repo_user_identity(workdir, git_user_name, git_user_email)?;
    // A collaborator's checkout is the one that most needs this: they never run
    // the seed push, so without the shim their very first `git push` is the one
    // that fails.
    if let Err(e) = app_git::set_repo_ssh_command(workdir, app_id) {
        tracing::warn!(app_id, error = %e, "could not point the clone at git-ssh");
    }
    Ok(CloneOutcome::Cloned)
}

/// `git clone <remote> <workdir>`, with the environment that keeps it
/// non-interactive. Split out so tests can drive a real clone from a local
/// path — which [`validate_remote_url`] rejects, by design.
fn run_clone(
    remote: &str,
    workdir: &Path,
    ssh: Option<&app_git::SshEnv>,
    helper: Option<&CloneHelper<'_>>,
    branch: Option<&str>,
) -> anyhow::Result<()> {
    let git = app_git::app_git_binary()?;
    let mut cmd = Command::new(&git);
    cmd.no_window();
    if let Some(helper) = helper {
        if let Some(https) = helper.https {
            // An empty value clears every helper configured before it — the
            // system's, the user's, the keychain — for this one command.
            cmd.arg("-c").arg("credential.helper=");
            cmd.env(app_git::ENV_GIT_HTTPS_REMOTE, helper.remote)
                .env(app_git::ENV_GIT_HTTPS_USERNAME, &https.username)
                .env(app_git::ENV_GIT_HTTPS_TOKEN, &https.token);
        }
        cmd.arg("-c")
            .arg(format!("credential.helper={}", helper.command));
    }
    cmd.arg("clone");
    // --branch can resolve a tag. Stage beside the final path until HEAD
    // proves that Git actually checked out the requested local branch.
    let staging = if let Some(name) = branch {
        anyhow::ensure!(
            !name.is_empty() && !name.starts_with('-') && !name.chars().any(char::is_control),
            "git clone failed: invalid branch"
        );
        cmd.arg("--branch").arg(name);
        Some(tempfile::tempdir_in(workdir.parent().ok_or_else(
            || anyhow::anyhow!("invalid checkout directory"),
        )?)?)
    } else {
        None
    };
    let destination = staging
        .as_ref()
        .map_or_else(|| workdir.to_owned(), |d| d.path().join("repo"));
    cmd.arg("--")
        .arg(remote)
        .arg(&destination)
        .env("PATH", crate::runtime::well_known_bin::augmented_path())
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(ssh) = ssh {
        cmd.env("GIT_SSH_COMMAND", ssh.git_ssh_command());
    } else {
        cmd.env("GIT_SSH_COMMAND", "ssh -oBatchMode=yes");
    }
    let out = run_bounded(cmd, CLONE_TIMEOUT, ERR_CLONE_TIMEOUT).or_else(|error| {
        app_git::app_git_binary()?;
        Err(error)
    })?;
    let out = app_git::check_git_output(out)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        // git prints the URL back in most failures; that is the user's own
        // input, and it can carry a token in the userinfo field, so only one
        // line goes into the error the desktop shows.
        let reason = app_git::git_failure_reason(&stderr).unwrap_or("git clone failed");
        anyhow::bail!("git clone failed: {reason}");
    }
    if let Some(name) = branch {
        let head = std::fs::read_to_string(destination.join(".git/HEAD"))?;
        anyhow::ensure!(
            head.trim_end() == format!("ref: refs/heads/{name}"),
            "git clone failed: expected a branch, not a tag"
        );
        std::fs::rename(destination, workdir)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_usual_remote_forms() {
        for url in [
            "https://github.com/owner/repo.git",
            "http://git.internal/owner/repo",
            "ssh://git@github.com/owner/repo.git",
            "git://example.com/repo.git",
            "git@github.com:owner/repo.git",
        ] {
            assert!(app_git::validate_remote_url(url).is_ok(), "rejected {url}");
        }
    }

    #[test]
    fn rejects_transport_helpers_and_option_lookalikes() {
        // `ext::` runs a command; a leading dash is read by git as an option.
        for url in [
            "ext::sh -c 'touch /tmp/pwned'",
            "--upload-pack=touch /tmp/pwned",
            "-u",
            "file:///etc/passwd",
            "/etc/passwd",
            "",
            "   ",
            "https://example.com/repo .git",
        ] {
            assert!(
                app_git::validate_remote_url(url).is_err(),
                "accepted {url:?}"
            );
        }
    }

    #[test]
    fn skips_a_clone_over_existing_work() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("app");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("index.html"), b"the agent wrote this").unwrap();

        assert_eq!(
            clone_app_repo("https://example.com/repo.git", "app-1", &work, None, None).unwrap(),
            CloneOutcome::AlreadyPresent
        );
        // The existing file is still there, and `git` was not run.
        assert!(work.join("index.html").is_file());
    }

    /// A repo with one commit, or None when git is unusable on this machine.
    fn local_origin(root: &Path) -> Option<std::path::PathBuf> {
        let git = crate::runtime::well_known_bin::resolve_binary("git", None, &[]);
        let origin = root.join("origin");
        std::fs::create_dir_all(&origin).ok()?;
        let run = |args: &[&str]| {
            Command::new(&git)
                .args(args)
                .current_dir(&origin)
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        if !run(&["init", "-q"]) {
            return None;
        }
        std::fs::write(origin.join("README.md"), b"hello").ok()?;
        if !run(&["add", "."]) {
            return None;
        }
        let committed = run(&[
            "-c",
            "user.email=t@e.st",
            "-c",
            "user.name=t",
            "commit",
            "-qm",
            "init",
        ]);
        committed.then_some(origin)
    }

    #[test]
    fn checks_out_bound_branch_and_never_installs_a_tag_or_missing_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let Some(origin) = local_origin(tmp.path()) else {
            return;
        };
        for args in [["branch", "feature/test"], ["tag", "tag-only"]] {
            assert!(Command::new("git")
                .current_dir(&origin)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        let work = tmp.path().join("app");
        for name in ["missing", "tag-only", "--help", ""] {
            assert!(run_clone(&origin.to_string_lossy(), &work, None, None, Some(name)).is_err());
            assert!(!work.exists());
        }
        run_clone(
            &origin.to_string_lossy(),
            &work,
            None,
            None,
            Some("feature/test"),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(work.join(".git/HEAD"))
                .unwrap()
                .trim(),
            "ref: refs/heads/feature/test"
        );
        assert!(clone_app_repo(
            "https://example.com/repo.git",
            "a",
            &work,
            None,
            Some("main")
        )
        .is_err());
    }

    #[test]
    fn clones_a_repo_with_its_history() {
        let tmp = tempfile::tempdir().unwrap();
        let Some(origin) = local_origin(tmp.path()) else {
            eprintln!("git not usable here; skipping");
            return;
        };
        let work = tmp.path().join("app");
        run_clone(&origin.to_string_lossy(), &work, None, None, None).unwrap();

        assert!(work.join("README.md").is_file());
        assert!(work.join(".git").exists(), "history comes with it");
    }

    #[test]
    fn a_clone_with_a_credential_leaves_it_out_of_the_checkout() {
        // The token reaches git through the helper's environment for this one
        // command. Nothing the checkout keeps may carry it.
        let tmp = tempfile::tempdir().unwrap();
        let Some(origin) = local_origin(tmp.path()) else {
            eprintln!("git not usable here; skipping");
            return;
        };
        let work = tmp.path().join("app");
        let https = app_git::HttpsCredential::new(Some("me"), "tok-do-not-persist").unwrap();
        let helper = CloneHelper {
            command: "!true".to_string(),
            remote: "https://example.com/o/r.git",
            https: Some(&https),
        };
        run_clone(&origin.to_string_lossy(), &work, None, Some(&helper), None).unwrap();

        let config = std::fs::read_to_string(work.join(".git").join("config")).unwrap();
        assert!(
            !config.contains("tok-do-not-persist"),
            "token leaked into .git/config"
        );
        assert!(
            !config.contains("credential"),
            "the clone's -c helper is not persisted by git"
        );
    }

    #[test]
    fn a_failed_clone_reports_gits_own_reason() {
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("no-such-repo");
        let work = tmp.path().join("app");
        let err = run_clone(&missing.to_string_lossy(), &work, None, None, None)
            .expect_err("cloning a repo that is not there must fail");
        let msg = format!("{err}");
        if msg.contains("could not run git") {
            eprintln!("git not usable here; skipping");
            return;
        }
        assert!(msg.starts_with("git clone failed"), "got {msg}");
        assert!(!work.join(".git").exists());
    }
}
