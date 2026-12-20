//! Ops and diagnostics: `amuxd info`, `logs`, `restart`, `mqtt recover`.
//!
//! `info` reads the unauthenticated loopback `/v1/healthz` and `/v1/info`.
//! `mqtt recover` needs the `admin` scope. Output: the `amuxd app` contract,
//! except `logs --follow`, which streams the file.

use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use clap::{Args, Subcommand};
use serde_json::{json, Value};

use super::daemon_http::LocalDaemonClient;
use super::envelope::{call_http_scoped, emit, error_envelope, success, unreachable, usage};

#[derive(Args, Debug)]
pub struct OutputArgs {
    /// json (default), table, or file:<path>.
    #[arg(
        short = 'o',
        long = "output",
        global = true,
        default_value = "json",
        hide_default_value = true
    )]
    pub output: String,
}

#[derive(Args, Debug)]
pub struct InfoArgs {
    #[command(flatten)]
    pub output: OutputArgs,
}

#[derive(Args, Debug)]
pub struct LogsArgs {
    #[command(flatten)]
    pub output: OutputArgs,
    /// Follow the log as it grows (Ctrl-C to stop). Prints raw lines.
    #[arg(short = 'f', long)]
    pub follow: bool,
    /// How many lines from the end to show (default 50).
    #[arg(short = 'n', long = "lines", default_value_t = 50)]
    pub lines: usize,
}

#[derive(Args, Debug)]
pub struct RestartArgs {
    #[command(flatten)]
    pub output: OutputArgs,
}

#[derive(Args, Debug)]
pub struct MqttArgs {
    #[command(flatten)]
    pub output: OutputArgs,
    #[command(subcommand)]
    pub action: MqttAction,
}

#[derive(Subcommand, Debug)]
pub enum MqttAction {
    /// Ask the running daemon to recover its MQTT connection.
    ///
    /// Example: amuxd mqtt recover --reason user_requested
    Recover {
        /// startup, visibility_resume, long_visibility_resume, network_online,
        /// user_requested, watchdog, or credential_rejected.
        #[arg(long)]
        reason: String,
    },
}

#[derive(Args, Debug)]
pub struct StatusArgs {
    /// json, table, or file:<path>. Without `-o`, `status` keeps its
    /// historical one-line text so existing scripts do not break.
    #[arg(short = 'o', long = "output")]
    pub output: Option<String>,
}

pub fn run_info(args: InfoArgs) -> anyhow::Result<i32> {
    Ok(emit(&args.output.output, info_envelope()))
}

pub fn run_status(args: StatusArgs) -> anyhow::Result<i32> {
    match args.output.as_deref() {
        None => {
            super::process::run_status()?;
            Ok(0)
        }
        Some(output) => Ok(emit(output, status_envelope())),
    }
}

pub fn run_logs(args: LogsArgs) -> anyhow::Result<i32> {
    let path = crate::config::layout::logs_dir().join("amuxd.log");
    if args.follow {
        return follow_log(&path, args.lines);
    }
    Ok(emit(&args.output.output, logs_envelope(&path, args.lines)))
}

pub fn run_restart(args: RestartArgs) -> anyhow::Result<i32> {
    Ok(emit(&args.output.output, restart_envelope()))
}

pub fn run_mqtt(args: MqttArgs) -> anyhow::Result<i32> {
    let envelope = match args.action {
        MqttAction::Recover { reason } => {
            let reason = reason.trim();
            if crate::mqtt::MqttRecoveryReason::parse(reason).is_none() {
                usage(
                    "invalid_reason",
                    format!(
                        "unknown MQTT recovery reason {reason:?}; one of startup, visibility_resume, long_visibility_resume, network_online, user_requested, watchdog, credential_rejected"
                    ),
                    Some("amuxd mqtt recover --help"),
                )
                .envelope()
            } else {
                call_http_scoped(
                    "mqtt-cli",
                    &["admin"],
                    reqwest::Method::POST,
                    "/v1/mqtt/recover",
                    Some(json!({ "reason": reason })),
                    None,
                )?
            }
        }
    };
    Ok(emit(&args.output.output, envelope))
}

fn info_envelope() -> Value {
    let rt = match tokio::runtime::Runtime::new() {
        Ok(rt) => rt,
        Err(e) => return unreachable(e),
    };
    rt.block_on(async {
        let health = match LocalDaemonClient::get_unauthenticated("/v1/healthz").await {
            Ok(v) => v,
            Err(e) => return unreachable(e),
        };
        let info = match LocalDaemonClient::get_unauthenticated("/v1/info").await {
            Ok(v) => v,
            Err(e) => return unreachable(e),
        };
        success(json!({
            "healthz": health,
            "version": info.get("version").cloned().unwrap_or(Value::Null),
            "startedAt": info.get("started_at").cloned().unwrap_or(Value::Null),
            "uptimeSeconds": info.get("uptime_seconds").cloned().unwrap_or(Value::Null),
            "actorId": info.get("actor_id").cloned().unwrap_or(Value::Null),
            "deviceId": info.get("device_id").cloned().unwrap_or(Value::Null),
            "backendKind": info.get("backend_kind").cloned().unwrap_or(Value::Null),
            "cloudAuth": info.get("cloud_auth").cloned().unwrap_or(Value::Null),
            "mqttConnected": info.get("mqtt_connected").cloned().unwrap_or(Value::Null),
            "mqtt": info.get("mqtt").cloned().unwrap_or(Value::Null),
        }))
    })
}

