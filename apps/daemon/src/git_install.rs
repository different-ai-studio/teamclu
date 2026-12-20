//! Install the pinned MinGit release into the branded daemon cache.
use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use serde::Deserialize;

const BASE: &str = "https://teamclaw.ucar.cc/git";

#[derive(Deserialize)]
struct Manifest {
    version: String,
    assets: BTreeMap<String, String>,
}

fn asset_for(arch: &str, version: &str) -> Option<String> {
    let suffix = match arch {
        "x86_64" => "64-bit",
        "aarch64" => "arm64",
        "x86" => "32-bit",
        _ => return None,
    };
    Some(format!("MinGit-{version}-{suffix}.zip"))
}

pub fn run() -> Result<()> {
    anyhow::ensure!(cfg!(windows), "Managed Git is available on Windows");
    let root = crate::config::layout::cache_dir();
    std::fs::create_dir_all(&root)?;
    // Multiple desktop windows (or a CLI install) can arrive together.
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join("git-install.lock"))?;
    lock.try_lock()
        .context("Another Git installation is in progress")?;
    let dest = root.join("git");
    if crate::runtime::well_known_bin::find_app_git().is_some_and(|git| git_works(&git)) {
        return Ok(());
    }

    let pinned: Manifest = serde_json::from_str(include_str!("../git.lock.json"))?;
    let asset = asset_for(std::env::consts::ARCH, &pinned.version)
        .context("Unsupported Windows architecture")?;
    let staging = tempfile::tempdir_in(&root)?;
    download_and_stage(BASE, &pinned, &asset, staging.path())?;
    install_staged(staging.path(), &dest, git_works)
}

fn install_staged(staging: &Path, dest: &Path, probe: impl FnOnce(&Path) -> bool) -> Result<()> {
    let previous = if dest.exists() {
        let parent = dest
            .parent()
            .context("Managed MinGit has no parent directory")?;
        let aside = tempfile::tempdir_in(parent)?;
        let backup = aside.path().join("git");
        std::fs::rename(dest, &backup).context("Could not move the previous MinGit aside")?;
        Some((aside, backup))
    } else {
        None
    };

    // Windows can keep an executable mapped briefly after exit. Move the
    // verified tree into place before launching Git for the first time.
    let result: Result<()> = (|| {
        std::fs::rename(staging, dest)
            .context("Could not publish MinGit to its managed directory")?;
        if probe(&dest.join("cmd/git.exe")) {
            return Ok(());
        }
        retract_failed_install(dest, staging)
            .context("The installed MinGit could not run and could not be moved out of the managed directory")?;
        anyhow::bail!("The installed MinGit could not run");
    })();

    let Err(error) = result else {
        return Ok(());
    };
    let Some((aside, backup)) = previous else {
        return Err(error);
    };
    if let Err(restore_error) = std::fs::rename(&backup, dest) {
        let _ = aside.keep();
        return Err(error.context(format!(
            "Could not restore the previous MinGit from {}: {restore_error}",
            backup.display()
        )));
    }
    Err(error)
}

fn retract_failed_install(dest: &Path, staging: &Path) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match std::fs::rename(dest, staging) {
            Err(error)
                if cfg!(windows)
                    // ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION.
                    && matches!(error.raw_os_error(), Some(5 | 32 | 33))
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(250));
            }
            result => return result,
        }
    }
}

fn download_and_stage(base: &str, pinned: &Manifest, asset: &str, dest: &Path) -> Result<()> {
    let sha = pinned
        .assets
        .get(asset)
        .context("No MinGit asset for this architecture")?;
    let version_base = format!("{base}/{}", pinned.version);
    println!("Checking the TeamClu Git mirror");
    let manifest = crate::download_progress::download_with_timeout(
        &format!("{version_base}/manifest.json"),
        Duration::from_secs(15),
    )?;
    let served: Manifest = serde_json::from_slice(&manifest)?;
    anyhow::ensure!(
        served.version == pinned.version && served.assets.get(asset) == Some(sha),
        "MinGit mirror manifest does not match the pinned release"
    );
    let bytes = crate::download_progress::download_with_timeout(
        &format!("{version_base}/{asset}"),
        Duration::from_secs(120),
    )?;
    stage_archive(&bytes, sha, dest)
}

