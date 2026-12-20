//! Install the pinned MinGit release into the branded daemon cache.
use std::{collections::BTreeMap, path::Path, time::Duration};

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
    anyhow::ensure!(
        git_works(&staging.path().join("cmd/git.exe")),
        "The staged MinGit cannot run"
    );
    if dest.exists() {
        let aside = tempfile::tempdir_in(&root)?;
        let backup = aside.path().join("git");
        std::fs::rename(&dest, &backup)?;
        if let Err(error) = std::fs::rename(staging.path(), &dest) {
            if std::fs::rename(&backup, &dest).is_err() {
                let _ = aside.keep();
            }
            return Err(error.into());
        }
    } else {
        std::fs::rename(staging.path(), &dest)?;
    }
    Ok(())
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
