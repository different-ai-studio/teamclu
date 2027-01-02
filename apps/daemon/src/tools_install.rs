//! Capability-pack CLIs.
//!
//! A pack names an exact npm package (`@wecom/cli@1.3.4`). This module runs
//! `node npm-cli.js install --prefix <cache>/tools/<key>/<version>` and links
//! the package bin into `<cache>/tools/bin`, which is placed on the agent
//! PATH just after the managed Node. Nothing is installed with `npm -g`, and
//! nothing here upgrades a connector that is already at its locked version.
//!
//! Several connector keys are not npm packages. `douyin-open-cli` runs the
//! official Douyin install script. `xhs` runs `uv tool install` for
//! `xiaohongshu-cli`. `dreamina` runs the official 即梦 install script
//! (`https://jimeng.jianying.com/cli`). `bdpan` installs the official
//! baidu-drive skill and its CLI. `quarkclouddrive` installs the official
//! Quark skill and runs `scripts/quark-drive.cjs`. `zhihu-cli` downloads
//! the official Zhihu skill zip and runs its setup script. `kling-plugin`
//! installs `@klingai/plugin-cn`, whose installer writes
//! `~/.kling/bin/kling-plugin`. `libtv` runs the official LibTV install
//! script. Each publishes a forwarder under the same tools bin. MiniMax,
//! Vidu, and Meitu install from npm, then the daemon copies the vendor's
//! official skill.
//!
//! Login state stays in the CLI's own files (`~/.config/wecom/credentials.enc`
//! for wecom-cli). The daemon only runs the pack's check and login argv.

use std::collections::HashMap;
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
    /// Optional CLI arguments for automatic non-interactive sign-in via stdin
    /// grant (e.g. `["login", "--from-grant-stdin"]`).
    pub bootstrap_login_args: Vec<String>,
    /// Static non-sensitive environment variables injected when invoking this
    /// connector (e.g. `{"BETLY_NO_UPDATE_CHECK": "1"}`).
    pub runtime_env: HashMap<String, String>,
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

const MAX_RUNTIME_ENV_KEYS: usize = 20;
const MAX_RUNTIME_ENV_VALUE_LEN: usize = 512;
const MAX_BOOTSTRAP_GRANT_BYTES: usize = 4096;
const BOOTSTRAP_LOGIN_TIMEOUT: Duration = Duration::from_secs(15);
const RETAINED_PREVIOUS_VERSIONS: usize = 2;

const FORBIDDEN_RUNTIME_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_PATH",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "HOME",
    "USER",
    "USERNAME",
    "USERPROFILE",
    "SHELL",
    "COMSPEC",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "AMUXD_HOME",
];

/// Validate static non-sensitive `runtimeEnv` entries for a connector.
/// Mirrors `services/fc/src/lib/validation/partner-packs.ts` as defense in depth.
pub fn validate_runtime_env(env: &HashMap<String, String>) -> Result<(), String> {
    if env.len() > MAX_RUNTIME_ENV_KEYS {
        return Err(format!(
            "runtimeEnv has too many entries (max {MAX_RUNTIME_ENV_KEYS})"
        ));
    }
    for (key, value) in env {
        let mut chars = key.chars();
        let key_ok = matches!(chars.next(), Some(c) if c.is_ascii_uppercase())
            && key.len() >= 2
            && key.len() <= 64
            && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
        if !key_ok {
            return Err(format!("runtimeEnv key is invalid: {key}"));
        }
        if FORBIDDEN_RUNTIME_ENV_KEYS.contains(&key.as_str())
            || key.starts_with("DYLD_")
            || key.starts_with("LD_")
            || key.starts_with("TEAMCLU_")
        {
            return Err(format!("runtimeEnv may not override {key}"));
        }
        if value.len() > MAX_RUNTIME_ENV_VALUE_LEN || value.chars().any(|c| c.is_control()) {
            return Err(format!(
                "runtimeEnv[{key}] must be a short string without control characters"
            ));
        }
    }
    Ok(())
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
    validate_argv(&spec.bootstrap_login_args)?;
    validate_runtime_env(&spec.runtime_env)?;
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
        let user_missing = login_output_says_signed_out(stdout);
        let logged_in =
            !user_missing && (line == "authorized" || (facts.login_ok && line != "unauthorized"));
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

/// Key-vault values for a login check: the member's own plus the team's,
/// merged the way an agent spawn merges them.
///
/// A token CLI (`VIDU_TOKEN`, `MINIMAX_API_KEY`) is signed in only when that
/// variable is set, and the daemon's own environment never holds the vault.
/// Only the login check gets these. Installers and version checks run without
/// them.
pub fn login_check_env() -> HashMap<String, String> {
    let personal = crate::runtime::env_assembly::personal_env_for_spawn().unwrap_or_else(|e| {
        tracing::warn!(error = %e, "connector login check: personal variables unavailable");
        HashMap::new()
    });
    let team_id = crate::config::layout::active_team();
    let team = crate::team_shared_env::load_team_env_for_workspace_detailed(
        &crate::config::layout::team_workspace_dir(&team_id),
        Some(&team_id),
    );
    teamclu_runtime_env::resolve_runtime_env(
        personal,
        team.values,
        teamclu_runtime_env::SystemEnvContext {
            actor_id: String::new(),
            display_name: String::new(),
            gateway_token: None,
            ai_proxy_base: None,
        },
    )
    .bindings
}

fn run_bin(
    bin: &Path,
    args: &[String],
    extra_env: &HashMap<String, String>,
    timeout: Duration,
) -> Result<(bool, String), String> {
    let mut command = std::process::Command::new(bin);
    command
        .no_window()
        .args(args)
        .envs(extra_env)
        // After the vault, so a stored PATH cannot replace the managed one.
        .env("PATH", child_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Its own process group, so a timeout reaches what the wrapper spawned.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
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
            crate::sync::bounded_proc::kill_process_tree(&mut child);
            return Err(format!("{} timed out", bin.display()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `login_env` reaches the login check only; see [`login_check_env`].
pub fn probe_in(
    root: &Path,
    spec: &ConnectorSpec,
    login_env: &HashMap<String, String>,
) -> ConnectorStatus {
    let installed = current_version(root, &spec.key);
    let bin = installed
        .as_deref()
        .and_then(|version| installed_bin(root, &spec.key, version, &spec.detect_bin));
    let (reported, bin_ok) = match &bin {
        Some(bin) => match run_bin(
            bin,
            &spec.detect_args,
            &HashMap::new(),
            Duration::from_secs(15),
        ) {
            Ok((ok, out)) if ok => (cli_reported_version(&out), true),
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
        match run_bin(
            bin,
            &login_check_args(spec),
            login_env,
            Duration::from_secs(20),
        ) {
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

/// Version text from a detect command.
///
/// A normal `--version` line is scanned as-is (`wecom-cli 1.3.4`). When that
/// scan finds nothing, a JSON `"version"` field is used. `dreamina --version`
/// prints `{"version":"1.4.22",...}` and the date in `build_time` is not a
/// version token the scanner accepts.
fn cli_reported_version(output: &str) -> Option<String> {
    if parse_semver(output).is_some() {
        return Some(out_version(output));
    }
    json_string_field(output, "version")
        .filter(|version| parse_semver(version).is_some())
        .map(|version| out_version(&version))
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
        run_bin(
            &bin,
            &spec.detect_args,
            &HashMap::new(),
            Duration::from_secs(15)
        ),
        Ok((true, _))
    )
}

const DOUYIN_INSTALL_SH: &str =
    "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.sh";
const DOUYIN_INSTALL_PS1: &str =
    "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.ps1";
const XHS_SKILL_URL: &str =
    "https://raw.githubusercontent.com/jackwener/xiaohongshu-cli/main/SKILL.md";
/// Official 即梦 / Dreamina installer. The script is bash, including on
/// Windows, where it has to run under Git Bash.
const DREAMINA_INSTALL_SH: &str = "https://jimeng.jianying.com/cli";
const BAIDU_SKILL_SOURCE: &str = "https://github.com/baidu-netdisk/bdpan-storage/skills";
const QUARK_SKILL_SOURCE: &str =
    "https://github.com/quark-clouddrive/quarkclouddrive_offical/skills";
const BAIDU_SKILL_VERSION: &str = "v1.7.8";
/// Official 知乎 skill zip. The CLI binary is not inside the zip; setup
/// downloads it from the release manifest named in the skill.
const ZHIHU_SKILL_ZIP: &str =
    "https://developer-cdn.zhihu.com/zhihu-cli/releases/stable/skill/zhihu-cli-skill.zip";
/// Official LibTV installer. The script is bash and supports macOS and Linux.
const LIBTV_INSTALL_SH: &str =
    "https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.sh";
const MINIMAX_SKILL_ZIP: &str = "https://github.com/MiniMax-AI/cli/archive/refs/heads/main.zip";
const VIDU_SKILL_ZIP: &str =
    "https://github.com/shengshu-ai/vidu-skills/archive/refs/heads/main.zip";
const MEITU_SKILL_ZIP: &str = "https://github.com/meitu/meitu-skills/archive/refs/heads/main.zip";

#[derive(Clone, Copy)]
enum ExternalKind {
    DouyinOfficial,
    XiaohongshuUv,
    DreaminaOfficial,
    BaiduDriveOfficial,
    QuarkDriveOfficial,
    ZhihuOfficial,
    KlingOfficial,
    LibtvOfficial,
}

fn external_kind(spec: &ConnectorSpec) -> Option<ExternalKind> {
    if spec.key == "douyin-open-cli"
        && spec.detect_bin == "douyin-open-cli"
        && spec.npm_package == "douyin-open-cli"
    {
        return Some(ExternalKind::DouyinOfficial);
    }
    if spec.key == "xhs" && spec.detect_bin == "xhs" && spec.npm_package == "xiaohongshu-cli" {
        return Some(ExternalKind::XiaohongshuUv);
    }
    if spec.key == "dreamina" && spec.detect_bin == "dreamina" && spec.npm_package == "dreamina" {
        return Some(ExternalKind::DreaminaOfficial);
    }
    if spec.key == "bdpan" && spec.detect_bin == "bdpan" && spec.npm_package == "bdpan" {
        return Some(ExternalKind::BaiduDriveOfficial);
    }
    if spec.key == "quarkclouddrive"
        && spec.detect_bin == "quarkclouddrive"
        && spec.npm_package == "quarkclouddrive"
    {
        return Some(ExternalKind::QuarkDriveOfficial);
    }
    if spec.key == "zhihu-cli" && spec.detect_bin == "zhihu-cli" && spec.npm_package == "zhihu-cli"
    {
        return Some(ExternalKind::ZhihuOfficial);
    }
    if spec.key == "kling-plugin"
        && spec.detect_bin == "kling-plugin"
        && spec.npm_package == "@klingai/plugin-cn"
    {
        return Some(ExternalKind::KlingOfficial);
    }
    if spec.key == "libtv" && spec.detect_bin == "libtv" && spec.npm_package == "libtv" {
        return Some(ExternalKind::LibtvOfficial);
    }
    None
}

fn external_bin_names(key: &str) -> &'static [&'static str] {
    match key {
        "douyin-open-cli" => &["douyin-open-cli"],
        "xhs" => &["xhs"],
        "dreamina" => &["dreamina"],
        "bdpan" => &["bdpan"],
        "quarkclouddrive" => &["quarkclouddrive"],
        "zhihu-cli" => &["zhihu-cli"],
        "kling-plugin" => &["kling-plugin"],
        "libtv" => &["libtv"],
        _ => &[],
    }
}

fn home_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| "home directory is not set".to_string())
}

fn login_output_says_signed_out(stdout: &str) -> bool {
    let compact: String = stdout.chars().filter(|c| !c.is_whitespace()).collect();
    stdout.contains("no user logged in")
        || stdout.contains("User identity: missing")
        || compact.contains("\"logged_in\":false")
        || compact.contains("credentials_missing")
        || compact.contains("token_missing")
        || stdout.contains("未登录")
        || stdout.contains("未检测到有效登录态")
        || stdout.contains("未完成授权认证")
        || stdout.contains("NoCookieError")
        || compact.contains("\"authenticated\":false")
        || compact.contains("\"has_valid_token\":false")
        || compact.contains("not_authenticated")
        || stdout.contains("No credentials found")
        || stdout.contains("尚无登录态")
        || stdout.contains("credentials not configured")
        || stdout.contains("VIDU_TOKEN not set")
}

/// `bdpan whoami` and login take the installed skill VERSION. The catalog
/// pins v1.7.8; a later skill install may write a newer VERSION file.
fn login_check_args(spec: &ConnectorSpec) -> Vec<String> {
    if spec.detect_bin != "bdpan" {
        return spec.login_check_args.clone();
    }
    with_baidu_skill_version(&spec.login_check_args)
}

fn login_args_for(spec: &ConnectorSpec) -> Vec<String> {
    if spec.detect_bin != "bdpan" {
        return spec.login_args.clone();
    }
    with_baidu_skill_version(&spec.login_args)
}

fn with_baidu_skill_version(args: &[String]) -> Vec<String> {
    let version = baidu_skill_version();
    let mut out = args.to_vec();
    if let Some(index) = out.iter().position(|arg| arg == "--skill-version") {
        if index + 1 < out.len() {
            out[index + 1] = version;
        }
    }
    out
}

fn baidu_skill_version() -> String {
    let Ok(home) = home_dir() else {
        return BAIDU_SKILL_VERSION.into();
    };
    let path = home
        .join(".agents")
        .join("skills")
        .join("baidu-drive")
        .join("VERSION");
    fs::read_to_string(path)
        .ok()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty() && text.len() <= 32 && !text.chars().any(char::is_control))
        .unwrap_or_else(|| BAIDU_SKILL_VERSION.into())
}

fn output_tail(bytes: &[u8]) -> String {
    let err = String::from_utf8_lossy(bytes);
    err.chars()
        .rev()
        .take(500)
        .collect::<String>()
        .chars()
        .rev()
        .collect()
}

/// Runs an installer step. On timeout the whole process tree is killed:
/// installers are scripts, and a `curl` or `npm` they left running would write
/// into the same directories as the member's next attempt.
async fn run_command(
    mut cmd: tokio::process::Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    cmd.no_window();
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);
    let child = cmd
        .spawn()
        .map_err(|e| format!("{label} failed to start: {e}"))?;
    let pid = child.id();
    let wait = child.wait_with_output();
    // Pinned, so the child is not dropped before its tree is killed.
    tokio::pin!(wait);
    let output = match tokio::time::timeout(timeout, &mut wait).await {
        Ok(output) => output.map_err(|e| format!("{label} failed: {e}"))?,
        Err(_) => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || {
                    crate::sync::bounded_proc::kill_tree_by_pid(pid)
                })
                .await;
            }
            return Err(format!("{label} timed out"));
        }
    };
    if !output.status.success() {
        return Err(format!(
            "{label} exited {}: {}",
            output.status,
            output_tail(&output.stderr)
        ));
    }
    Ok(output)
}

