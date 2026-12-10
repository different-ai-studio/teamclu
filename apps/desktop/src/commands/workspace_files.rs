use std::path::{Component, Path, PathBuf};

#[derive(Debug, serde::Serialize)]
pub struct WorkspaceDirectoryEntry {
    name: String,
    path: String,
    #[serde(rename = "type")]
    kind: String,
}

fn normalize_absolute_path(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err(format!("Path must be absolute: {}", path.display()));
    }

    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(format!("Path escapes root: {}", path.display()));
                }
            }
            Component::Normal(part) => normalized.push(part),
        }
    }

    Ok(normalized)
}

/// The root every command here reads under must be one the daemon owns: a
/// daemon workspace (or a folder inside one) or the amuxd home. The desktop
/// keeps no workspace of its own, so it cannot vouch for a root itself.
async fn ensure_root(workspace_path: &str) -> Result<(), String> {
    super::daemon_workspaces::ensure_known_root(workspace_path)
        .await
        .map(|_| ())
}

fn resolve_workspace_view_path(workspace_path: &str, path: &str) -> Result<PathBuf, String> {
    let normalized_workspace = normalize_absolute_path(Path::new(workspace_path))?;
    let normalized_target = normalize_absolute_path(Path::new(path))?;

    if !normalized_target.starts_with(&normalized_workspace) {
        return Err(format!(
            "Path is outside workspace view: {}",
            normalized_target.display()
        ));
    }

    Ok(normalized_target)
}

/// Classify a directory entry as `"directory"` or `"file"`, **following
/// symlinks**. Never fails: one entry the listing cannot classify must not
/// take the whole directory down with it.
///
/// `file_type` is the entry's type as the directory enumeration reported it
/// (`DirEntry::file_type`). On Windows that comes from the `FindNextFileW`
/// record and needs no further stat, which matters: a file literally named
/// `nul` (git bash turns `> nul` into one) enumerates fine, but any stat of
/// `D:\ws\nul` fails with ERROR_INVALID_NAME. Classifying by a fresh
/// `symlink_metadata` made that one file fail the whole listing, and the file
/// panel showed an empty workspace (#2154). Only when the enumeration has no
/// type do we stat, and a failed stat degrades to `"file"` with a log line.
///
/// A symlink that resolves to a directory must browse as a directory — e.g. the
/// per-workspace `teamclu-team` link into the daemon's global team dir
/// (`~/.amuxd/teams/<id>/teamclu-team`). When following it fails we still
/// probe `read_dir` before giving up, and log the underlying error so a genuine
/// permission/resolution failure is *visible* instead of being silently
/// mislabeled as a file.
fn classify_entry(
    entry_path: &Path,
    file_type: std::io::Result<std::fs::FileType>,
) -> &'static str {
    let file_type =
        match file_type.or_else(|_| std::fs::symlink_metadata(entry_path).map(|m| m.file_type())) {
            Ok(file_type) => file_type,
            Err(err) => {
                log::warn!(
                    "[workspace_files] cannot read type of '{}', listing it as a file: {err}",
                    entry_path.display()
                );
                return "file";
            }
        };

    if !file_type.is_symlink() {
        return if file_type.is_dir() {
            "directory"
        } else {
            "file"
        };
    }

    // Symlink: classify by the target it resolves to.
    match std::fs::metadata(entry_path) {
        Ok(target_meta) => {
            if target_meta.is_dir() {
                "directory"
            } else {
                "file"
            }
        }
        Err(follow_err) => {
            // Follow failed (dangling, permission, transient). Probe
            // directory-ness directly before falling back to "file".
            if std::fs::read_dir(entry_path).is_ok() {
                "directory"
            } else {
                log::error!(
                    "[workspace_files] symlink '{}' did not resolve: {follow_err}",
                    entry_path.display()
                );
                "file"
            }
        }
    }
}

/// List one directory of a workspace view, as the file tree renders it.
///
/// Off the main thread: Tauri runs a non-`async` command inline in the IPC
/// handler, and `read_dir` plus a `stat` per entry on a network volume or a
/// directory of thousands of files froze the window for the duration. The
/// blocking body lives in [`list_workspace_directory`] so tests can call it
/// without a runtime.
#[tauri::command]
pub async fn read_workspace_directory(
    workspace_path: String,
    path: String,
) -> Result<Vec<WorkspaceDirectoryEntry>, String> {
    ensure_root(&workspace_path).await?;
    tokio::task::spawn_blocking(move || list_workspace_directory(&workspace_path, &path))
        .await
        .map_err(|e| format!("read_workspace_directory task failed: {e}"))?
}

