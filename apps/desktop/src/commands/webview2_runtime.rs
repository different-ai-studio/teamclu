//! Windows login cannot survive an old WebView2: the page's `fetch` fails
//! inside the webview before the request leaves the machine. This module
//! reads the installed runtime and, when it is missing or below
//! [`MIN_WEBVIEW2`], downloads Microsoft's Evergreen bootstrapper and runs it
//! elevated. The running process keeps the old binaries mapped, so the
//! frontend relaunches after a successful install.
//!
//! macOS and Linux do not use WebView2. The commands still exist there and
//! report the runtime as current, so a stray invoke cannot block startup.

use serde::Serialize;

/// Lowest runtime the login `fetch` is known to need. 120 is the line from
/// issue #2115: it covers machines stuck on the 109 generation. Move it if a
/// customer's pre-update version turns out to be something else.
const MIN_WEBVIEW2: (u32, u32, u32, u32) = (120, 0, 0, 0);

/// Microsoft's permanent link for the Evergreen bootstrapper. Small on
/// purpose: the bootstrapper itself downloads the runtime. Native HTTP, not
/// the webview — the webview's `fetch` is what is broken on these machines.
#[cfg(windows)]
const BOOTSTRAPPER_URL: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

#[cfg(windows)]
const PROGRESS_EVENT: &str = "webview2-install-progress";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Webview2RuntimeStatus {
    pub version: Option<String>,
    /// Missing, unreadable, or below [`MIN_WEBVIEW2`].
    pub outdated: bool,
}

#[cfg(windows)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    received: u64,
    total: Option<u64>,
}

/// `109.0.1518.78` → `(109, 0, 1518, 78)`. Fewer than two numeric components
/// is not a version we can trust.
pub fn parse_webview_version(raw: &str) -> Option<(u32, u32, u32, u32)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("unknown") {
        return None;
    }
    let mut parts = [0u32; 4];
    let mut count = 0usize;
    for piece in trimmed.split('.') {
        if count == 4 {
            break;
        }
        if piece.is_empty() || !piece.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        parts[count] = piece.parse().ok()?;
        count += 1;
    }
    if count < 2 {
        return None;
    }
    Some((parts[0], parts[1], parts[2], parts[3]))
}

pub fn version_is_outdated(raw: &str) -> bool {
    match parse_webview_version(raw) {
        Some(version) => version < MIN_WEBVIEW2,
        None => true,
    }
}

fn installed_status() -> Webview2RuntimeStatus {
    #[cfg(windows)]
    {
        match tauri::webview_version() {
            Ok(version) => Webview2RuntimeStatus {
                outdated: version_is_outdated(&version),
                version: Some(version),
            },
            Err(_) => Webview2RuntimeStatus {
                version: None,
                outdated: true,
            },
        }
    }
    #[cfg(not(windows))]
    {
        Webview2RuntimeStatus {
            version: None,
            outdated: false,
        }
    }
}

#[tauri::command]
pub fn webview2_runtime_status() -> Webview2RuntimeStatus {
    installed_status()
}

#[cfg(windows)]
static CANCEL_DOWNLOAD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[cfg(windows)]
static BOOTSTRAPPER_PATH: std::sync::Mutex<Option<std::path::PathBuf>> =
    std::sync::Mutex::new(None);

#[cfg(windows)]
fn bootstrapper_path() -> std::path::PathBuf {
    std::env::temp_dir().join("teamclu-webview2-bootstrapper.exe")
}

#[tauri::command]
pub fn webview2_cancel_download() {
    #[cfg(windows)]
    CANCEL_DOWNLOAD.store(true, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
pub async fn webview2_download_bootstrapper(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("unsupported".to_string())
    }
    #[cfg(windows)]
    {
        download_bootstrapper(app).await
    }
}

#[cfg(windows)]
async fn download_bootstrapper(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Emitter;
    use tokio::io::AsyncWriteExt;

    CANCEL_DOWNLOAD.store(false, std::sync::atomic::Ordering::Relaxed);
    let path = bootstrapper_path();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|_| "download-failed".to_string())?;
    let response = client
        .get(BOOTSTRAPPER_URL)
        .send()
        .await
        .map_err(|_| "download-failed".to_string())?;
    if !response.status().is_success() {
        return Err("download-failed".to_string());
    }
    let final_url = response.url().clone();
    if final_url.scheme() != "https" {
        return Err("download-failed".to_string());
    }
    let total = response.content_length();
    let mut response = response;
    let mut file = tokio::fs::File::create(&path)
        .await
        .map_err(|_| "download-failed".to_string())?;
    let mut received = 0u64;
    loop {
        if CANCEL_DOWNLOAD.load(std::sync::atomic::Ordering::Relaxed) {
            drop(file);
            let _ = tokio::fs::remove_file(&path).await;
            return Err("cancelled".to_string());
        }
        let chunk = response
            .chunk()
            .await
            .map_err(|_| "download-failed".to_string())?;
        let Some(chunk) = chunk else { break };
        received += chunk.len() as u64;
        file.write_all(&chunk)
            .await
            .map_err(|_| "download-failed".to_string())?;
        let _ = app.emit(PROGRESS_EVENT, DownloadProgress { received, total });
    }
    file.flush()
        .await
        .map_err(|_| "download-failed".to_string())?;
    if received == 0 {
        let _ = tokio::fs::remove_file(&path).await;
        return Err("download-failed".to_string());
    }
    *BOOTSTRAPPER_PATH
        .lock()
        .unwrap_or_else(|err| err.into_inner()) = Some(path);
    Ok(())
}