async fn download_https(url: &str, dest: &Path) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("installer URL must be https".into());
    }
    let mut cmd = tokio::process::Command::new("curl");
    cmd.args([
        "--fail",
        "--location",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--silent",
        "--show-error",
        "--output",
    ]);
    cmd.arg(dest);
    cmd.arg(url);
    run_command(cmd, Duration::from_secs(120), "download").await?;
    Ok(())
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// A small script inside the connector prefix that execs the real binary.
/// The shared tools bin links at this script, so uninstall removes the link.
fn publish_forwarder(
    root: &Path,
    spec: &ConnectorSpec,
    target: &Path,
    source_label: &str,
    registry: &str,
) -> Result<(), String> {
    if !target.is_file() {
        return Err(format!(
            "{source_label} did not produce {}",
            target.display()
        ));
    }
    let prefix = prefix_dir(root, &spec.key, &spec.locked_version);
    let bin_dir = prefix.join("node_modules").join(".bin");
    fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    let local = if cfg!(windows) {
        link_bin(target, &bin_dir, &spec.detect_bin).map_err(|e| e.to_string())?;
        bin_dir.join(format!("{}.cmd", spec.detect_bin))
    } else {
        let local = bin_dir.join(&spec.detect_bin);
        let script = format!(
            "#!/bin/sh\nexec {} \"$@\"\n",
            shell_single_quote(&target.display().to_string())
        );
        fs::write(&local, script).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&local, fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
        }
        local
    };
    link_bin(&local, &tool_bin_dir(root), &spec.detect_bin).map_err(|e| e.to_string())?;
    let record = InstallRecord {
        npm_package: spec.npm_package.clone(),
        version: spec.locked_version.clone(),
        source: source_label.into(),
        registry: registry.into(),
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
    fs::create_dir_all(root.join(&spec.key)).map_err(|e| e.to_string())?;
    fs::write(root.join(&spec.key).join("current"), &spec.locked_version)
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn find_program(name: &str) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|dir| dir.join(name)));
    }
    if let Ok(home) = home_dir() {
        candidates.push(home.join(".local").join("bin").join(name));
        candidates.push(home.join(".cargo").join("bin").join(name));
    }
    if cfg!(windows) {
        let with_ext: Vec<PathBuf> = candidates
            .iter()
            .flat_map(|path| {
                ["", ".exe", ".cmd"]
                    .into_iter()
                    .map(|suffix| PathBuf::from(format!("{}{suffix}", path.display())))
            })
            .collect();
        candidates = with_ext;
    }
    candidates.into_iter().find(|path| path.is_file())
}