pub(crate) fn list_workspace_directory(
    workspace_path: &str,
    path: &str,
) -> Result<Vec<WorkspaceDirectoryEntry>, String> {
    let target = resolve_workspace_view_path(workspace_path, path)?;
    let entries = std::fs::read_dir(&target)
        .map_err(|e| format!("Failed to read directory '{}': {}", target.display(), e))?;

    let mut result = Vec::new();
    for entry in entries {
        // One unreadable entry is logged and skipped. Failing the listing
        // would hide every other entry in the directory along with it.
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                log::warn!(
                    "[workspace_files] skipping unreadable entry in '{}': {e}",
                    target.display()
                );
                continue;
            }
        };
        let name = entry.file_name().to_string_lossy().to_string();
        let entry_path = target.join(&name);
        let kind = classify_entry(&entry_path, entry.file_type());

        result.push(WorkspaceDirectoryEntry {
            name,
            path: entry_path.to_string_lossy().to_string(),
            kind: kind.to_string(),
        });
    }

    Ok(result)
}

/// Maximum size for a single workspace file read. Files larger than this are
/// rejected instead of blindly buffered into memory on the (blocking) IO thread.
const MAX_WORKSPACE_FILE_BYTES: u64 = 25 * 1024 * 1024; // 25 MiB

/// Reject files above `MAX_WORKSPACE_FILE_BYTES` before reading them, so a
/// pathologically large file cannot exhaust memory or stall the read.
fn guard_file_size(target: &Path) -> Result<(), String> {
    let meta = std::fs::metadata(target)
        .map_err(|e| format!("Failed to stat file '{}': {}", target.display(), e))?;
    if meta.len() > MAX_WORKSPACE_FILE_BYTES {
        return Err(format!(
            "File '{}' is too large to open ({} bytes; limit is {} bytes)",
            target.display(),
            meta.len(),
            MAX_WORKSPACE_FILE_BYTES
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn read_workspace_text_file(
    workspace_path: String,
    path: String,
) -> Result<String, String> {
    ensure_root(&workspace_path).await?;
    let target = resolve_workspace_view_path(&workspace_path, &path)?;
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        guard_file_size(&target)?;
        let bytes = std::fs::read(&target)
            .map_err(|e| format!("Failed to read text file '{}': {}", target.display(), e))?;
        decode_text_or_binary(bytes, &target)
    })
    .await
    .map_err(|e| format!("read task failed: {}", e))?
}

/// Prefix of the error `read_workspace_text_file` returns for a file that is
/// not text. The frontend matches on it to show the "cannot preview" page
/// instead of putting the error message into an editable code editor, which is
/// what every unknown binary extension (heic, key, epub, xmind, …) used to get.
pub const BINARY_FILE_ERROR_PREFIX: &str = "BINARY_FILE:";

/// How far into a file to look for a NUL byte. Git uses the same 8000-byte
/// window; text in any encoding we would display never contains NUL.
const BINARY_SNIFF_BYTES: usize = 8000;

fn decode_text_or_binary(bytes: Vec<u8>, target: &Path) -> Result<String, String> {
    let head = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
    if head.contains(&0) {
        return Err(format!(
            "{BINARY_FILE_ERROR_PREFIX} '{}' is a binary file",
            target.display()
        ));
    }
    String::from_utf8(bytes).map_err(|_| {
        format!(
            "{BINARY_FILE_ERROR_PREFIX} '{}' is not UTF-8 text",
            target.display()
        )
    })
}

/// Grant the asset protocol access to exactly one file and return the path to
/// hand to `convertFileSrc`.
///
/// SEC-2 / ADR-0009 keep `assetProtocol.scope` empty. Instead of a static set
/// of roots, each file is admitted here at the moment the user opens it, after
/// the same workspace-view check `read_workspace_binary_file` applies — so the
/// asset protocol reaches nothing that command could not already read. The
/// grant is in memory and gone on restart; the viewer asks again every time.
///
/// Used for what base64 handles badly: PDF and Office files (no 1.33× copy and
/// byte-by-byte decode on the UI thread) and audio/video (streamed with Range
/// requests, so no size cap).
#[tauri::command]
pub async fn allow_workspace_preview_file(
    app: tauri::AppHandle,
    workspace_path: String,
    path: String,
) -> Result<String, String> {
    use tauri::Manager as _;

    ensure_root(&workspace_path).await?;
    let target = resolve_workspace_view_path(&workspace_path, &path)?;
    let canonical = tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
        let meta = std::fs::metadata(&target)
            .map_err(|e| format!("Failed to stat file '{}': {}", target.display(), e))?;
        if !meta.is_file() {
            return Err(format!("Not a file: {}", target.display()));
        }
        // The protocol canonicalizes each request path before matching, so the
        // grant has to be on the canonical path too (a team-documents symlink
        // resolves into ~/.amuxd).
        std::fs::canonicalize(&target)
            .map_err(|e| format!("Failed to resolve '{}': {}", target.display(), e))
    })
    .await
    .map_err(|e| format!("preview task failed: {}", e))??;

    app.asset_protocol_scope()
        .allow_file(&canonical)
        .map_err(|e| format!("Failed to allow preview: {}", e))?;
    Ok(canonical.to_string_lossy().to_string())
}