fn status_envelope() -> Value {
    let pidfile = crate::config::DaemonConfig::pid_path();
    let pid = std::fs::read_to_string(&pidfile)
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok());
    let running = pid.map(super::process::pid_is_alive).unwrap_or(false);
    let mut data = json!({
        "running": running,
        "pid": pid,
        "pidfile": pidfile.display().to_string(),
    });
    if running {
        let info = info_envelope();
        if info["ok"] == true {
            data["info"] = info["data"].clone();
        }
    }
    success(data)
}

pub(crate) fn tail_lines(text: &str, n: usize) -> Vec<String> {
    if n == 0 {
        return Vec::new();
    }
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].iter().map(|s| (*s).to_string()).collect()
}

fn logs_envelope(path: &Path, n: usize) -> Value {
    match std::fs::read_to_string(path) {
        Ok(text) => success(json!({
            "path": path.display().to_string(),
            "items": tail_lines(&text, n),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => error_envelope(
            "not_found",
            &format!("no log at {}", path.display()),
            Some("amuxd start"),
            5,
            false,
        ),
        Err(e) => error_envelope(
            "unreadable_file",
            &format!("read {}: {e}", path.display()),
            None,
            7,
            false,
        ),
    }
}

fn follow_log(path: &Path, n: usize) -> anyhow::Result<i32> {
    if !path.exists() {
        let envelope = logs_envelope(path, n);
        println!("{}", envelope);
        return Ok(5);
    }
    let text = std::fs::read_to_string(path).unwrap_or_default();
    for line in tail_lines(&text, n) {
        println!("{line}");
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::End(0))?;
    let mut reader = BufReader::new(file);
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            std::thread::sleep(Duration::from_millis(250));
            // Re-open if the log rotated (the inode we hold may be the old file).
            if let Ok(meta) = std::fs::metadata(path) {
                if let Ok(pos) = reader.get_ref().stream_position() {
                    if meta.len() < pos {
                        let file = File::open(path)?;
                        reader = BufReader::new(file);
                    }
                }
            }
            continue;
        }
        print!("{line}");
    }
}

fn restart_envelope() -> Value {
    match crate::service::restart_installed() {
        Ok(crate::service::RestartOutcome::Restarted) => {
            success(json!({ "restarted": true, "via": "service" }))
        }
        Ok(crate::service::RestartOutcome::NotRunning) => match spawn_start() {
            Ok(()) => success(json!({ "restarted": true, "via": "start", "wasRunning": false })),
            Err(e) => error_envelope(
                "restart_failed",
                &e.to_string(),
                Some("amuxd start"),
                7,
                false,
            ),
        },
        Ok(crate::service::RestartOutcome::Unsupervised) => {
            if let Err(e) = super::process::run_stop() {
                return error_envelope(
                    "restart_failed",
                    &format!("stop: {e}"),
                    Some("amuxd stop"),
                    7,
                    false,
                );
            }
            match spawn_start() {
                Ok(()) => success(json!({ "restarted": true, "via": "stop-start" })),
                Err(e) => error_envelope(
                    "restart_failed",
                    &format!("stopped, but start failed: {e}"),
                    Some("amuxd start"),
                    7,
                    false,
                ),
            }
        }
        Err(e) => error_envelope(
            "restart_failed",
            &e.to_string(),
            Some("amuxd status"),
            7,
            false,
        ),
    }
}

fn spawn_start() -> anyhow::Result<()> {
    let exe = std::env::current_exe()?;
    let log_dir = crate::config::layout::logs_dir();
    std::fs::create_dir_all(&log_dir)?;
    let stdout = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("amuxd.out.log"))?;
    let stderr = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("amuxd.err.log"))?;
    let mut cmd = Command::new(exe);
    cmd.arg("start")
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    // Give the new process a moment to write the pidfile / HTTP port.
    std::thread::sleep(Duration::from_millis(400));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn tail_keeps_the_last_n_lines() {
        assert_eq!(tail_lines("a\nb\nc\n", 2), vec!["b", "c"]);
        assert_eq!(tail_lines("a\nb\n", 10), vec!["a", "b"]);
        assert!(tail_lines("a\n", 0).is_empty());
    }

    #[test]
    fn mqtt_recover_parses_and_rejects_unknown_reasons_at_runtime() {
        match crate::cli::Cli::try_parse_from([
            "amuxd",
            "mqtt",
            "recover",
            "--reason",
            "user_requested",
        ])
        .unwrap()
        .command
        {
            crate::cli::Commands::Mqtt(args) => match args.action {
                MqttAction::Recover { reason } => assert_eq!(reason, "user_requested"),
            },
            _ => unreachable!(),
        }
        assert!(crate::mqtt::MqttRecoveryReason::parse("user_requested").is_some());
        assert!(crate::mqtt::MqttRecoveryReason::parse("nope").is_none());
    }

    #[test]
    fn logs_and_info_parse() {
        match crate::cli::Cli::try_parse_from(["amuxd", "logs", "-n", "20", "-f"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Logs(args) => {
                assert!(args.follow);
                assert_eq!(args.lines, 20);
            }
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from(["amuxd", "info", "-o", "table"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Info(args) => assert_eq!(args.output.output, "table"),
            _ => unreachable!(),
        }
        match crate::cli::Cli::try_parse_from(["amuxd", "status", "-o", "json"])
            .unwrap()
            .command
        {
            crate::cli::Commands::Status(args) => {
                assert_eq!(args.output.as_deref(), Some("json"));
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn missing_log_is_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let envelope = logs_envelope(&dir.path().join("missing.log"), 10);
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["error"]["exit"], 5);
    }
}