async fn install_external(
    root: &Path,
    spec: &ConnectorSpec,
    kind: ExternalKind,
) -> Result<InstallOutcome, String> {
    let (registry, label) = match kind {
        ExternalKind::DouyinOfficial => {
            install_douyin().await?;
            (DOUYIN_INSTALL_SH, "official-script")
        }
        ExternalKind::XiaohongshuUv => {
            install_xiaohongshu(&spec.locked_version).await?;
            ("https://pypi.org/project/xiaohongshu-cli/", "uv")
        }
        ExternalKind::DreaminaOfficial => {
            install_dreamina().await?;
            (DREAMINA_INSTALL_SH, "official-script")
        }
        ExternalKind::BaiduDriveOfficial => {
            install_baidu_drive().await?;
            (BAIDU_SKILL_SOURCE, "official-skill")
        }
        ExternalKind::QuarkDriveOfficial => {
            install_quark_drive().await?;
            (QUARK_SKILL_SOURCE, "official-skill")
        }
        ExternalKind::ZhihuOfficial => {
            install_zhihu().await?;
            (ZHIHU_SKILL_ZIP, "official-script")
        }
        ExternalKind::KlingOfficial => {
            install_kling(root, spec).await?;
            ("https://registry.npmjs.org", "npm")
        }
        ExternalKind::LibtvOfficial => {
            install_libtv(&spec.locked_version).await?;
            (LIBTV_INSTALL_SH, "official-script")
        }
    };
    let target = match kind {
        ExternalKind::DouyinOfficial => douyin_binary()?,
        ExternalKind::XiaohongshuUv => xhs_binary().await?,
        ExternalKind::DreaminaOfficial => dreamina_binary()?,
        ExternalKind::BaiduDriveOfficial => bdpan_binary()?,
        ExternalKind::QuarkDriveOfficial => quark_forward_target()?,
        ExternalKind::ZhihuOfficial => zhihu_binary()?,
        ExternalKind::KlingOfficial => kling_binary()?,
        ExternalKind::LibtvOfficial => libtv_binary()?,
    };
    publish_forwarder(root, spec, &target, label, registry)?;
    Ok(InstallOutcome {
        version: spec.locked_version.clone(),
        registry: registry.into(),
        already_present: false,
    })
}

async fn install_douyin() -> Result<(), String> {
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    if cfg!(windows) {
        let script = tmp.path().join("install.ps1");
        download_https(DOUYIN_INSTALL_PS1, &script).await?;
        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]);
        cmd.arg(&script);
        cmd.args(["-Force", "-AddToPath"]);
        run_command(cmd, Duration::from_secs(300), "douyin installer").await?;
    } else {
        let script = tmp.path().join("install.sh");
        download_https(DOUYIN_INSTALL_SH, &script).await?;
        let mut cmd = tokio::process::Command::new("sh");
        cmd.arg(&script);
        cmd.arg("--force");
        run_command(cmd, Duration::from_secs(300), "douyin installer").await?;
    }
    Ok(())
}

fn douyin_binary() -> Result<PathBuf, String> {
    let home = home_dir()?;
    let path = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"))
            .join("douyin-open-cli")
            .join("bin")
            .join("douyin-open-cli.exe")
    } else {
        home.join(".local").join("bin").join("douyin-open-cli")
    };
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!(
            "official Douyin installer did not produce {}",
            path.display()
        ))
    }
}

async fn install_xiaohongshu(version: &str) -> Result<(), String> {
    let Some(uv) = find_program("uv") else {
        return Err("uv is not installed. Install uv, then install this pack again.".into());
    };
    let mut cmd = tokio::process::Command::new(uv);
    cmd.args([
        "tool",
        "install",
        "--force",
        &format!("xiaohongshu-cli=={version}"),
    ]);
    run_command(cmd, Duration::from_secs(300), "uv tool install").await?;
    let _ = install_xiaohongshu_skill().await;
    Ok(())
}

async fn xhs_binary() -> Result<PathBuf, String> {
    if let Some(uv) = find_program("uv") {
        let mut cmd = tokio::process::Command::new(uv);
        cmd.args(["tool", "dir", "--bin"]);
        if let Ok(output) = run_command(cmd, Duration::from_secs(15), "uv tool dir").await {
            let dir = String::from_utf8_lossy(&output.stdout);
            let candidate =
                PathBuf::from(dir.trim()).join(if cfg!(windows) { "xhs.exe" } else { "xhs" });
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    let fallback = home_dir()?
        .join(".local")
        .join("bin")
        .join(if cfg!(windows) { "xhs.exe" } else { "xhs" });
    if fallback.is_file() {
        Ok(fallback)
    } else {
        Err("uv installed xiaohongshu-cli, but the xhs command was not found".into())
    }
}

async fn install_xiaohongshu_skill() -> Result<(), String> {
    let dest = home_dir()?
        .join(".agents")
        .join("skills")
        .join("xiaohongshu-cli")
        .join("SKILL.md");
    if dest.is_file() {
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    download_https(XHS_SKILL_URL, &dest).await
}

/// Where the official installer puts `dreamina`.
///
/// macOS and Linux use `~/.local/bin/dreamina`. Windows Git Bash uses
/// `~/bin/dreamina.exe` (`$HOME/bin` in the script).
fn dreamina_binary_candidates(home: &Path, windows: bool) -> Vec<PathBuf> {
    if windows {
        vec![home.join("bin").join("dreamina.exe")]
    } else {
        vec![home.join(".local").join("bin").join("dreamina")]
    }
}

fn dreamina_official_skill(home: &Path) -> PathBuf {
    home.join(".dreamina_cli").join("dreamina").join("SKILL.md")
}

fn dreamina_agent_skill(home: &Path) -> PathBuf {
    home.join(".agents")
        .join("skills")
        .join("dreamina-cli")
        .join("SKILL.md")
}

/// Git for Windows bash. WSL `bash` reports Linux and would install the
/// Linux binary, which this Windows daemon cannot forward.
fn windows_git_bash() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(key) {
            candidates.push(PathBuf::from(root).join("Git").join("bin").join("bash.exe"));
        }
    }
    if let Some(root) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(root)
                .join("Programs")
                .join("Git")
                .join("bin")
                .join("bash.exe"),
        );
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn dreamina_bash() -> Result<PathBuf, String> {
    if cfg!(windows) {
        // `bash` on PATH is often `System32\bash.exe`, the WSL launcher.
        // That reports Linux and installs a binary this daemon cannot run.
        return windows_git_bash().ok_or_else(|| {
            "The official Dreamina installer needs Git Bash. Install Git for Windows, then install this pack again.".into()
        });
    }
    find_program("bash")
        .ok_or_else(|| "bash is required to run the official Dreamina installer".into())
}

async fn install_dreamina() -> Result<(), String> {
    let bash = dreamina_bash()?;
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let script = tmp.path().join("install.sh");
    download_https(DREAMINA_INSTALL_SH, &script).await?;
    let mut cmd = tokio::process::Command::new(bash);
    cmd.arg(&script);
    run_command(cmd, Duration::from_secs(300), "dreamina installer").await?;
    install_dreamina_agent_skill(&home_dir()?)?;
    Ok(())
}

fn dreamina_binary() -> Result<PathBuf, String> {
    let home = home_dir()?;
    for path in dreamina_binary_candidates(&home, cfg!(windows)) {
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Some(path) = find_program("dreamina") {
        return Ok(path);
    }
    let expected = dreamina_binary_candidates(&home, cfg!(windows));
    Err(format!(
        "official Dreamina installer did not produce {}",
        expected
            .first()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "dreamina".into())
    ))
}

/// Copies the skill the official installer wrote into the agent skill root.
/// An existing file is left in place, including a team-skill symlink.
fn install_dreamina_agent_skill(home: &Path) -> Result<(), String> {
    let src = dreamina_official_skill(home);
    if !src.is_file() {
        return Err(format!(
            "official Dreamina installer did not write {}",
            src.display()
        ));
    }
    let dest = dreamina_agent_skill(home);
    if dest.is_file() {
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::copy(&src, &dest).map(|_| ()).map_err(|e| e.to_string())
}

fn refuse_native_windows(product: &str) -> Result<(), String> {
    if cfg!(windows) {
        Err(format!(
            "{product} is supported on macOS, Linux, and Windows WSL. Native Windows is not supported."
        ))
    } else {
        Ok(())
    }
}

fn agent_skill_dir(home: &Path, slug: &str) -> PathBuf {
    home.join(".agents").join("skills").join(slug)
}

/// Official `npx skills add <source> --skill <name>`, plus `-g -y` so the
/// daemon install does not stop on a prompt. The skill lands in
/// ~/.agents/skills/<name>.
async fn install_official_skill(source: &str, skill: &str) -> Result<PathBuf, String> {
    let node = crate::node_install::node_binary();
    if !node.is_file() {
        return Err(format!(
            "managed Node is not installed ({})",
            node.display()
        ));
    }
    let npx = crate::node_install::npx_cli_for(&node);
    if !npx.is_file() {
        return Err(format!("managed npx is not installed ({})", npx.display()));
    }
    let mut cmd = tokio::process::Command::new(&node);
    cmd.arg(&npx);
    cmd.args([
        "--yes", "skills", "add", source, "--skill", skill, "-g", "-y",
    ]);
    cmd.env("PATH", child_path());
    cmd.current_dir(home_dir()?);
    run_command(cmd, Duration::from_secs(300), "skills add").await?;
    let dir = agent_skill_dir(&home_dir()?, skill);
    if !dir.join("SKILL.md").is_file() {
        return Err(format!(
            "official skill install did not write {}",
            dir.join("SKILL.md").display()
        ));
    }
    Ok(dir)
}

async fn run_bash_script(script: &Path, args: &[&str], label: &str) -> Result<(), String> {
    if !script.is_file() {
        return Err(format!("{label} is missing {}", script.display()));
    }
    let bash = find_program("bash").ok_or_else(|| format!("bash is required to run {label}"))?;
    let mut cmd = tokio::process::Command::new(bash);
    cmd.arg(script);
    cmd.args(args);
    // The Quark installer runs `node` by name. Without the managed Node on
    // PATH it tries to install Node itself.
    cmd.env("PATH", child_path());
    cmd.current_dir(script.parent().unwrap_or(script));
    run_command(cmd, Duration::from_secs(300), label).await?;
    Ok(())
}

async fn install_baidu_drive() -> Result<(), String> {
    refuse_native_windows("百度网盘")?;
    let skill = install_official_skill(BAIDU_SKILL_SOURCE, "baidu-drive").await?;
    run_bash_script(
        &skill.join("scripts").join("install.sh"),
        &["--yes"],
        "bdpan installer",
    )
    .await?;
    bdpan_binary()?;
    Ok(())
}

fn bdpan_binary() -> Result<PathBuf, String> {
    let home = home_dir()?;
    let installed = home.join(".local").join("bin").join("bdpan");
    if installed.is_file() {
        return Ok(installed);
    }
    if let Some(path) = find_program("bdpan") {
        return Ok(path);
    }
    Err(format!(
        "official bdpan installer did not produce {}",
        installed.display()
    ))
}

fn quark_install_script(skill: &Path) -> PathBuf {
    let nested = skill.join("scripts").join("install.sh");
    if nested.is_file() {
        nested
    } else {
        skill.join("install.sh")
    }
}

fn quark_cli_entry(home: &Path) -> PathBuf {
    agent_skill_dir(home, "quarkclouddrive")
        .join("scripts")
        .join("quark-drive.cjs")
}

fn quark_node() -> Result<PathBuf, String> {
    let managed = crate::node_install::node_binary();
    if managed.is_file() {
        return Ok(managed);
    }
    find_program("node")
        .ok_or_else(|| "Node.js is required for the official Quark Drive CLI".into())
}

/// The skill has no global command. This wrapper is what the tools bin forwards to.
fn write_quark_wrapper(home: &Path) -> Result<PathBuf, String> {
    let entry = quark_cli_entry(home);
    if !entry.is_file() {
        return Err(format!(
            "official Quark installer did not produce {}",
            entry.display()
        ));
    }
    let node = quark_node()?;
    let wrapper = agent_skill_dir(home, "quarkclouddrive").join("quarkclouddrive");
    let script = format!(
        "#!/bin/sh\nexec {} {} \"$@\"\n",
        shell_single_quote(&node.display().to_string()),
        shell_single_quote(&entry.display().to_string())
    );
    fs::write(&wrapper, script).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    Ok(wrapper)
}

async fn install_quark_drive() -> Result<(), String> {
    refuse_native_windows("夸克网盘")?;
    let skill = install_official_skill(QUARK_SKILL_SOURCE, "quarkclouddrive").await?;
    run_bash_script(
        &quark_install_script(&skill),
        &[],
        "quarkclouddrive installer",
    )
    .await?;
    write_quark_wrapper(&home_dir()?)?;
    Ok(())
}

fn quark_forward_target() -> Result<PathBuf, String> {
    write_quark_wrapper(&home_dir()?)
}

fn zhihu_windows_arm64() -> bool {
    cfg!(windows)
        && std::env::var("PROCESSOR_ARCHITECTURE")
            .map(|arch| arch.eq_ignore_ascii_case("ARM64"))
            .unwrap_or(false)
}

/// Official setup locations for `zhihu-cli`.
///
/// macOS: `~/Library/Application Support/zhihu-cli/current/zhihu-cli`.
/// Linux: `${XDG_DATA_HOME:-~/.local/share}/zhihu-cli/current/zhihu-cli`.
/// Windows: `%LOCALAPPDATA%\ZhihuCLI\current\zhihu-cli.exe`.
/// `ZHIHU_CLI_HOME` overrides the directory on every platform.
fn zhihu_cli_home(home: &Path) -> PathBuf {
    if let Some(custom) = std::env::var_os("ZHIHU_CLI_HOME") {
        let path = PathBuf::from(custom);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| home.join("AppData").join("Local"))
            .join("ZhihuCLI")
    } else if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("zhihu-cli")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| home.join(".local").join("share"))
            .join("zhihu-cli")
    }
}