/// Render a Quick Look thumbnail (first page / slide) of a file as PNG base64.
///
/// For formats no JavaScript library renders faithfully — pptx, legacy
/// doc/xls/ppt, Keynote/Numbers/Pages. macOS only; elsewhere it errors and the
/// viewer falls back to "open with default app".
#[tauri::command]
pub async fn quicklook_thumbnail(
    workspace_path: String,
    path: String,
    size: Option<u32>,
) -> Result<String, String> {
    ensure_root(&workspace_path).await?;
    let target = resolve_workspace_view_path(&workspace_path, &path)?;
    let size = size.unwrap_or(1600).clamp(256, 4096);
    tokio::task::spawn_blocking(move || quicklook_thumbnail_blocking(&target, size))
        .await
        .map_err(|e| format!("thumbnail task failed: {}", e))?
}

#[cfg(target_os = "macos")]
fn quicklook_thumbnail_blocking(target: &Path, size: u32) -> Result<String, String> {
    use base64::Engine as _;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    if !target.is_file() {
        return Err(format!("Not a file: {}", target.display()));
    }
    let out_dir = tempfile::tempdir().map_err(|e| format!("tempdir failed: {}", e))?;
    let mut child = Command::new("/usr/bin/qlmanage")
        .arg("-t")
        .arg("-s")
        .arg(size.to_string())
        .arg("-o")
        .arg(out_dir.path())
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to run qlmanage: {}", e))?;

    // qlmanage can hang on a generator that never answers; do not let it hold
    // a blocking thread forever.
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Quick Look timed out".to_string());
            }
            Err(e) => return Err(format!("qlmanage failed: {}", e)),
        }
    }

    // qlmanage names the output `<file name>.png`; read whatever it wrote
    // rather than rebuild that name (and its Unicode normalization).
    let png = std::fs::read_dir(out_dir.path())
        .map_err(|e| format!("Failed to read thumbnail dir: {}", e))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|p| p.extension().is_some_and(|ext| ext == "png"))
        .ok_or_else(|| "Quick Look produced no thumbnail".to_string())?;
    let bytes = std::fs::read(&png).map_err(|e| format!("Failed to read thumbnail: {}", e))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[cfg(not(target_os = "macos"))]
fn quicklook_thumbnail_blocking(_target: &Path, _size: u32) -> Result<String, String> {
    Err("Quick Look is only available on macOS".to_string())
}

/// Open the system Quick Look panel for a file (full document, every page).
/// macOS only.
#[tauri::command]
pub async fn quicklook_open(workspace_path: String, path: String) -> Result<(), String> {
    ensure_root(&workspace_path).await?;
    let target = resolve_workspace_view_path(&workspace_path, &path)?;
    quicklook_open_impl(&target)
}

#[cfg(target_os = "macos")]
fn quicklook_open_impl(target: &Path) -> Result<(), String> {
    use std::process::{Command, Stdio};

    if !target.is_file() {
        return Err(format!("Not a file: {}", target.display()));
    }
    let mut child = Command::new("/usr/bin/qlmanage")
        .arg("-p")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to run qlmanage: {}", e))?;
    // It runs until the user closes the panel; reap it off-thread so it does
    // not linger as a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn quicklook_open_impl(_target: &Path) -> Result<(), String> {
    Err("Quick Look is only available on macOS".to_string())
}

