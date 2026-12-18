//! Capability-pack CLIs, installed with amuxd's own Node.
//!
//! A pack names an exact npm package (`@wecom/cli@1.3.4`). This module runs
//! `node npm-cli.js install --prefix <cache>/tools/<key>/<version>` and links
//! the package bin into `<cache>/tools/bin`, which is placed on the agent
//! PATH just after the managed Node. Nothing is installed with `npm -g`, and
//! nothing here upgrades a connector that is already at its locked version.
//!
//! Login state stays in the CLI's own files (`~/.config/wecom/credentials.enc`
//! for wecom-cli). The daemon only runs the pack's check and login argv.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use teamclu_runtime_env::version::{parse_semver, version_ge};

use crate::process_util::CommandNoWindow;

const INSTALL_FILE: &str = "install.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectorSpec {
    pub key: String,
    pub npm_package: String,
    pub locked_version: String,
    pub detect_bin: String,
    pub detect_args: Vec<String>,
    pub min_version: String,
    pub login_check_args: Vec<String>,
    pub login_args: Vec<String>,
    pub login_mode: LoginMode,
    pub registry_url: Option<String>,
}

const QR_FLAG: &str = "--output-qrcode";

/// How a member signs a connector in. Mirrors the catalog's `loginMode`
/// (`services/fc/src/lib/validation/capability-pack.ts`); the daemon checks
/// the argv against it again because it is the one spawning the process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginMode {
    None,
    Qrcode,
    Browser,
    DeviceCode,
    Token,
}

impl LoginMode {
    /// The mode of a connector written before `loginMode` existed.
    pub fn derive(login_check_args: &[String], login_args: &[String]) -> Self {
        match login_args.last() {
            None if login_check_args.is_empty() => Self::None,
            None => Self::Token,
            Some(last) if last == QR_FLAG => Self::Qrcode,
            Some(_) => Self::Browser,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Qrcode => "qrcode",
            Self::Browser => "browser",
            Self::DeviceCode => "device_code",
            Self::Token => "token",
        }
    }