#[tauri::command]
pub async fn webview2_install_bootstrapper() -> Result<String, String> {
    #[cfg(not(windows))]
    {
        Err("unsupported".to_string())
    }
    #[cfg(windows)]
    {
        let path = BOOTSTRAPPER_PATH
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
            .ok_or_else(|| "download-failed".to_string())?;
        let launch = tokio::task::spawn_blocking(move || run_bootstrapper(&path))
            .await
            .map_err(|_| "launch-failed".to_string())?;
        if launch.as_ref().is_err_and(|code| code == "cancelled") {
            return Err("cancelled".to_string());
        }
        // The bootstrapper can return before the runtime on disk has moved,
        // and it can also return a non-zero code after a runtime that is
        // already new enough. The installed version is the only signal that
        // login's fetch will work.
        let status = installed_status();
        if !status.outdated {
            return Ok(status.version.unwrap_or_default());
        }
        match launch {
            Ok(()) => Err("still-outdated".to_string()),
            Err(code) => Err(code),
        }
    }
}

/// `/silent /install` is the Evergreen bootstrapper's documented quiet mode.
/// `runas` is what raises UAC: `CreateProcess` refuses an installer whose
/// manifest requires elevation. `ShellExecuteExW` (not `ShellExecuteW`) is
/// what gives us a process handle to wait on, so the login page can stay on
/// "installing" until Windows is actually done.
#[cfg(windows)]
fn run_bootstrapper(path: &std::path::Path) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, WaitForSingleObject, INFINITE,
    };
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
        SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide(OsStr::new("runas"));
    let file = wide(path.as_os_str());
    let parameters = wide(OsStr::new("/silent /install"));

    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        lpParameters: parameters.as_ptr(),
        nShow: SW_HIDE,
        ..SHELLEXECUTEINFOW::default()
    };

    let launched = unsafe { ShellExecuteExW(&mut info) };
    if launched == 0 {
        let code = unsafe { GetLastError() };
        if code == ERROR_CANCELLED {
            return Err("cancelled".to_string());
        }
        return Err("launch-failed".to_string());
    }

    let handle = info.hProcess;
    if handle.is_null() {
        return Err("launch-failed".to_string());
    }
    let wait = unsafe { WaitForSingleObject(handle, INFINITE) };
    let mut exit_code = 1u32;
    let read = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
    unsafe { CloseHandle(handle) };
    // WAIT_OBJECT_0 is 0. Anything else means we never saw the process end.
    if wait != 0 || read == 0 {
        return Err("launch-failed".to_string());
    }
    // 3010 is ERROR_SUCCESS_REBOOT_REQUIRED: the runtime is in place.
    if exit_code == 0 || exit_code == 3010 {
        return Ok(());
    }
    Err(format!("exit:{exit_code}"))
}

#[cfg(test)]
mod tests {
    use super::{parse_webview_version, version_is_outdated};

    #[test]
    fn parses_a_four_part_runtime_version() {
        assert_eq!(
            parse_webview_version("109.0.1518.78"),
            Some((109, 0, 1518, 78))
        );
        assert_eq!(
            parse_webview_version("  131.0.2903.112  "),
            Some((131, 0, 2903, 112))
        );
    }

    #[test]
    fn rejects_versions_we_cannot_compare() {
        assert_eq!(parse_webview_version(""), None);
        assert_eq!(parse_webview_version("unknown"), None);
        assert_eq!(parse_webview_version("109"), None);
        assert_eq!(parse_webview_version("109.a.1.1"), None);
    }

    #[test]
    fn one_twenty_is_the_line() {
        assert!(version_is_outdated("109.0.1518.78"));
        assert!(version_is_outdated("119.0.0.0"));
        assert!(version_is_outdated(""));
        assert!(version_is_outdated("unknown"));
        assert!(!version_is_outdated("120.0.0.0"));
        assert!(!version_is_outdated("131.0.2903.112"));
    }
}