/// Returns the file base64-encoded, not as `Vec<u8>`.
///
/// PERF-16: a `Vec<u8>` crosses the IPC boundary as a JSON array of decimal
/// numbers — `[137,80,78,71,…]`, three to four bytes of wire and one JS number
/// per byte of file — and every caller's next move was to base64 it anyway for
/// a `data:` URL. Encoding here makes the payload ~1.33× the file instead of
/// ~4×, and hands the webview a string it can use directly.
#[tauri::command]
pub async fn read_workspace_binary_file(
    workspace_path: String,
    path: String,
) -> Result<String, String> {
    ensure_root(&workspace_path).await?;
    use base64::Engine as _;

    let target = resolve_workspace_view_path(&workspace_path, &path)?;
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        guard_file_size(&target)?;
        let bytes = std::fs::read(&target)
            .map_err(|e| format!("Failed to read binary file '{}': {}", target.display(), e))?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| format!("read task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_read_flags_nul_bytes_as_binary() {
        let err = decode_text_or_binary(vec![b'P', b'K', 0, 3], Path::new("/w/a.key")).unwrap_err();
        assert!(err.starts_with(BINARY_FILE_ERROR_PREFIX), "{err}");
    }

    #[test]
    fn text_read_flags_invalid_utf8_as_binary() {
        let err =
            decode_text_or_binary(vec![0xff, 0xfe, b'a'], Path::new("/w/a.heic")).unwrap_err();
        assert!(err.starts_with(BINARY_FILE_ERROR_PREFIX), "{err}");
    }

    #[test]
    fn text_read_passes_utf8_through() {
        let text =
            decode_text_or_binary("你好, a".as_bytes().to_vec(), Path::new("/w/a.txt")).unwrap();
        assert_eq!(text, "你好, a");
    }

    #[test]
    fn rejects_paths_outside_workspace_view() {
        let workspace = "/tmp/workspace";
        let result = list_workspace_directory(workspace, "/tmp/other");

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("outside workspace view"));
    }

    #[cfg(unix)]
    #[test]
    fn lists_files_inside_symlinked_directory_using_view_path() {
        use std::os::unix::fs::symlink;

        let workspace = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        std::fs::write(external.path().join("README.md"), "linked content").unwrap();
        symlink(external.path(), workspace.path().join("linked-dir")).unwrap();

        let entries = list_workspace_directory(
            &workspace.path().to_string_lossy(),
            &workspace.path().join("linked-dir").to_string_lossy(),
        )
        .unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "README.md");
        assert_eq!(entries[0].kind, "file");
        assert_eq!(
            entries[0].path,
            workspace
                .path()
                .join("linked-dir")
                .join("README.md")
                .to_string_lossy()
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolves_symlinked_directory_entries_as_directories() {
        use std::os::unix::fs::symlink;

        let workspace = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        symlink(external.path(), workspace.path().join("linked-dir")).unwrap();

        let entries = list_workspace_directory(
            &workspace.path().to_string_lossy(),
            &workspace.path().to_string_lossy(),
        )
        .unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "linked-dir");
        assert_eq!(entries[0].kind, "directory");
    }

    #[cfg(unix)]
    #[test]
    fn dangling_symlink_classifies_as_file_without_erroring() {
        use std::os::unix::fs::symlink;

        let workspace = tempfile::tempdir().unwrap();
        // Target does not exist: the follow (`metadata`) fails and the
        // `read_dir` probe also fails, so it falls back to "file" — but the
        // listing itself must still succeed.
        symlink(
            workspace.path().join("does-not-exist"),
            workspace.path().join("broken-link"),
        )
        .unwrap();

        let entries = list_workspace_directory(
            &workspace.path().to_string_lossy(),
            &workspace.path().to_string_lossy(),
        )
        .unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "broken-link");
        assert_eq!(entries[0].kind, "file");
    }

    #[test]
    fn entry_whose_type_cannot_be_read_classifies_as_file() {
        // Neither the enumeration nor a stat can type it (the Windows `nul`
        // case, #2154): it lists as a file instead of failing the listing.
        let workspace = tempfile::tempdir().unwrap();
        let kind = classify_entry(
            &workspace.path().join("cannot-stat"),
            Err(std::io::Error::other("enumeration has no type")),
        );
        assert_eq!(kind, "file");
    }

    #[test]
    fn classifies_by_enumerated_type_without_a_stat() {
        // The path does not exist, so a stat would fail: the enumerated type
        // alone has to decide.
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir(workspace.path().join("real-dir")).unwrap();
        let dir_type = std::fs::symlink_metadata(workspace.path().join("real-dir"))
            .unwrap()
            .file_type();
        assert_eq!(
            classify_entry(&workspace.path().join("gone"), Ok(dir_type)),
            "directory"
        );
    }

    /// The reported case itself: a file literally named `nul`, which Win32
    /// cannot stat by its plain path, must not empty the listing.
    #[cfg(windows)]
    #[test]
    fn reserved_name_file_does_not_fail_the_listing() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join("AGENTS.md"), "x").unwrap();
        // Only a verbatim (`\\?\`) path can create a file named `nul`.
        let verbatim = format!(r"\\?\{}\nul", workspace.path().display());
        std::fs::write(&verbatim, "found no py").unwrap();

        let mut names: Vec<_> = list_workspace_directory(
            &workspace.path().to_string_lossy(),
            &workspace.path().to_string_lossy(),
        )
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
        names.sort();
        assert_eq!(names, ["AGENTS.md", "nul"]);

        std::fs::remove_file(&verbatim).unwrap();
    }
}