    fn is_interactive(self) -> bool {
        matches!(self, Self::Qrcode | Self::Browser | Self::DeviceCode)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct InstallRecord {
    npm_package: String,
    version: String,
    source: String,
    registry: String,
    installed_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStatus {
    pub status: String,
    pub installed_version: Option<String>,
    pub update_available: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeFacts {
    pub installed_version: Option<String>,
    pub reported_version: Option<String>,
    pub min_version: String,
    pub locked_version: String,
    /// `None` when the pack declares no login check.
    pub login_stdout: Option<String>,
    pub login_ok: bool,
}

pub fn tools_root() -> PathBuf {
    crate::config::layout::cache_dir().join("tools")
}

pub fn tool_bin_dir(root: &Path) -> PathBuf {
    root.join("bin")
}

fn prefix_dir(root: &Path, key: &str, version: &str) -> PathBuf {
    root.join(key).join(version)
}

/// `path` with the managed tools bin inserted after the first entry.
///
/// The first entry is the managed Node directory when this wraps
/// [`crate::runtime::well_known_bin::augmented_path_led_by`]. Keeping Node
/// ahead of the tools bin is what makes a `#!/usr/bin/env node` shim run on
/// amuxd's Node. The tools bin still precedes the inherited PATH, so a
/// managed `wecom-cli` wins over a global `npm -g` copy.
pub fn with_managed_tool_bin(path: std::ffi::OsString) -> std::ffi::OsString {
    let dir = tool_bin_dir(&tools_root());
    let mut parts: Vec<PathBuf> = std::env::split_paths(&path).collect();
    if parts.iter().any(|part| part == &dir) {
        return path;
    }
    let index = usize::from(!parts.is_empty());
    parts.insert(index, dir);
    std::env::join_paths(parts).unwrap_or(path)
}

pub fn validate_spec(spec: &ConnectorSpec) -> Result<(), String> {
    validate_key(&spec.key)?;
    validate_npm_package(&spec.npm_package)?;
    validate_semver(&spec.locked_version)?;
    validate_semver(&spec.min_version)?;
    validate_bin(&spec.detect_bin)?;
    validate_argv(&spec.detect_args)?;
    if spec.detect_args.is_empty() {
        return Err("detectArgs must not be empty".into());
    }
    validate_argv(&spec.login_check_args)?;
    validate_argv(&spec.login_args)?;
    validate_login_mode(spec)?;
    if let Some(url) = &spec.registry_url {
        validate_registry(url)?;
    }
    Ok(())
}

fn validate_login_mode(spec: &ConnectorSpec) -> Result<(), String> {
    let mode = spec.login_mode.as_str();
    let ends_with_qr = spec.login_args.last().is_some_and(|arg| arg == QR_FLAG);
    match spec.login_mode {
        LoginMode::None => {
            if !spec.login_args.is_empty() || !spec.login_check_args.is_empty() {
                return Err("loginMode none must have empty loginArgs and loginCheckArgs".into());
            }
        }
        LoginMode::Token => {
            if !spec.login_args.is_empty() {
                return Err("loginMode token must have empty loginArgs".into());
            }
        }
        LoginMode::Qrcode => {
            if !ends_with_qr {
                return Err(format!(
                    "loginMode qrcode must have loginArgs ending in {QR_FLAG}"
                ));
            }
        }
        LoginMode::Browser | LoginMode::DeviceCode => {
            if spec.login_args.is_empty() {
                return Err(format!("loginMode {mode} must have loginArgs"));
            }
            if ends_with_qr {
                return Err(format!(
                    "loginArgs ending in {QR_FLAG} must use loginMode qrcode"
                ));
            }
        }
    }
    if spec.login_mode.is_interactive() && spec.login_check_args.is_empty() {
        return Err(format!("loginMode {mode} must have loginCheckArgs"));
    }
    Ok(())
}

fn validate_key(key: &str) -> Result<(), String> {
    if is_slug(key) {
        Ok(())
    } else {
        Err("connector key must be lowercase letters, digits and hyphens".into())
    }
}

fn is_slug(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit() => {}
        _ => return false,
    }
    value.len() <= 64 && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn validate_npm_package(name: &str) -> Result<(), String> {
    let (scope, pkg) = match name.strip_prefix('@') {
        Some(rest) => {
            let Some((scope, pkg)) = rest.split_once('/') else {
                return Err(format!("npm package is not an exact name: {name}"));
            };
            (Some(scope), pkg)
        }
        None => (None, name),
    };
    let ok = |part: &str| {
        let mut chars = part.chars();
        matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
            && part.chars().all(|c| {
                c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')
            })
    };
    if scope.is_some_and(|s| !ok(s)) || !ok(pkg) || pkg.is_empty() {
        return Err(format!("npm package is not an exact name: {name}"));
    }
    Ok(())
}

fn validate_semver(value: &str) -> Result<(), String> {
    let core = value.split_once('-').map(|(c, _)| c).unwrap_or(value);
    let mut parts = core.split('.');
    let nums = [parts.next(), parts.next(), parts.next()];
    let valid = nums.iter().all(|part| {
        part.is_some_and(|p| {
            !p.is_empty()
                && p.chars().all(|c| c.is_ascii_digit())
                && (p == "0" || !p.starts_with('0'))
        })
    }) && parts.next().is_none()
        && value
            .split_once('-')
            .map(|(_, pre)| {
                !pre.is_empty()
                    && pre
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
            })
            .unwrap_or(true);
    if valid {
        Ok(())
    } else {
        Err(format!(
            "version must be an exact semver, not a range: {value}"
        ))
    }
}

fn validate_bin(name: &str) -> Result<(), String> {
    let mut chars = name.chars();
    let ok = matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
        && name.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if ok {
        Ok(())
    } else {
        Err("detectBin must be a command name, not a path".into())
    }
}

fn validate_argv(args: &[String]) -> Result<(), String> {
    if args.len() > 16 {
        return Err("too many arguments".into());
    }
    for arg in args {
        if arg.is_empty() || arg.len() > 200 || arg.chars().any(|c| c.is_control()) {
            return Err("arguments must be short strings without control characters".into());
        }
    }
    Ok(())
}

fn validate_registry(url: &str) -> Result<(), String> {
    if url == "https://registry.npmjs.org" || url == "https://registry.npmmirror.com" {
        Ok(())
    } else {
        Err("registryUrl must be registry.npmjs.org or registry.npmmirror.com".into())
    }
}

pub fn npm_install_args(prefix: &Path, package: &str, version: &str) -> Vec<String> {
    vec![
        "install".into(),
        "--prefix".into(),
        prefix.display().to_string(),
        "--no-fund".into(),
        "--no-audit".into(),
        "--omit=dev".into(),
        format!("{package}@{version}"),
    ]
}

/// Args actually executed. A QR login's trailing `--output-qrcode` receives
/// the managed PNG path, and a noninteractive QR login does not also open a
/// browser. Browser and device-code logins run exactly as declared.
pub fn login_command_args(mode: LoginMode, declared: &[String], qr_path: &Path) -> Vec<String> {
    let mut args = declared.to_vec();
    if mode != LoginMode::Qrcode {
        return args;
    }
    if args.last().is_some_and(|arg| arg == QR_FLAG) {
        args.push(qr_path.display().to_string());
    }
    if args.iter().any(|arg| arg == "--noninteractive")
        && !args.iter().any(|arg| arg == "--no-browser")
    {
        args.push("--no-browser".into());
    }
    args
}

pub fn classify(facts: &ProbeFacts) -> ConnectorStatus {
    let version = facts
        .reported_version
        .clone()
        .or_else(|| facts.installed_version.clone());
    let Some(version) = version else {
        return ConnectorStatus {
            status: "not_installed".into(),
            installed_version: None,
            update_available: false,
            detail: None,
        };
    };
    let update_available = version_older(&version, &facts.locked_version);
    if !version_ge(&version, &facts.min_version) {
        return ConnectorStatus {
            status: "version_too_low".into(),
            installed_version: Some(version),
            update_available,
            detail: Some(format!("installed version is below {}", facts.min_version)),
        };
    }
    if let Some(stdout) = &facts.login_stdout {
        let line = stdout
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("")
            .trim();
        // Feishu `auth status --verify` exits 0 once the app exists, even when
        // no user has signed in. That bot-only state is still signed out.
        let user_missing = stdout.contains("no user logged in")
            || stdout.contains("User identity: missing");
        let logged_in = !user_missing
            && (line == "authorized" || (facts.login_ok && line != "unauthorized"));
        if !logged_in {
            return ConnectorStatus {
                status: "not_logged_in".into(),
                installed_version: Some(version),
                update_available,
                detail: Some(line.to_string()).filter(|s| !s.is_empty()),
            };
        }
    }
    ConnectorStatus {
        status: "available".into(),
        installed_version: Some(version),
        update_available,
        detail: None,
    }
}

fn version_older(have: &str, want: &str) -> bool {
    match (parse_semver(have), parse_semver(want)) {
        (Some(h), Some(w)) => h < w,
        _ => false,
    }
}

fn read_record(path: &Path) -> Option<InstallRecord> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn current_version(root: &Path, key: &str) -> Option<String> {
    let text = fs::read_to_string(root.join(key).join("current")).ok()?;
    let version = text.trim().to_string();
    (!version.is_empty()).then_some(version)
}

fn bin_in(dir: &Path, name: &str) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) {
        vec![
            format!("{name}.cmd"),
            format!("{name}.exe"),
            name.to_string(),
        ]
    } else {
        vec![name.to_string()]
    };
    names.into_iter().map(|n| dir.join(n)).find(|p| p.is_file())
}

fn installed_bin(root: &Path, key: &str, version: &str, detect_bin: &str) -> Option<PathBuf> {
    bin_in(
        &prefix_dir(root, key, version)
            .join("node_modules")
            .join(".bin"),
        detect_bin,
    )
    .or_else(|| bin_in(&tool_bin_dir(root), detect_bin))
}

pub fn link_bin(source: &Path, bin_dir: &Path, name: &str) -> std::io::Result<()> {
    fs::create_dir_all(bin_dir)?;
    let dest = if cfg!(windows) {
        bin_dir.join(format!("{name}.cmd"))
    } else {
        bin_dir.join(name)
    };
    if dest.exists() || dest.symlink_metadata().is_ok() {
        let _ = fs::remove_file(&dest);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, &dest)?;
    }
    #[cfg(windows)]
    {
        let body = format!("@echo off\r\n\"{}\" %*\r\n", source.display());
        fs::write(&dest, body)?;
    }
    Ok(())
}

fn child_path() -> std::ffi::OsString {
    let node = crate::node_install::node_binary();
    with_managed_tool_bin(crate::runtime::well_known_bin::augmented_path_led_by(
        node.parent(),
    ))
}

fn run_bin(bin: &Path, args: &[String], timeout: Duration) -> Result<(bool, String), String> {
    let mut child = std::process::Command::new(bin)
        .no_window()
        .args(args)
        .env("PATH", child_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to run {}: {e}", bin.display()))?;
    let started = std::time::Instant::now();
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("failed to wait {}: {e}", bin.display()))?
        {
            let mut out = String::new();
            if let Some(mut stdout) = child.stdout.take() {
                let _ = stdout.read_to_string(&mut out);
            }
            if out.trim().is_empty() {
                if let Some(mut stderr) = child.stderr.take() {
                    let _ = stderr.read_to_string(&mut out);
                }
            }
            return Ok((status.success(), out));
        }
        if started.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{} timed out", bin.display()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub fn probe_in(root: &Path, spec: &ConnectorSpec) -> ConnectorStatus {
    let installed = current_version(root, &spec.key);
    let bin = installed
        .as_deref()
        .and_then(|version| installed_bin(root, &spec.key, version, &spec.detect_bin));
    let (reported, bin_ok) = match &bin {
        Some(bin) => match run_bin(bin, &spec.detect_args, Duration::from_secs(15)) {
            Ok((ok, out)) if ok => (parse_semver(&out).map(|_| out_version(&out)), true),
            _ => (None, false),
        },
        None => (None, false),
    };
    if !bin_ok {
        // Files can be on disk while the command still exits (a missing
        // optional platform package, a half-written bin). Say so, so Install
        // again repairs it instead of looking like the CLI was never there.
        let detail = bin
            .as_ref()
            .map(|_| "installed files are present, but the version check failed".to_string());
        return ConnectorStatus {
            status: "not_installed".into(),
            installed_version: None,
            update_available: false,
            detail,
        };
    }
    let reported_version = reported.or_else(|| installed.clone());
    let (login_stdout, login_ok) = if spec.login_check_args.is_empty() {
        (None, true)
    } else if let Some(bin) = &bin {
        match run_bin(bin, &spec.login_check_args, Duration::from_secs(20)) {
            Ok((ok, out)) => (Some(out), ok),
            Err(err) => (Some(err), false),
        }
    } else {
        (Some(String::new()), false)
    };
    classify(&ProbeFacts {
        installed_version: installed,
        reported_version,
        min_version: spec.min_version.clone(),
        locked_version: spec.locked_version.clone(),
        login_stdout,
        login_ok,
    })
}

fn out_version(output: &str) -> String {
    parse_semver(output)
        .map(|(major, minor, patch)| format!("{major}.{minor}.{patch}"))
        .unwrap_or_else(|| output.trim().to_string())
}

fn already_installed(root: &Path, spec: &ConnectorSpec) -> bool {
    let Some(version) = current_version(root, &spec.key) else {
        return false;
    };
    if version != spec.locked_version {
        return false;
    }
    let record = read_record(&prefix_dir(root, &spec.key, &version).join(INSTALL_FILE));
    record.is_some_and(|r| r.version == spec.locked_version && r.npm_package == spec.npm_package)
        && installed_bin(root, &spec.key, &version, &spec.detect_bin).is_some()
}

fn registry_for(spec: &ConnectorSpec, cmd: &mut tokio::process::Command) -> String {
    if let Some(url) = &spec.registry_url {
        cmd.env("NPM_CONFIG_REGISTRY", url);
        return url.clone();
    }
    match crate::pi_install::registry_source() {
        crate::pi_install::RegistrySource::Mirror(url) => {
            cmd.env("NPM_CONFIG_REGISTRY", url);
            url.to_string()
        }
        _ => "https://registry.npmjs.org".into(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    pub version: String,
    pub registry: String,
    pub already_present: bool,
}

/// An install that is already on disk and whose detect command runs.
///
/// `None` means npm should run: nothing is there, or the files are there but
/// the version check fails. Reporting `alreadyPresent` in that second case
/// left the member stuck on "Not installed" with Install doing nothing.
fn present_install(root: &Path, spec: &ConnectorSpec) -> Option<InstallOutcome> {
    if !already_installed(root, spec) || !detect_runs(root, spec) {
        return None;
    }
    let registry =
        read_record(&prefix_dir(root, &spec.key, &spec.locked_version).join(INSTALL_FILE))
            .map(|r| r.registry)
            .unwrap_or_else(|| "npm".into());
    Some(InstallOutcome {
        version: spec.locked_version.clone(),
        registry,
        already_present: true,
    })
}

fn detect_runs(root: &Path, spec: &ConnectorSpec) -> bool {
    let Some(version) = current_version(root, &spec.key) else {
        return false;
    };
    let Some(bin) = installed_bin(root, &spec.key, &version, &spec.detect_bin) else {
        return false;
    };
    matches!(
        run_bin(&bin, &spec.detect_args, Duration::from_secs(15)),
        Ok((true, _))
    )
}

pub async fn install_in(root: &Path, spec: &ConnectorSpec) -> Result<InstallOutcome, String> {
    validate_spec(spec)?;
    if let Some(outcome) = present_install(root, spec) {
        return Ok(outcome);
    }
    let node = crate::node_install::node_binary();
    if !node.is_file() {
        return Err(format!(
            "managed Node is not installed ({})",
            node.display()
        ));
    }
    let npm = crate::node_install::npm_cli_for(&node);
    if !npm.is_file() {
        return Err(format!("managed npm is not installed ({})", npm.display()));
    }
    let prefix = prefix_dir(root, &spec.key, &spec.locked_version);
    fs::create_dir_all(&prefix).map_err(|e| e.to_string())?;
    let mut cmd = tokio::process::Command::new(&node);
    cmd.no_window();
    cmd.arg(&npm);
    cmd.args(npm_install_args(
        &prefix,
        &spec.npm_package,
        &spec.locked_version,
    ));
    cmd.env("PATH", child_path());
    cmd.current_dir(&prefix);
    let registry = registry_for(spec, &mut cmd);
    let output = tokio::time::timeout(Duration::from_secs(300), cmd.output())
        .await
        .map_err(|_| "npm install timed out".to_string())?
        .map_err(|e| format!("npm install failed to start: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let tail: String = err
            .chars()
            .rev()
            .take(500)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return Err(format!("npm install exited {}: {tail}", output.status));
    }
    let source = installed_bin(root, &spec.key, &spec.locked_version, &spec.detect_bin)
        .ok_or_else(|| format!("npm install did not produce {}", spec.detect_bin))?;
    link_bin(&source, &tool_bin_dir(root), &spec.detect_bin).map_err(|e| e.to_string())?;
    let record = InstallRecord {
        npm_package: spec.npm_package.clone(),
        version: spec.locked_version.clone(),
        source: "npm".into(),
        registry: registry.clone(),
        installed_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    };
    fs::write(
        prefix.join(INSTALL_FILE),
        serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::write(root.join(&spec.key).join("current"), &spec.locked_version)
        .map_err(|e| e.to_string())?;
    Ok(InstallOutcome {
        version: spec.locked_version.clone(),
        registry,
        already_present: false,
    })
}

pub fn remove_in(root: &Path, key: &str) -> Result<(), String> {
    validate_key(key)?;
    let dir = root.join(key);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    let bin_dir = tool_bin_dir(root);
    if let Ok(entries) = fs::read_dir(&bin_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let points_here = fs::read_link(&path)
                .ok()
                .is_some_and(|target| target.starts_with(&dir))
                || fs::read_to_string(&path)
                    .ok()
                    .is_some_and(|body| body.contains(&dir.display().to_string()));
            if points_here {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginView {
    pub id: String,
    pub login_mode: LoginMode,
    pub state: String,
    pub exit_code: Option<i32>,
    /// stdout and stderr interleaved as they arrive, ANSI escapes removed and
    /// `\r` redraws collapsed. Updated while the login is still running,
    /// because a device-code login prints the code and then waits.
    pub output: String,
    pub qr_png_base64: Option<String>,
}

/// Login runs longer than this are killed. Feishu's device code stays valid
/// for about 10 minutes; killing the poll earlier invalidates a code the
/// user may already have scanned.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);
/// Bytes of login output kept; older output is dropped from the front.
const LOGIN_OUTPUT_CAP: usize = 16 * 1024;
/// Exited sessions are forgotten this long after they end.
const LOGIN_SESSION_TTL: Duration = Duration::from_secs(600);
/// How long to keep draining pipes after the login exits. A browser the CLI
/// launched can inherit them and keep them open indefinitely.
const LOGIN_DRAIN_GRACE: Duration = Duration::from_secs(2);

struct LoginSession {
    login_mode: LoginMode,
    qr_path: PathBuf,
    state: String,
    exit_code: Option<i32>,
    output: Vec<u8>,
    cancel_requested: bool,
    finished_at: Option<std::time::Instant>,
}

type LoginSessions = std::sync::Mutex<std::collections::HashMap<String, LoginSession>>;

fn login_sessions() -> &'static LoginSessions {
    static SESSIONS: std::sync::OnceLock<LoginSessions> = std::sync::OnceLock::new();
    SESSIONS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn append_login_output(id: &str, chunk: &[u8]) {
    let Ok(mut map) = login_sessions().lock() else {
        return;
    };
    let Some(session) = map.get_mut(id) else {
        return;
    };
    session.output.extend_from_slice(chunk);
    if session.output.len() > LOGIN_OUTPUT_CAP {
        let excess = session.output.len() - LOGIN_OUTPUT_CAP;
        session.output.drain(..excess);
    }
}

fn spawn_login_reader(
    id: String,
    mut pipe: impl Read + Send + 'static,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => append_login_output(&id, &buf[..n]),
            }
        }
    })
}

pub fn start_login_in(root: &Path, spec: &ConnectorSpec) -> Result<String, String> {
    validate_spec(spec)?;
    if !spec.login_mode.is_interactive() {
        return Err(format!(
            "loginMode {} has no interactive login",
            spec.login_mode.as_str()
        ));
    }
    let version =
        current_version(root, &spec.key).ok_or_else(|| "connector is not installed".to_string())?;
    let bin = installed_bin(root, &spec.key, &version, &spec.detect_bin)
        .ok_or_else(|| "connector is not installed".to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let qr_dir = root.join("login");
    fs::create_dir_all(&qr_dir).map_err(|e| e.to_string())?;
    let qr_path = qr_dir.join(format!("{id}.png"));
    let args = login_command_args(spec.login_mode, &spec.login_args, &qr_path);
    let mut command = std::process::Command::new(&bin);
    command
        .no_window()
        .args(&args)
        .env("PATH", child_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Its own process group, so cancel and the timeout reach the CLI the
    // wrapper spawns. `@wecom/cli` runs the native binary with execFileSync;
    // killing only the Node parent leaves that binary, and the next scan
    // starts a second QR session beside it.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to start login: {e}"))?;
    {
        let mut map = login_sessions().lock().map_err(|e| e.to_string())?;
        map.retain(|_, session| {
            session
                .finished_at
                .is_none_or(|at| at.elapsed() < LOGIN_SESSION_TTL)
        });
        map.insert(
            id.clone(),
            LoginSession {
                login_mode: spec.login_mode,
                qr_path: qr_path.clone(),
                state: "running".into(),
                exit_code: None,
                output: Vec::new(),
                cancel_requested: false,
                finished_at: None,
            },
        );
    }
    let readers: Vec<_> = [
        child
            .stdout
            .take()
            .map(|pipe| spawn_login_reader(id.clone(), pipe)),
        child
            .stderr
            .take()
            .map(|pipe| spawn_login_reader(id.clone(), pipe)),
    ]
    .into_iter()
    .flatten()
    .collect();
    let id_for_thread = id.clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let cancelled = || {
            login_sessions()
                .lock()
                .ok()
                .and_then(|map| map.get(&id_for_thread).map(|s| s.cancel_requested))
                .unwrap_or(false)
        };
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if started.elapsed() > LOGIN_TIMEOUT || cancelled() => {
                    crate::sync::bounded_proc::kill_process_tree(&mut child);
                    break None;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                Err(_) => break None,
            }
        };
        let drain_until = std::time::Instant::now() + LOGIN_DRAIN_GRACE;
        while readers.iter().any(|r| !r.is_finished()) && std::time::Instant::now() < drain_until {
            std::thread::sleep(Duration::from_millis(20));
        }
        if let Ok(mut map) = login_sessions().lock() {
            if let Some(session) = map.get_mut(&id_for_thread) {
                session.state = "exited".into();
                session.exit_code = status.and_then(|s| s.code());
                session.finished_at = Some(std::time::Instant::now());
            }
        }
    });
    Ok(id)
}

/// Ask a running login to stop. Returns `false` for an unknown id.
pub fn cancel_login(id: &str) -> bool {
    let Ok(mut map) = login_sessions().lock() else {
        return false;
    };
    match map.get_mut(id) {
        Some(session) => {
            session.cancel_requested = true;
            true
        }
        None => false,
    }
}

pub fn login_view(id: &str) -> Option<LoginView> {
    let map = login_sessions().lock().ok()?;
    let session = map.get(id)?;
    let qr_png_base64 = (session.login_mode == LoginMode::Qrcode)
        .then(|| fs::read(&session.qr_path).ok())
        .flatten()
        .filter(|bytes| bytes.starts_with(b"\x89PNG"))
        .map(base64_encode);
    Some(LoginView {
        id: id.to_string(),
        login_mode: session.login_mode,
        state: session.state.clone(),
        exit_code: session.exit_code,
        output: clean_terminal_output(&String::from_utf8_lossy(&session.output)),
        qr_png_base64,
    })
}

/// Terminal output as a reader would see it: ANSI escape sequences removed,
/// and a line redrawn with `\r` (spinners, progress) reduced to its last
/// non-empty state.
pub fn clean_terminal_output(raw: &str) -> String {
    let mut text = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            text.push(c);
            continue;
        }
        match chars.next() {
            // CSI: parameters, then one final byte in @..~
            Some('[') => {
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            // OSC: up to BEL or ESC \
            Some(']') => {
                while let Some(next) = chars.next() {
                    if next == '\u{7}' {
                        break;
                    }
                    if next == '\u{1b}' {
                        chars.next_if_eq(&'\\');
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    text.split('\n')
        .map(|line| {
            line.split('\r')
                .rfind(|segment| !segment.is_empty())
                .unwrap_or("")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn base64_encode(bytes: Vec<u8>) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wecom() -> ConnectorSpec {
        ConnectorSpec {
            key: "wecom-cli".into(),
            npm_package: "@wecom/cli".into(),
            locked_version: "1.3.4".into(),
            detect_bin: "wecom-cli".into(),
            detect_args: vec!["--version".into()],
            min_version: "1.2.1".into(),
            login_check_args: vec!["auth".into(), "show".into(), "--status".into()],
            login_args: vec![
                "auth".into(),
                "init".into(),
                "--noninteractive".into(),
                "--output-qrcode".into(),
            ],
            login_mode: LoginMode::Qrcode,
            registry_url: None,
        }
    }

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn login_mode_is_derived_from_older_argv() {
        let spec = wecom();
        assert_eq!(
            LoginMode::derive(&spec.login_check_args, &spec.login_args),
            LoginMode::Qrcode
        );
        assert_eq!(
            LoginMode::derive(&argv(&["whoami"]), &argv(&["login"])),
            LoginMode::Browser
        );
        assert_eq!(LoginMode::derive(&argv(&["whoami"]), &[]), LoginMode::Token);
        assert_eq!(LoginMode::derive(&[], &[]), LoginMode::None);
    }

    #[test]
    fn login_mode_must_agree_with_the_argv() {
        let mut spec = wecom();
        spec.login_mode = LoginMode::Browser;
        assert!(validate_spec(&spec).is_err());

        spec.login_args = argv(&["login"]);
        validate_spec(&spec).unwrap();
        spec.login_check_args.clear();
        assert!(validate_spec(&spec).is_err());

        spec.login_mode = LoginMode::Token;
        assert!(validate_spec(&spec).is_err());
        spec.login_args.clear();
        validate_spec(&spec).unwrap();

        spec.login_mode = LoginMode::None;
        validate_spec(&spec).unwrap();
        spec.login_check_args = argv(&["whoami"]);
        assert!(validate_spec(&spec).is_err());

        spec.login_mode = LoginMode::DeviceCode;
        assert!(validate_spec(&spec).is_err());
        spec.login_args = argv(&["auth", "login", "--device"]);
        validate_spec(&spec).unwrap();
    }

    #[test]
    fn login_mode_reads_the_catalog_spelling() {
        let mode: LoginMode = serde_json::from_str("\"device_code\"").unwrap();
        assert_eq!(mode, LoginMode::DeviceCode);
        let mode: LoginMode = serde_json::from_str("\"qrcode\"").unwrap();
        assert_eq!(mode, LoginMode::Qrcode);
        assert!(serde_json::from_str::<LoginMode>("\"magic\"").is_err());
    }

    #[test]
    fn a_non_interactive_mode_has_no_login_to_start() {
        let dir = tempfile::tempdir().unwrap();
        let mut spec = wecom();
        spec.login_mode = LoginMode::Token;
        spec.login_args.clear();
        let err = start_login_in(dir.path(), &spec).unwrap_err();
        assert!(err.contains("no interactive login"), "{err}");
    }

    #[test]
    fn browser_and_device_code_logins_run_as_declared() {
        let qr = Path::new("/cache/tools/login/abc.png");
        let declared = argv(&["auth", "login", "--noninteractive"]);
        assert_eq!(
            login_command_args(LoginMode::Browser, &declared, qr),
            declared
        );
        assert_eq!(
            login_command_args(LoginMode::DeviceCode, &declared, qr),
            declared
        );
    }

    #[test]
    fn terminal_output_drops_escapes_and_redraws() {
        let raw = "\u{1b}[1mOpen\u{1b}[0m https://example.com/device\n\
                   \u{1b}]8;;https://x\u{1b}\\link\u{1b}]8;;\u{7}\n\
                   waiting |\rwaiting /\rwaiting -\n\
                   code: ABCD-1234\r\n";
        assert_eq!(
            clean_terminal_output(raw),
            "Open https://example.com/device\nlink\nwaiting -\ncode: ABCD-1234\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn login_output_streams_before_the_process_exits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = prefix_dir(root, "fake-cli", "1.0.0");
        let bin_dir = prefix.join("node_modules").join(".bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join("fake-cli");
        fs::write(
            &bin,
            "#!/bin/sh\necho 'visit https://example.com/device'\necho 'code: WXYZ-0000' >&2\nsleep 30\n",
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(root.join("fake-cli").join("current"), "1.0.0").unwrap();
        let spec = ConnectorSpec {
            key: "fake-cli".into(),
            npm_package: "fake-cli".into(),
            locked_version: "1.0.0".into(),
            detect_bin: "fake-cli".into(),
            detect_args: argv(&["--version"]),
            min_version: "1.0.0".into(),
            login_check_args: argv(&["whoami"]),
            login_args: argv(&["login"]),
            login_mode: LoginMode::DeviceCode,
            registry_url: None,
        };
        let id = start_login_in(root, &spec).unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let view = loop {
            let view = login_view(&id).unwrap();
            if view.output.contains("WXYZ-0000") && view.output.contains("example.com") {
                break view;
            }
            assert!(std::time::Instant::now() < deadline, "no output: {view:?}");
            std::thread::sleep(Duration::from_millis(50));
        };
        assert_eq!(view.state, "running");
        assert_eq!(view.login_mode, LoginMode::DeviceCode);
        assert!(view.qr_png_base64.is_none());

        assert!(cancel_login(&id));
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while login_view(&id).unwrap().state != "exited" {
            assert!(
                std::time::Instant::now() < deadline,
                "cancel did not stop the login"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!cancel_login("missing"));
    }

    #[test]
    fn exact_versions_and_package_names_are_required() {
        let mut spec = wecom();
        validate_spec(&spec).unwrap();
        spec.locked_version = "^1.3.4".into();
        assert!(validate_spec(&spec).is_err());
        spec.locked_version = "latest".into();
        assert!(validate_spec(&spec).is_err());
        spec.locked_version = "1.3.4".into();
        spec.npm_package = "https://evil.example/cli.tgz".into();
        assert!(validate_spec(&spec).is_err());
        spec.npm_package = "@wecom/cli".into();
        spec.detect_bin = "../wecom-cli".into();
        assert!(validate_spec(&spec).is_err());
        spec.detect_bin = "wecom-cli".into();
        spec.registry_url = Some("https://evil.example".into());
        assert!(validate_spec(&spec).is_err());
    }

    #[test]
    fn npm_install_pins_the_package_under_the_managed_prefix() {
        let args = npm_install_args(
            Path::new("/cache/tools/wecom-cli/1.3.4"),
            "@wecom/cli",
            "1.3.4",
        );
        assert_eq!(
            args,
            vec![
                "install",
                "--prefix",
                "/cache/tools/wecom-cli/1.3.4",
                "--no-fund",
                "--no-audit",
                "--omit=dev",
                "@wecom/cli@1.3.4",
            ]
        );
        assert!(!args.iter().any(|a| a == "-g" || a == "--global"));
    }

    #[test]
    fn login_argv_receives_the_managed_qr_path_and_skips_the_browser() {
        let args = login_command_args(
            LoginMode::Qrcode,
            &wecom().login_args,
            Path::new("/cache/tools/login/abc.png"),
        );
        assert_eq!(
            args,
            vec![
                "auth",
                "init",
                "--noninteractive",
                "--output-qrcode",
                "/cache/tools/login/abc.png",
                "--no-browser",
            ]
        );
    }

    #[test]
    fn status_is_one_of_the_four_phase_one_states() {
        let missing = classify(&ProbeFacts {
            installed_version: None,
            reported_version: None,
            min_version: "1.2.1".into(),
            locked_version: "1.3.4".into(),
            login_stdout: None,
            login_ok: false,
        });
        assert_eq!(missing.status, "not_installed");

        let low = classify(&ProbeFacts {
            installed_version: Some("1.0.0".into()),
            reported_version: Some("1.0.0".into()),
            min_version: "1.2.1".into(),
            locked_version: "1.3.4".into(),
            login_stdout: None,
            login_ok: false,
        });
        assert_eq!(low.status, "version_too_low");
        assert!(low.update_available);

        let logged_out = classify(&ProbeFacts {
            installed_version: Some("1.3.4".into()),
            reported_version: Some("1.3.4".into()),
            min_version: "1.2.1".into(),
            locked_version: "1.3.4".into(),
            login_stdout: Some("unauthorized\n".into()),
            login_ok: true,
        });
        assert_eq!(logged_out.status, "not_logged_in");
        assert!(!logged_out.update_available);

        let bot_only = classify(&ProbeFacts {
            installed_version: Some("1.0.101".into()),
            reported_version: Some("1.0.101".into()),
            min_version: "1.0.101".into(),
            locked_version: "1.0.101".into(),
            login_stdout: Some(
                "{\"identity\":\"bot\",\"note\":\"User identity is missing; no user logged in\"}\n"
                    .into(),
            ),
            login_ok: true,
        });
        assert_eq!(bot_only.status, "not_logged_in");

        let ready = classify(&ProbeFacts {
            installed_version: Some("1.3.4".into()),
            reported_version: Some("wecom-cli 1.3.4".into()),
            min_version: "1.2.1".into(),
            locked_version: "1.3.4".into(),
            login_stdout: Some("authorized\n".into()),
            login_ok: true,
        });
        assert_eq!(ready.status, "available");

        let newer_catalog = classify(&ProbeFacts {
            installed_version: Some("1.3.4".into()),
            reported_version: Some("1.3.4".into()),
            min_version: "1.2.1".into(),
            locked_version: "1.4.0".into(),
            login_stdout: Some("authorized".into()),
            login_ok: true,
        });
        assert_eq!(newer_catalog.status, "available");
        assert!(newer_catalog.update_available);
    }

    #[test]
    fn the_tools_bin_is_inserted_after_the_leading_node_directory() {
        let path = with_managed_tool_bin(std::ffi::OsString::from("/managed/node/bin:/usr/bin"));
        let parts: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(parts[0], PathBuf::from("/managed/node/bin"));
        assert_eq!(parts[1], tool_bin_dir(&tools_root()));
        assert_eq!(parts[2], PathBuf::from("/usr/bin"));
    }

    #[test]
    fn linking_a_bin_publishes_it_under_the_shared_bin_directory() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("wecom-cli");
        fs::write(&source, b"#!/bin/sh\n").unwrap();
        let bin_dir = dir.path().join("bin");
        link_bin(&source, &bin_dir, "wecom-cli").unwrap();
        let linked = if cfg!(windows) {
            bin_dir.join("wecom-cli.cmd")
        } else {
            bin_dir.join("wecom-cli")
        };
        assert!(linked.exists());
        #[cfg(unix)]
        assert_eq!(fs::read_link(&linked).unwrap(), source);
    }

    #[test]
    fn remove_drops_the_connector_directory_and_a_link_into_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = prefix_dir(root, "wecom-cli", "1.3.4");
        fs::create_dir_all(prefix.join("node_modules").join(".bin")).unwrap();
        let source = prefix.join("node_modules").join(".bin").join("wecom-cli");
        fs::write(&source, b"bin").unwrap();
        fs::write(root.join("wecom-cli").join("current"), "1.3.4").unwrap();
        link_bin(&source, &tool_bin_dir(root), "wecom-cli").unwrap();
        remove_in(root, "wecom-cli").unwrap();
        assert!(!root.join("wecom-cli").exists());
        let linked = if cfg!(windows) {
            tool_bin_dir(root).join("wecom-cli.cmd")
        } else {
            tool_bin_dir(root).join("wecom-cli")
        };
        assert!(!linked.exists());
    }

    #[cfg(unix)]
    fn lay_cli(root: &Path, script: &str) -> ConnectorSpec {
        use std::os::unix::fs::PermissionsExt;
        let spec = wecom();
        let prefix = prefix_dir(root, &spec.key, &spec.locked_version);
        let bin_dir = prefix.join("node_modules").join(".bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join(&spec.detect_bin);
        fs::write(&bin, script).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(root.join(&spec.key)).unwrap();
        fs::write(root.join(&spec.key).join("current"), &spec.locked_version).unwrap();
        let record = serde_json::json!({
            "npmPackage": spec.npm_package,
            "version": spec.locked_version,
            "source": "npm",
            "registry": "https://registry.npmjs.org",
            "installedAt": 0,
        });
        fs::write(
            prefix.join(INSTALL_FILE),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        spec
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_version_check_is_not_an_install_we_can_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let spec = lay_cli(dir.path(), "#!/bin/sh\nexit 1\n");
        let probe = probe_in(dir.path(), &spec);
        assert_eq!(probe.status, "not_installed");
        assert_eq!(
            probe.detail.as_deref(),
            Some("installed files are present, but the version check failed")
        );
        assert!(present_install(dir.path(), &spec).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_working_version_check_is_left_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let spec = lay_cli(dir.path(), "#!/bin/sh\necho 1.3.4\nexit 0\n");
        let present = present_install(dir.path(), &spec).unwrap();
        assert!(present.already_present);
        assert_eq!(present.version, "1.3.4");
    }

    #[cfg(unix)]
    #[test]
    fn cancel_kills_the_process_the_login_command_spawned() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = prefix_dir(root, "fake-cli", "1.0.0");
        let bin_dir = prefix.join("node_modules").join(".bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join("fake-cli");
        let pidfile = root.join("grand.pid");
        fs::write(&bin, "#!/bin/sh\nsleep 60 &\necho $! > \"$1\"\nwait\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::create_dir_all(root.join("fake-cli")).unwrap();
        fs::write(root.join("fake-cli").join("current"), "1.0.0").unwrap();
        let spec = ConnectorSpec {
            key: "fake-cli".into(),
            npm_package: "fake-cli".into(),
            locked_version: "1.0.0".into(),
            detect_bin: "fake-cli".into(),
            detect_args: argv(&["--version"]),
            min_version: "1.0.0".into(),
            login_check_args: argv(&["whoami"]),
            login_args: vec![pidfile.display().to_string()],
            login_mode: LoginMode::DeviceCode,
            registry_url: None,
        };
        let id = start_login_in(root, &spec).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !pidfile.is_file() {
            assert!(
                std::time::Instant::now() < deadline,
                "login did not spawn a child"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let pid = fs::read_to_string(&pidfile).unwrap();
        let pid = pid.trim().to_string();
        struct KillOnDrop(String);
        impl Drop for KillOnDrop {
            fn drop(&mut self) {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &self.0])
                    .status();
            }
        }
        let _guard = KillOnDrop(pid.clone());

        assert!(cancel_login(&id));
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while login_view(&id).unwrap().state != "exited" {
            assert!(
                std::time::Instant::now() < deadline,
                "cancel did not stop the login"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let alive = std::process::Command::new("kill")
            .args(["-0", &pid])
            .status()
            .unwrap()
            .success();
        assert!(!alive, "grandchild {pid} was still running");
    }
}