fn stage_archive(bytes: &[u8], sha: &str, dest: &Path) -> Result<()> {
    anyhow::ensure!(
        crate::pi_install::sha256_hex(bytes) == sha,
        "MinGit SHA-256 mismatch"
    );
    println!("Extracting verified MinGit");
    crate::node_install::unpack_zip(bytes, dest, false)?;
    anyhow::ensure!(
        dest.join("cmd/git.exe").is_file(),
        "MinGit archive is missing cmd/git.exe"
    );
    Ok(())
}

fn git_works(git: &Path) -> bool {
    use crate::process_util::CommandNoWindow;
    std::process::Command::new(git)
        .no_window()
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn pinned_release_has_native_windows_assets() {
        let pinned: Manifest = serde_json::from_str(include_str!("../git.lock.json")).unwrap();
        for arch in ["x86_64", "aarch64", "x86"] {
            let asset = asset_for(arch, &pinned.version).unwrap();
            assert_eq!(pinned.assets[&asset].len(), 64);
        }
        assert!(asset_for("riscv64", &pinned.version).is_none());
    }

    fn zip_fixture() -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        zip.start_file("cmd/git.exe", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"fixture").unwrap();
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn verifies_before_extracting_flat_mingit_layout() {
        let bytes = zip_fixture();
        let dir = tempfile::tempdir().unwrap();
        assert!(stage_archive(&bytes, "wrong", dir.path()).is_err());
        assert!(!dir.path().join("cmd").exists());
        stage_archive(&bytes, &crate::pi_install::sha256_hex(&bytes), dir.path()).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("cmd/git.exe")).unwrap(),
            b"fixture"
        );
    }

    #[test]
    fn probes_git_only_after_moving_it_to_the_managed_location() {
        let root = tempfile::tempdir().unwrap();
        let staging = root.path().join("staging");
        let dest = root.path().join("git");
        std::fs::create_dir_all(staging.join("cmd")).unwrap();
        std::fs::write(staging.join("cmd/git.exe"), b"new git").unwrap();

        install_staged(&staging, &dest, |path| {
            assert_eq!(path, dest.join("cmd/git.exe"));
            assert!(
                !staging.exists(),
                "staging must be moved before launching Git"
            );
            std::fs::read(path).unwrap() == b"new git"
        })
        .unwrap();
        assert_eq!(std::fs::read(dest.join("cmd/git.exe")).unwrap(), b"new git");
    }

    #[test]
    fn failed_probe_removes_the_candidate_and_restores_the_previous_directory() {
        let root = tempfile::tempdir().unwrap();
        for had_previous in [false, true] {
            let staging = root.path().join(format!("staging-{had_previous}"));
            let dest = root.path().join(format!("git-{had_previous}"));
            std::fs::create_dir_all(staging.join("cmd")).unwrap();
            std::fs::write(staging.join("cmd/git.exe"), b"broken git").unwrap();
            if had_previous {
                std::fs::create_dir_all(dest.join("cmd")).unwrap();
                std::fs::write(dest.join("cmd/git.exe"), b"previous git").unwrap();
            }

            assert!(install_staged(&staging, &dest, |path| {
                assert_eq!(path, dest.join("cmd/git.exe"));
                assert_eq!(std::fs::read(path).unwrap(), b"broken git");
                false
            })
            .is_err());
            if had_previous {
                assert_eq!(
                    std::fs::read(dest.join("cmd/git.exe")).unwrap(),
                    b"previous git"
                );
            } else {
                assert!(!dest.exists());
            }
        }
    }

    #[test]
    fn installs_archive_from_versioned_mirror() {
        use std::{
            io::{BufRead, BufReader},
            net::TcpListener,
        };

        let zip = zip_fixture();
        let asset = "MinGit-1.0-arm64.zip";
        let sha = crate::pi_install::sha256_hex(&zip);
        let manifest = serde_json::json!({"version": "1.0", "assets": {(asset): sha}});
        let pinned = serde_json::from_value(manifest.clone()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/git", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (file, body) in [
                ("manifest.json", manifest.to_string().into_bytes()),
                (asset, zip),
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(&socket);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert!(line.starts_with(&format!("GET /git/1.0/{file} ")));
                while line != "\r\n" {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                }
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .unwrap();
                socket.write_all(&body).unwrap();
            }
        });
        let dir = tempfile::tempdir().unwrap();
        download_and_stage(&base, &pinned, asset, dir.path()).unwrap();
        server.join().unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("cmd/git.exe")).unwrap(),
            b"fixture"
        );
    }
}