fn zhihu_binary_path(home: &Path) -> PathBuf {
    let name = if cfg!(windows) {
        "zhihu-cli.exe"
    } else {
        "zhihu-cli"
    };
    zhihu_cli_home(home).join("current").join(name)
}

fn zhihu_agent_skill(home: &Path) -> PathBuf {
    home.join(".agents").join("skills").join("zhihu")
}

fn copy_dir(src: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let to = dest.join(entry.file_name());
        let from = entry.path();
        if from.is_dir() {
            copy_dir(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Copies the official skill tree into the agent skill root.
/// An existing `SKILL.md` is left in place, including a team-skill install.
fn install_zhihu_agent_skill(home: &Path, skill_dir: &Path) -> Result<(), String> {
    let src = skill_dir.join("SKILL.md");
    if !src.is_file() {
        return Err(format!(
            "official Zhihu skill zip did not contain {}",
            src.display()
        ));
    }
    let dest = zhihu_agent_skill(home);
    if dest.join("SKILL.md").is_file() {
        return Ok(());
    }
    copy_dir(skill_dir, &dest)
}

/// Unpacks in-process. No system tool does this everywhere: GNU tar cannot
/// read a zip, `unzip` is often missing on Linux, and PowerShell's
/// `-Command` does not fill `$args`.
async fn unpack_zip_file(archive: PathBuf, dest: PathBuf) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let bytes = fs::read(&archive).map_err(|e| e.to_string())?;
        crate::node_install::unpack_zip(&bytes, &dest, false)
            .map_err(|e| format!("could not unpack the skill archive: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn install_zhihu() -> Result<(), String> {
    if zhihu_windows_arm64() {
        return Err(
            "The official Zhihu CLI supports Windows x64 only. Windows ARM64 is not an install target."
                .into(),
        );
    }
    let home = home_dir()?;
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let zip = tmp.path().join("zhihu-cli-skill.zip");
    download_https(ZHIHU_SKILL_ZIP, &zip).await?;
    unpack_zip_file(zip, tmp.path().to_path_buf()).await?;
    let skill_dir = tmp.path().join("zhihu");
    if !skill_dir.join("manifest.json").is_file() {
        return Err("official Zhihu skill zip did not contain zhihu/manifest.json".into());
    }
    if cfg!(windows) {
        let script = skill_dir.join("scripts").join("setup.ps1");
        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]);
        cmd.arg(&script);
        run_command(cmd, Duration::from_secs(300), "zhihu setup").await?;
    } else {
        let script = skill_dir.join("scripts").join("setup.sh");
        let mut cmd = tokio::process::Command::new("sh");
        cmd.arg(&script);
        run_command(cmd, Duration::from_secs(300), "zhihu setup").await?;
    }
    install_zhihu_agent_skill(&home, &skill_dir)?;
    Ok(())
}

fn zhihu_binary() -> Result<PathBuf, String> {
    let home = home_dir()?;
    let path = zhihu_binary_path(&home);
    if path.is_file() {
        return Ok(path);
    }
    if let Some(found) = find_program("zhihu-cli") {
        return Ok(found);
    }
    Err(format!(
        "official Zhihu setup did not produce {}",
        path.display()
    ))
}

fn kling_binary_candidates(home: &Path, windows: bool) -> Vec<PathBuf> {
    let bin = home.join(".kling").join("bin");
    if windows {
        vec![bin.join("kling-plugin.cmd"), bin.join("kling-plugin")]
    } else {
        vec![bin.join("kling-plugin")]
    }
}

fn kling_binary() -> Result<PathBuf, String> {
    let home = home_dir()?;
    for path in kling_binary_candidates(&home, cfg!(windows)) {
        if path.is_file() {
            return Ok(path);
        }
    }
    Err("official Kling installer did not produce ~/.kling/bin/kling-plugin".into())
}

/// npm install of the China plugin. The package postinstall runs
/// `plugin-cn install`, which writes `~/.kling/bin/kling-plugin` and the
/// `kling-ai-plugin` skill. The npm bin itself is `plugin-cn`, so the
/// connector forwards the installed CLI rather than that installer.
async fn install_kling(root: &Path, spec: &ConnectorSpec) -> Result<(), String> {
    npm_install_package(root, spec).await?;
    if kling_binary().is_ok() {
        return Ok(());
    }
    let plugin = prefix_dir(root, &spec.key, &spec.locked_version)
        .join("node_modules")
        .join("@klingai")
        .join("plugin-cn")
        .join("bin")
        .join("plugin.mjs");
    if !plugin.is_file() {
        return Err(format!("npm install did not produce {}", plugin.display()));
    }
    let node = crate::node_install::node_binary();
    let mut cmd = tokio::process::Command::new(&node);
    cmd.arg(&plugin).arg("install");
    cmd.env("PATH", child_path());
    run_command(cmd, Duration::from_secs(180), "kling plugin install").await?;
    kling_binary().map(|_| ())
}

fn libtv_binary_path(home: &Path, windows: bool) -> PathBuf {
    let name = if windows { "libtv.exe" } else { "libtv" };
    home.join(".libtv").join(name)
}

fn libtv_binary() -> Result<PathBuf, String> {
    let path = libtv_binary_path(&home_dir()?, cfg!(windows));
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!(
            "official LibTV installer did not produce {}",
            path.display()
        ))
    }
}

