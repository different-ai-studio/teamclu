use std::time::Duration;

use objc2::rc::autoreleasepool;
use objc2_app_kit::NSRunningApplication;
use objc2_foundation::ns_string;
use tokio::process::Command;
use tokio::time::{sleep, timeout, Instant};

const INSTALL_TIMEOUT: Duration = Duration::from_secs(900);
const POLL_INTERVAL: Duration = Duration::from_millis(500);
const EXIT_GRACE: Duration = Duration::from_secs(2);
const INSTALLER_CLOSED: &str =
    "The Xcode Command Line Tools installer closed before Git was ready.";
const INSTALL_TIMED_OUT: &str = "Git is still missing. Complete the macOS installation and retry.";

fn installer_is_running() -> bool {
    autoreleasepool(|_| {
        !NSRunningApplication::runningApplicationsWithBundleIdentifier(ns_string!(
            "com.apple.dt.CommandLineTools.installondemand"
        ))
        .is_empty()
    })
}

pub(super) async fn install(
    git_is_ready: impl Fn() -> bool,
    emit: impl Fn(&str, Option<String>, Option<String>),
) -> Result<(), String> {
    emit("started", None, None);
    if !git_is_ready() {
        let already_running = installer_is_running();
        if !already_running {
            let status = Command::new("/usr/bin/xcode-select")
                .arg("--install")
                .status()
                .await
                .map_err(|error| error.to_string())?;
            if !status.success() {
                return Err(
                    "Open Software Update to install Xcode Command Line Tools, then retry."
                        .to_string(),
                );
            }
        }

        emit(
            "installing",
            Some(
                "Waiting for Xcode Command Line Tools. Follow the macOS installation prompt."
                    .to_string(),
            ),
            None,
        );
        wait_for_git(
            git_is_ready,
            installer_is_running,
            already_running,
            INSTALL_TIMEOUT,
        )
        .await?;
    }
    emit("done", None, None);
    Ok(())
}

async fn wait_for_git(
    mut git_is_ready: impl FnMut() -> bool,
    mut installer_is_running: impl FnMut() -> bool,
    mut saw_installer: bool,
    budget: Duration,
) -> Result<(), String> {
    let result = timeout(budget, async {
        let mut closed_since = None;
        loop {
            if git_is_ready() {
                return Ok(());
            }
            if installer_is_running() {
                saw_installer = true;
                closed_since = None;
            } else if saw_installer {
                // xcode-select exits after requesting the dialog. Only treat
                // disappearance as failure once we observed the native app.
                // Give Git a final chance to become available as it closes.
                let closed = closed_since.get_or_insert_with(Instant::now);
                if closed.elapsed() >= EXIT_GRACE {
                    return Err(INSTALLER_CLOSED.to_string());
                }
            }
            sleep(POLL_INTERVAL).await;
        }
    })
    .await;
    result.unwrap_or_else(|_| Err(INSTALL_TIMED_OUT.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[tokio::test(start_paused = true)]
    async fn closing_the_installer_unlocks_retry_before_the_install_timeout() {
        let started = Instant::now();
        let mut observed = [false, true].into_iter();
        let result = wait_for_git(
            || false,
            || observed.next().unwrap_or(false),
            false,
            INSTALL_TIMEOUT,
        )
        .await;
        assert_eq!(result, Err(INSTALLER_CLOSED.to_string()));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test(start_paused = true)]
    async fn git_becoming_usable_as_the_window_closes_succeeds() {
        let samples = Cell::new(0);
        let result = wait_for_git(
            || {
                samples.set(samples.get() + 1);
                samples.get() == 4
            },
            || samples.get() <= 2,
            false,
            INSTALL_TIMEOUT,
        )
        .await;
        assert_eq!(result, Ok(()));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unobserved_or_open_installer_keeps_the_existing_timeout() {
        for running in [false, true] {
            let started = Instant::now();
            let budget = Duration::from_secs(10);
            let result = wait_for_git(|| false, || running, false, budget).await;
            assert_eq!(result, Err(INSTALL_TIMED_OUT.to_string()));
            assert_eq!(started.elapsed(), budget);
        }
    }
}