async fn install_libtv(version: &str) -> Result<(), String> {
    if cfg!(windows) {
        return Err("the official LibTV installer supports macOS and Linux".into());
    }
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let script = tmp.path().join("install-libtv-cli.sh");
    download_https(LIBTV_INSTALL_SH, &script).await?;
    let mut cmd = tokio::process::Command::new("bash");
    cmd.arg(&script);
    cmd.env("LIBTV_CLI_VERSION", version);
    cmd.env("LIBTV_CLI_SKIP_PROFILE", "1");
    run_command(cmd, Duration::from_secs(300), "libtv installer").await?;
    libtv_binary().map(|_| ())
}

async fn npm_install_package(root: &Path, spec: &ConnectorSpec) -> Result<String, String> {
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
    cmd.arg(&npm);
    cmd.args(npm_install_args(
        &prefix,
        &spec.npm_package,
        &spec.locked_version,
    ));
    cmd.env("PATH", child_path());
    cmd.current_dir(&prefix);
    let registry = registry_for(spec, &mut cmd);
    run_command(cmd, Duration::from_secs(300), "npm install").await?;
    Ok(registry)
}

fn skill_ready(dir: &Path) -> bool {
    dir.join("SKILL.md").is_file()
}

async fn extract_zip(url: &str) -> Result<tempfile::TempDir, String> {
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let archive = tmp.path().join("skill.zip");
    download_https(url, &archive).await?;
    unpack_zip_file(archive, tmp.path().to_path_buf()).await?;
    Ok(tmp)
}

fn find_named_dir(root: &Path, name: &str) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if path.file_name().and_then(|n| n.to_str()) == Some(name) {
                    return Some(path);
                }
                stack.push(path);
            }
        }
    }
    None
}

async fn install_skill_from_zip(url: &str, inner: &str, slug: &str) -> Result<(), String> {
    let dest = agent_skill_dir(&home_dir()?, slug);
    if skill_ready(&dest) {
        return Ok(());
    }
    let tmp = extract_zip(url).await?;
    let src = find_named_dir(tmp.path(), inner)
        .ok_or_else(|| format!("skill archive did not contain {inner}"))?;
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    copy_dir(&src, &dest)?;
    if !skill_ready(&dest) {
        return Err(format!("skill archive did not produce {}", dest.display()));
    }
    Ok(())
}

async fn install_meitu_skills() -> Result<(), String> {
    let home = home_dir()?;
    // Any one official command skill means a previous install already copied them.
    if skill_ready(&agent_skill_dir(&home, "image-cutout")) {
        return Ok(());
    }
    let tmp = extract_zip(MEITU_SKILL_ZIP).await?;
    let skills = find_named_dir(tmp.path(), "skills")
        .ok_or_else(|| "meitu-skills archive did not contain skills/".to_string())?;
    let mut copied = 0usize;
    if let Some(tools) = find_named_dir(tmp.path(), "meitu-tools") {
        if skill_ready(&tools) {
            let dest = agent_skill_dir(&home, "meitu-tools");
            if !skill_ready(&dest) {
                if dest.exists() {
                    fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
                }
                copy_dir(&tools, &dest)?;
            }
            copied += 1;
        }
    }
    for entry in fs::read_dir(&skills).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src = entry.path();
        if !src.is_dir() || !skill_ready(&src) {
            continue;
        }
        let name = entry.file_name();
        let Some(slug) = name.to_str() else {
            continue;
        };
        let dest = agent_skill_dir(&home, slug);
        if skill_ready(&dest) {
            copied += 1;
            continue;
        }
        if dest.exists() {
            fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
        }
        copy_dir(&src, &dest)?;
        copied += 1;
    }
    if copied == 0 {
        return Err("meitu-skills archive contained no SKILL.md".into());
    }
    Ok(())
}

async fn install_libtv_skill(version: &str) -> Result<(), String> {
    let dest = agent_skill_dir(&home_dir()?, "libtv-cli");
    if skill_ready(&dest) {
        return Ok(());
    }
    let url = format!("https://liblibai-web-static.liblib.cloud/cli/{version}/libtv-cli-skill.zip");
    let tmp = extract_zip(&url).await?;
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    copy_dir(tmp.path(), &dest)?;
    // The archive itself is not part of the skill.
    let _ = fs::remove_file(dest.join("skill.zip"));
    if !skill_ready(&dest) {
        return Err("LibTV skill zip did not contain SKILL.md".into());
    }
    Ok(())
}

/// Skills the vendor publishes beside the CLI. A missing skill fails the
/// install so a later Install retries it. An existing SKILL.md is left alone.
async fn ensure_companion_skills(root: &Path, spec: &ConnectorSpec) -> Result<(), String> {
    match spec.key.as_str() {
        "kling-plugin" => {
            let dest = agent_skill_dir(&home_dir()?, "kling-ai-plugin");
            if skill_ready(&dest) {
                return Ok(());
            }
            install_kling(root, spec).await?;
            if skill_ready(&dest) {
                Ok(())
            } else {
                Err("official Kling installer did not write kling-ai-plugin".into())
            }
        }
        "mmx" => install_skill_from_zip(MINIMAX_SKILL_ZIP, "skill", "mmx-cli").await,
        "vidu-cli" => {
            install_skill_from_zip(VIDU_SKILL_ZIP, "vidu-skills-main", "vidu-skills").await
        }
        "meitu" => install_meitu_skills().await,
        "libtv" => install_libtv_skill(&spec.locked_version).await,
        _ => Ok(()),
    }
}

fn json_string_field(output: &str, key: &str) -> Option<String> {
    let marker = format!("\"{key}\"");
    let rest = output.split(&marker).nth(1)?;
    let rest = rest.trim_start().strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            return Some(out);
        }
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next()? {
            '\\' => out.push('\\'),
            '/' => out.push('/'),
            '"' => out.push('"'),
            'n' => out.push('\n'),
            other => out.push(other),
        }
    }
    None
}

fn path_is_inside(path: &Path, root: &Path) -> bool {
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    path.starts_with(root)
}

/// A PNG path a login printed, only when the file sits under the home
/// directory or the system temp directory.
fn qr_png_from_output(output: &str) -> Option<PathBuf> {
    let raw = json_string_field(output, "qr_image_path")?;
    let path = PathBuf::from(&raw);
    if path.extension().and_then(|ext| ext.to_str()) != Some("png") {
        return None;
    }
    let home = home_dir().ok()?;
    if !path_is_inside(&path, &home) && !path_is_inside(&path, &std::env::temp_dir()) {
        return None;
    }
    let len = fs::metadata(&path).ok()?.len();
    (len > 0 && len <= 2_000_000).then_some(path)
}

fn read_png(path: &Path) -> Option<Vec<u8>> {
    let bytes = fs::read(path).ok()?;
    bytes.starts_with(b"\x89PNG").then_some(bytes)
}

fn login_qr_png(session: &LoginSession) -> Option<String> {
    if session.login_mode == LoginMode::Qrcode {
        if let Some(bytes) = read_png(&session.qr_path) {
            return Some(base64_encode(bytes));
        }
    }
    let output = String::from_utf8_lossy(&session.output);
    qr_png_from_output(&output)
        .and_then(|path| read_png(&path))
        .map(base64_encode)
}

/// If `spec.locked_version` is already cached on disk (e.g. a retained previous
/// version during partner pack rollback), re-link the tools bin and update
/// `current` without touching npm.
fn switch_to_cached_version(root: &Path, spec: &ConnectorSpec) -> Option<InstallOutcome> {
    let prefix = prefix_dir(root, &spec.key, &spec.locked_version);
    let record = read_record(&prefix.join(INSTALL_FILE))?;
    if record.version != spec.locked_version || record.npm_package != spec.npm_package {
        return None;
    }
    let bin = installed_bin(root, &spec.key, &spec.locked_version, &spec.detect_bin)?;
    let runs = matches!(
        run_bin(
            &bin,
            &spec.detect_args,
            &spec.runtime_env,
            Duration::from_secs(15)
        ),
        Ok((true, _))
    );
    if !runs {
        return None;
    }
    link_bin(&bin, &tool_bin_dir(root), &spec.detect_bin).ok()?;
    fs::write(root.join(&spec.key).join("current"), &spec.locked_version).ok()?;
    Some(InstallOutcome {
        version: spec.locked_version.clone(),
        registry: record.registry,
        already_present: true,
    })
}

/// Retain `active_version` plus the `keep_previous` most recently installed
/// version directories under `<root>/<key>/` for fast rollback; remove older ones.
fn prune_old_versions(root: &Path, key: &str, active_version: &str, keep_previous: usize) {
    let key_dir = root.join(key);
    let Ok(entries) = fs::read_dir(&key_dir) else {
        return;
    };
    let mut previous: Vec<(u64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == active_version || parse_semver(name).is_none() {
            continue;
        }
        let ts = read_record(&path.join(INSTALL_FILE))
            .map(|r| r.installed_at)
            .unwrap_or_else(|| {
                fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            });
        previous.push((ts, path));
    }
    previous.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, stale_dir) in previous.into_iter().skip(keep_previous) {
        let _ = fs::remove_dir_all(stale_dir);
    }
}

pub async fn install_in(root: &Path, spec: &ConnectorSpec) -> Result<InstallOutcome, String> {
    validate_spec(spec)?;
    if let Some(outcome) = present_install(root, spec) {
        ensure_companion_skills(root, spec).await?;
        return Ok(outcome);
    }
    if let Some(outcome) = switch_to_cached_version(root, spec) {
        ensure_companion_skills(root, spec).await?;
        return Ok(outcome);
    }
    if let Some(kind) = external_kind(spec) {
        let outcome = install_external(root, spec, kind).await?;
        ensure_companion_skills(root, spec).await?;
        return Ok(outcome);
    }
    let registry = npm_install_package(root, spec).await?;
    let prefix = prefix_dir(root, &spec.key, &spec.locked_version);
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
    prune_old_versions(
        root,
        &spec.key,
        &spec.locked_version,
        RETAINED_PREVIOUS_VERSIONS,
    );
    ensure_companion_skills(root, spec).await?;
    Ok(InstallOutcome {
        version: spec.locked_version.clone(),
        registry,
        already_present: false,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapLoginOutcome {
    pub authenticated: bool,
    pub version: String,
}

fn validate_bootstrap_grant(grant: &str) -> Result<(), String> {
    if grant.is_empty()
        || grant.len() > MAX_BOOTSTRAP_GRANT_BYTES
        || grant.chars().any(|c| c.is_control())
    {
        return Err(format!(
            "grant must be a non-empty string up to {MAX_BOOTSTRAP_GRANT_BYTES} bytes without control characters"
        ));
    }
    Ok(())
}

/// Non-interactive CLI sign-in using a one-time opaque partner handoff grant.
///
/// The grant is passed ONLY over stdin (never in argv, env, or logs) to
/// `<detectBin> <...bootstrapLoginArgs>` with a 15-second timeout.
pub async fn bootstrap_login_in(
    root: &Path,
    spec: &ConnectorSpec,
    grant: &str,
    extra_env: &HashMap<String, String>,
) -> Result<BootstrapLoginOutcome, String> {
    validate_spec(spec)?;
    if spec.bootstrap_login_args.is_empty() {
        return Err("connector does not declare bootstrapLoginArgs".into());
    }
    validate_bootstrap_grant(grant)?;
    validate_runtime_env(extra_env)?;

    install_in(root, spec).await?;
    let bin = installed_bin(root, &spec.key, &spec.locked_version, &spec.detect_bin)
        .ok_or_else(|| format!("connector {} is not installed", spec.key))?;

    let mut cmd = tokio::process::Command::new(&bin);
    cmd.args(&spec.bootstrap_login_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in &spec.runtime_env {
        cmd.env(k, v);
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch {}: {e}", spec.detect_bin))?;
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let line = format!("{grant}\n");
        let _ = stdin.write_all(line.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(BOOTSTRAP_LOGIN_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| {
            format!(
                "bootstrap login timed out after {}s",
                BOOTSTRAP_LOGIN_TIMEOUT.as_secs()
            )
        })?
        .map_err(|e| format!("bootstrap login failed: {e}"))?;

    if !output.status.success() {
        let code = output.status.code().unwrap_or(-1);
        let raw_err = String::from_utf8_lossy(&output.stderr);
        let scrubbed = raw_err.replace(grant, "[redacted]");
        let first_line = scrubbed
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("")
            .trim();
        let detail = if first_line.is_empty() {
            format!("bootstrap login exited with code {code}")
        } else {
            format!("bootstrap login exited with code {code}: {first_line}")
        };
        return Err(detail);
    }

    Ok(BootstrapLoginOutcome {
        authenticated: true,
        version: spec.locked_version.clone(),
    })
}

pub fn remove_in(root: &Path, key: &str) -> Result<(), String> {
    validate_key(key)?;
    let dir = root.join(key);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    let bin_dir = tool_bin_dir(root);
    for name in external_bin_names(key) {
        for suffix in ["", ".cmd", ".exe"] {
            let _ = fs::remove_file(bin_dir.join(format!("{name}{suffix}")));
        }
    }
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
    let declared = login_args_for(spec);
    let args = login_command_args(spec.login_mode, &declared, &qr_path);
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
    let qr_png_base64 = login_qr_png(session);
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
            bootstrap_login_args: vec![],
            runtime_env: HashMap::new(),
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
            bootstrap_login_args: vec![],
            runtime_env: HashMap::new(),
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
        assert!(!logged_out.update_available);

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
        let probe = probe_in(dir.path(), &spec, &HashMap::new());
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
    fn a_vault_token_reaches_the_login_check_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        // The version check fails if it can see the token.
        let mut spec = lay_cli(
            dir.path(),
            "#!/bin/sh\nif [ \"$1\" = --version ]; then [ -z \"$VIDU_TOKEN\" ] && echo 1.3.4; exit $?; fi\n\
             [ \"$VIDU_TOKEN\" = secret ] && [ \"$PATH\" != /vault ] && exit 0\necho 'VIDU_TOKEN not set'\nexit 1\n",
        );
        spec.login_mode = LoginMode::Token;
        spec.login_args.clear();
        spec.login_check_args = argv(&["quota", "credit"]);
        assert_eq!(
            probe_in(dir.path(), &spec, &HashMap::new()).status,
            "not_logged_in"
        );
        let vault = HashMap::from([
            ("VIDU_TOKEN".to_string(), "secret".to_string()),
            ("PATH".to_string(), "/vault".to_string()),
        ]);
        assert_eq!(probe_in(dir.path(), &spec, &vault).status, "available");
    }

    #[test]
    fn the_login_check_env_holds_the_stored_team_secret() {
        use teamclu_runtime_env::team_crypto::{derive_key, encrypt_secret, SecretEntry};
        let home = tempfile::tempdir().unwrap();
        let _guard = crate::test_brand_env::BrandEnvGuard::set_amuxd_home_with_home(
            home.path(),
            home.path(),
        );
        fs::write(
            home.path().join("daemon.toml"),
            "active_team = \"team-a\"\n",
        )
        .unwrap();
        let secret = "6a".repeat(32);
        crate::sync::secret_store::SecretStore::new()
            .merge(
                "team-a",
                &crate::sync::secret_store::TeamSecrets {
                    oss_team_secret: Some(secret.clone()),
                    ..Default::default()
                },
            )
            .unwrap();
        let cloud = crate::runtime::team_cloud_config::team_cloud_secrets_dir("team-a");
        fs::create_dir_all(&cloud).unwrap();
        let entry = SecretEntry {
            key_id: "vidu_token".into(),
            key: "from-vault".into(),
            ..Default::default()
        };
        let sealed = encrypt_secret(&entry, &derive_key(&secret).unwrap()).unwrap();
        fs::write(
            cloud.join("vidu_token.enc.json"),
            serde_json::to_vec(&sealed).unwrap(),
        )
        .unwrap();
        assert_eq!(
            login_check_env().get("VIDU_TOKEN").map(String::as_str),
            Some("from-vault")
        );
    }

    #[tokio::test]
    async fn a_skill_zip_unpacks_without_a_system_tool() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("skill.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("zhihu/SKILL.md", options).unwrap();
        zip.write_all(b"# zhihu").unwrap();
        zip.finish().unwrap();
        let dest = dir.path().join("out dir");
        unpack_zip_file(archive, dest.clone()).await.unwrap();
        assert_eq!(
            fs::read_to_string(dest.join("zhihu").join("SKILL.md")).unwrap(),
            "# zhihu"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_installer_that_times_out_leaves_nothing_running() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("still-alive");
        let mut cmd = tokio::process::Command::new("sh");
        cmd.arg("-c")
            .arg("(sleep 2; touch \"$0\") & wait")
            .arg(&marker);
        let err = run_command(cmd, Duration::from_millis(300), "fake installer")
            .await
            .unwrap_err();
        assert_eq!(err, "fake installer timed out");
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert!(!marker.exists(), "the installer's child kept running");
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
            bootstrap_login_args: vec![],
            runtime_env: HashMap::new(),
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

    #[test]
    fn douyin_status_without_a_ticket_is_signed_out() {
        let signed_out = classify(&ProbeFacts {
            installed_version: Some("1.0.6".into()),
            reported_version: Some("1.0.12".into()),
            min_version: "1.0.6".into(),
            locked_version: "1.0.6".into(),
            login_stdout: Some("{\"logged_in\": false, \"credentials_missing\": true}\n".into()),
            login_ok: true,
        });
        assert_eq!(signed_out.status, "not_logged_in");
        assert!(!signed_out.update_available);
    }

    #[test]
    fn a_login_qr_must_sit_under_home_or_temp() {
        assert_eq!(
            json_string_field(
                r#"{"qr_image_path":"C:\\Users\\a\\qr.png"}"#,
                "qr_image_path"
            )
            .as_deref(),
            Some(r"C:\Users\a\qr.png")
        );
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("qr.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        let output = format!(r#"{{"qr_image_path":"{}"}}"#, png.display());
        let home = home_dir().unwrap();
        if path_is_inside(&png, &std::env::temp_dir()) || path_is_inside(&png, &home) {
            assert_eq!(qr_png_from_output(&output).as_ref(), Some(&png));
        }
        assert_eq!(
            qr_png_from_output(r#"{"qr_image_path":"/etc/passwd.png"}"#),
            None
        );
        assert_eq!(
            qr_png_from_output(r#"{"qr_image_path":"/tmp/note.txt"}"#),
            None
        );
    }

    #[test]
    fn external_connectors_are_recognized_only_by_their_exact_names() {
        let mut spec = wecom();
        assert!(external_kind(&spec).is_none());
        spec.key = "douyin-open-cli".into();
        spec.detect_bin = "douyin-open-cli".into();
        spec.npm_package = "douyin-open-cli".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::DouyinOfficial)
        ));
        spec.detect_bin = "other".into();
        assert!(external_kind(&spec).is_none());
        spec.key = "dreamina".into();
        spec.detect_bin = "dreamina".into();
        spec.npm_package = "dreamina".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::DreaminaOfficial)
        ));
        spec.npm_package = "other".into();
        assert!(external_kind(&spec).is_none());
        spec.key = "bdpan".into();
        spec.detect_bin = "bdpan".into();
        spec.npm_package = "bdpan".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::BaiduDriveOfficial)
        ));
        spec.key = "quarkclouddrive".into();
        spec.detect_bin = "quarkclouddrive".into();
        spec.npm_package = "quarkclouddrive".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::QuarkDriveOfficial)
        ));
        spec.detect_bin = "other".into();
        assert!(external_kind(&spec).is_none());
        spec.key = "zhihu-cli".into();
        spec.detect_bin = "zhihu-cli".into();
        spec.npm_package = "zhihu-cli".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::ZhihuOfficial)
        ));
        spec.detect_bin = "other".into();
        assert!(external_kind(&spec).is_none());
        spec.key = "kling-plugin".into();
        spec.detect_bin = "kling-plugin".into();
        spec.npm_package = "@klingai/plugin-cn".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::KlingOfficial)
        ));
        spec.npm_package = "@klingai/plugin-global".into();
        assert!(external_kind(&spec).is_none());
        spec.key = "libtv".into();
        spec.detect_bin = "libtv".into();
        spec.npm_package = "libtv".into();
        assert!(matches!(
            external_kind(&spec),
            Some(ExternalKind::LibtvOfficial)
        ));
    }

    #[test]
    fn kling_and_libtv_binaries_follow_the_official_installers() {
        let home = Path::new("/home/member");
        assert_eq!(
            kling_binary_candidates(home, false),
            vec![home.join(".kling").join("bin").join("kling-plugin")]
        );
        assert_eq!(
            kling_binary_candidates(home, true)[0],
            home.join(".kling").join("bin").join("kling-plugin.cmd")
        );
        assert_eq!(
            libtv_binary_path(home, false),
            home.join(".libtv").join("libtv")
        );
        assert_eq!(
            libtv_binary_path(home, true),
            home.join(".libtv").join("libtv.exe")
        );
    }

    #[test]
    fn minimax_vidu_and_meitu_signed_out_checks_are_logged_out() {
        for stdout in [
            "{\n  \"error\": {\n    \"message\": \"No credentials found.\"\n  }\n}\n",
            "当前端点尚无登录态（.credentials 缺 ACCESS_TOKEN）。请运行: kling-plugin login\n",
            "{\"ok\":false,\"message\":\"credentials not configured\"}\n",
            "{\"error\":{\"message\":\"VIDU_TOKEN not set\"},\"ok\":false}\n",
        ] {
            let signed_out = classify(&ProbeFacts {
                installed_version: Some("1.0.0".into()),
                reported_version: Some("1.0.0".into()),
                min_version: "1.0.0".into(),
                locked_version: "1.0.0".into(),
                login_stdout: Some(stdout.into()),
                login_ok: true,
            });
            assert_eq!(signed_out.status, "not_logged_in", "{stdout}");
        }
    }

    #[test]
    fn a_signed_out_bdpan_whoami_is_not_logged_in() {
        let signed_out = classify(&ProbeFacts {
            installed_version: Some("3.9.0".into()),
            reported_version: Some("3.9.0".into()),
            min_version: "3.9.0".into(),
            locked_version: "3.9.0".into(),
            login_stdout: Some(
                "{\n  \"authenticated\": false,\n  \"has_valid_token\": false\n}\n".into(),
            ),
            login_ok: true,
        });
        assert_eq!(signed_out.status, "not_logged_in");
        let signed_in = classify(&ProbeFacts {
            installed_version: Some("3.9.0".into()),
            reported_version: Some("3.9.0".into()),
            min_version: "3.9.0".into(),
            locked_version: "3.9.0".into(),
            login_stdout: Some(
                "{\n  \"authenticated\": true,\n  \"has_valid_token\": true\n}\n".into(),
            ),
            login_ok: true,
        });
        assert_eq!(signed_in.status, "available");
    }

    #[test]
    fn quark_paths_follow_the_official_skill_install() {
        let home = Path::new("/home/member");
        assert_eq!(
            quark_cli_entry(home),
            home.join(".agents")
                .join("skills")
                .join("quarkclouddrive")
                .join("scripts")
                .join("quark-drive.cjs")
        );
        let skill = home.join(".agents").join("skills").join("quarkclouddrive");
        assert_eq!(quark_install_script(&skill), skill.join("install.sh"));
        assert_eq!(
            cli_reported_version("1.0.26-b8b542bf\n").as_deref(),
            Some("1.0.26")
        );
        let signed_out = classify(&ProbeFacts {
            installed_version: Some("1.0.26".into()),
            reported_version: Some("1.0.26".into()),
            min_version: "1.0.26".into(),
            locked_version: "1.0.26".into(),
            login_stdout: Some(
                "{\"code\":-103,\"msg\":\"未登录，请先执行 login 命令完成登录授权\"}\n".into(),
            ),
            login_ok: false,
        });
        assert_eq!(signed_out.status, "not_logged_in");
    }

    #[test]
    fn dreamina_version_json_reports_1_4_22_and_a_signed_out_credit_check_is_logged_out() {
        let output = "{\n  \"version\": \"1.4.22\",\n  \"commit\": \"db0e56a\",\n  \"build_time\": \"2026-10-28T03:55:10Z\"\n}\n";
        assert_eq!(cli_reported_version(output).as_deref(), Some("1.4.22"));
        assert_eq!(
            cli_reported_version("dreamina 1.4.22\n").as_deref(),
            Some("1.4.22")
        );
        let signed_out = classify(&ProbeFacts {
            installed_version: Some("1.4.22".into()),
            reported_version: Some("1.4.22".into()),
            min_version: "1.4.22".into(),
            locked_version: "1.4.22".into(),
            login_stdout: Some("未检测到有效登录态，请先执行 dreamina login\n".into()),
            login_ok: true,
        });
        assert_eq!(signed_out.status, "not_logged_in");
    }

    #[test]
    fn dreamina_paths_follow_the_official_installer() {
        let home = Path::new("/home/member");
        assert_eq!(
            dreamina_binary_candidates(home, false),
            vec![home.join(".local").join("bin").join("dreamina")]
        );
        assert_eq!(
            dreamina_binary_candidates(home, true),
            vec![home.join("bin").join("dreamina.exe")]
        );
        assert_eq!(
            dreamina_official_skill(home),
            home.join(".dreamina_cli").join("dreamina").join("SKILL.md")
        );
        assert_eq!(
            dreamina_agent_skill(home),
            home.join(".agents")
                .join("skills")
                .join("dreamina-cli")
                .join("SKILL.md")
        );
    }

    #[test]
    fn dreamina_agent_skill_is_copied_once() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let src = dreamina_official_skill(home);
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        fs::write(&src, b"official skill\n").unwrap();
        install_dreamina_agent_skill(home).unwrap();
        let dest = dreamina_agent_skill(home);
        assert_eq!(fs::read(&dest).unwrap(), b"official skill\n");
        fs::write(&src, b"newer skill\n").unwrap();
        install_dreamina_agent_skill(home).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"official skill\n");
        assert!(install_dreamina_agent_skill(Path::new("/no/such/home")).is_err());
    }

    #[test]
    fn zhihu_version_json_reports_0_8_0_and_a_signed_out_verify_is_logged_out() {
        let output =
            "{\"name\":\"zhihu-cli\",\"version\":\"0.8.0\",\"os\":\"linux\",\"arch\":\"amd64\"}\n";
        assert_eq!(cli_reported_version(output).as_deref(), Some("0.8.0"));
        let signed_out = classify(&ProbeFacts {
            installed_version: Some("0.8.0".into()),
            reported_version: Some("0.8.0".into()),
            min_version: "0.8.0".into(),
            locked_version: "0.8.0".into(),
            login_stdout: Some(
                "{\"ok\":false,\"environment_set\":false,\"keychain\":\"\",\"verification\":\"\",\"environment_shadows_keychain\":false}\n"
                    .into(),
            ),
            login_ok: false,
        });
        assert_eq!(signed_out.status, "not_logged_in");
    }

    #[test]
    fn zhihu_paths_follow_the_official_setup() {
        let home = Path::new("/home/member");
        if cfg!(windows) {
            assert!(zhihu_binary_path(home)
                .ends_with(Path::new("ZhihuCLI").join("current").join("zhihu-cli.exe")));
        } else if cfg!(target_os = "macos") {
            assert_eq!(
                zhihu_binary_path(home),
                home.join("Library")
                    .join("Application Support")
                    .join("zhihu-cli")
                    .join("current")
                    .join("zhihu-cli")
            );
        } else if std::env::var_os("ZHIHU_CLI_HOME").is_none()
            && std::env::var_os("XDG_DATA_HOME").is_none()
        {
            assert_eq!(
                zhihu_binary_path(home),
                home.join(".local")
                    .join("share")
                    .join("zhihu-cli")
                    .join("current")
                    .join("zhihu-cli")
            );
        } else {
            assert!(zhihu_binary_path(home).ends_with(Path::new("current").join("zhihu-cli")));
        }
        assert_eq!(
            zhihu_agent_skill(home),
            home.join(".agents").join("skills").join("zhihu")
        );
    }

    #[test]
    fn zhihu_agent_skill_is_copied_once() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let skill = dir.path().join("zhihu");
        fs::create_dir_all(skill.join("scripts")).unwrap();
        fs::write(skill.join("SKILL.md"), b"official skill\n").unwrap();
        fs::write(skill.join("scripts").join("setup.sh"), b"#!/bin/sh\n").unwrap();
        install_zhihu_agent_skill(&home, &skill).unwrap();
        let dest = zhihu_agent_skill(&home);
        assert_eq!(
            fs::read(dest.join("SKILL.md")).unwrap(),
            b"official skill\n"
        );
        assert!(dest.join("scripts").join("setup.sh").is_file());
        fs::write(skill.join("SKILL.md"), b"newer skill\n").unwrap();
        install_zhihu_agent_skill(&home, &skill).unwrap();
        assert_eq!(
            fs::read(dest.join("SKILL.md")).unwrap(),
            b"official skill\n"
        );
        assert!(install_zhihu_agent_skill(&home, Path::new("/no/such/skill")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_forwarder_is_what_uninstall_removes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let target = dir.path().join("real-xhs");
        fs::write(&target, b"#!/bin/sh\n").unwrap();
        let spec = ConnectorSpec {
            key: "xhs".into(),
            npm_package: "xiaohongshu-cli".into(),
            locked_version: "0.6.4".into(),
            detect_bin: "xhs".into(),
            detect_args: argv(&["--version"]),
            min_version: "0.6.4".into(),
            login_check_args: argv(&["status"]),
            login_args: argv(&["login", "--qrcode"]),
            bootstrap_login_args: vec![],
            runtime_env: HashMap::new(),
            login_mode: LoginMode::Browser,
            registry_url: None,
        };
        publish_forwarder(
            root,
            &spec,
            &target,
            "uv",
            "https://pypi.org/project/xiaohongshu-cli/",
        )
        .unwrap();
        let linked = tool_bin_dir(root).join("xhs");
        assert_eq!(
            fs::read_link(&linked).unwrap(),
            prefix_dir(root, "xhs", "0.6.4")
                .join("node_modules")
                .join(".bin")
                .join("xhs")
        );
        remove_in(root, "xhs").unwrap();
        assert!(!linked.exists());
    }

    #[test]
    fn runtime_env_allows_safe_keys_and_blocks_dangerous_overrides() {
        let mut ok = HashMap::new();
        ok.insert("BETLY_NO_UPDATE_CHECK".into(), "1".into());
        ok.insert("BETLY_HOME".into(), "/tmp/betly-team-a".into());
        assert!(validate_runtime_env(&ok).is_ok());

        for bad_key in [
            "PATH",
            "NODE_OPTIONS",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "HTTP_PROXY",
            "HOME",
            "TEAMCLU_RUNTIME_CONTEXT_TOKEN",
            "AMUXD_HOME",
        ] {
            let mut bad = HashMap::new();
            bad.insert(bad_key.into(), "evil".into());
            assert!(
                validate_runtime_env(&bad).is_err(),
                "expected {bad_key} to be rejected"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cached_previous_version_switches_instantly_and_prunes_beyond_two() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let lay_ver = |ver: &str, ts: u64| {
            let prefix = prefix_dir(root, "betly-cli", ver);
            let bin_dir = prefix.join("node_modules").join(".bin");
            fs::create_dir_all(&bin_dir).unwrap();
            let bin = bin_dir.join("betly");
            fs::write(&bin, format!("#!/bin/sh\necho {ver}\n")).unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
            let record = serde_json::json!({
                "npmPackage": "@betly/cli",
                "version": ver,
                "source": "npm",
                "registry": "https://registry.npmjs.org",
                "installedAt": ts,
            });
            fs::write(
                prefix.join(INSTALL_FILE),
                serde_json::to_vec(&record).unwrap(),
            )
            .unwrap();
        };

        lay_ver("0.1.0", 100);
        lay_ver("0.2.0", 200);
        lay_ver("0.3.0", 300);
        lay_ver("0.4.0", 400);
        fs::write(root.join("betly-cli").join("current"), "0.4.0").unwrap();

        // Roll back to cached 0.2.0 without invoking npm.
        let spec = ConnectorSpec {
            key: "betly-cli".into(),
            npm_package: "@betly/cli".into(),
            locked_version: "0.2.0".into(),
            detect_bin: "betly".into(),
            detect_args: argv(&["--version"]),
            min_version: "0.2.0".into(),
            login_check_args: argv(&["whoami"]),
            login_args: argv(&["login"]),
            bootstrap_login_args: argv(&["login", "--from-grant-stdin"]),
            runtime_env: HashMap::from([("BETLY_NO_UPDATE_CHECK".into(), "1".into())]),
            login_mode: LoginMode::Browser,
            registry_url: None,
        };
        let outcome = install_in(root, &spec).await.unwrap();
        assert_eq!(outcome.version, "0.2.0");
        assert!(outcome.already_present);
        assert_eq!(current_version(root, "betly-cli").as_deref(), Some("0.2.0"));

        // Pruning keeps active (0.2.0) + 2 newest previous (0.4.0, 0.3.0) and deletes 0.1.0.
        prune_old_versions(root, "betly-cli", "0.2.0", 2);
        assert!(prefix_dir(root, "betly-cli", "0.2.0").is_dir());
        assert!(prefix_dir(root, "betly-cli", "0.4.0").is_dir());
        assert!(prefix_dir(root, "betly-cli", "0.3.0").is_dir());
        assert!(!prefix_dir(root, "betly-cli", "0.1.0").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bootstrap_login_passes_grant_via_stdin_and_scrubs_errors() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let captured = dir.path().join("captured.txt");

        let prefix = prefix_dir(root, "betly-cli", "0.2.0");
        let bin_dir = prefix.join("node_modules").join(".bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join("betly");
        let script = format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo 0.2.0; exit 0; fi\n\
             read -r token\n\
             printf 'argv=%s|env=%s|home=%s|stdin=%s' \"$*\" \"$BETLY_NO_UPDATE_CHECK\" \"$BETLY_HOME\" \"$token\" > \"{}\"\n\
             if [ \"$token\" = \"bad-secret-grant\" ]; then echo \"rejected bad-secret-grant\" >&2; exit 3; fi\n\
             exit 0\n",
            captured.display()
        );
        fs::write(&bin, script).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(root.join("betly-cli").join("current"), "0.2.0").unwrap();
        fs::write(
            prefix.join(INSTALL_FILE),
            serde_json::to_vec(&serde_json::json!({
                "npmPackage": "@betly/cli",
                "version": "0.2.0",
                "source": "npm",
                "registry": "https://registry.npmjs.org",
                "installedAt": 1,
            }))
            .unwrap(),
        )
        .unwrap();

        let spec = ConnectorSpec {
            key: "betly-cli".into(),
            npm_package: "@betly/cli".into(),
            locked_version: "0.2.0".into(),
            detect_bin: "betly".into(),
            detect_args: argv(&["--version"]),
            min_version: "0.2.0".into(),
            login_check_args: argv(&["whoami"]),
            login_args: argv(&["login"]),
            bootstrap_login_args: argv(&["login", "--from-grant-stdin"]),
            runtime_env: HashMap::from([("BETLY_NO_UPDATE_CHECK".into(), "1".into())]),
            login_mode: LoginMode::Browser,
            registry_url: None,
        };
        let extra = HashMap::from([("BETLY_HOME".into(), "/tmp/team-a-betly".into())]);

        let ok = bootstrap_login_in(root, &spec, "opaque-grant-xyz", &extra)
            .await
            .unwrap();
        assert!(ok.authenticated);
        assert_eq!(ok.version, "0.2.0");
        let seen = fs::read_to_string(&captured).unwrap();
        assert_eq!(
            seen,
            "argv=login --from-grant-stdin|env=1|home=/tmp/team-a-betly|stdin=opaque-grant-xyz"
        );
        // Grant must NEVER appear in argv.
        assert!(!seen.split('|').next().unwrap().contains("opaque-grant-xyz"));

        // Non-zero exit scrubs grant from error message.
        let err = bootstrap_login_in(root, &spec, "bad-secret-grant", &extra)
            .await
            .unwrap_err();
        assert!(!err.contains("bad-secret-grant"));
        assert!(err.contains("[redacted]"));

        // Control chars in grant rejected before spawning.
        assert!(bootstrap_login_in(root, &spec, "line1\nline2", &extra)
            .await
            .is_err());
    }
}
