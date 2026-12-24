//! Reports a frozen UI to Sentry from the Rust process.
//!
//! When the WebView's renderer is stuck (a long render, a layout loop), the
//! page itself cannot report anything: its JS thread is the thing that is
//! stuck. Windows then shows "TeamClu 未响应" (WER `AppHangXProcB1`, a
//! cross-process hang: the window thread waits on the renderer) and the user
//! force-closes the app. None of that reached Sentry.
//!
//! The page sends `ui_heartbeat` every couple of seconds while it is visible.
//! A thread here notices when the heartbeats stop and reports the stall from
//! the Rust side, where the event loop and Sentry's transport thread are still
//! free. Three events can come out of one freeze:
//!
//! - `ui_unresponsive`: no heartbeat for [`STALL_THRESHOLD`] while visible.
//! - `ui_unresponsive_recovered`: heartbeats came back; carries how long.
//! - `ui_unresponsive_quit`: the app was quit or killed while still frozen,
//!   found on the next launch through a marker file.
//!
//! The watchdog never calls window APIs: on macOS those dispatch to the main
//! thread and would block on the very freeze being measured. Visibility comes
//! from the page (`document.visibilityState`), which also covers minimized
//! windows, where browsers throttle timers and heartbeats legitimately stop.
//!
//! Each report also says whether the host's main thread was the stuck one
//! (TEAMCLU-RUST-1C/1E: heartbeats stopped while the page saw no long task):
//!
//! - a probe posted with `run_on_main_thread` every poll, never waited on;
//!   one still pending past [`MAIN_PROBE_THRESHOLD`] means the event loop is
//!   blocked (`main_thread_blocked_ms`, tag `ui.main_thread`);
//! - the IPC commands dispatched last, and the one executing inside the
//!   dispatch right now. A sync (non-async) Tauri command runs inline there,
//!   on the main thread, so a long one shows up as `main_thread_command`.
//! - what the page itself saw: IPC calls still pending and recent slow ones
//!   (`page_pending_invokes` / `page_slow_invokes`). The hook above sees only
//!   the app's commands; plugin commands — plugin-fs's sync `stat`/`exists`
//!   among them, which also run on the main thread — show up only here.
//!
//! A native file dialog (`safe_open_dialog` / `safe_save_dialog`) holds the
//! main thread while the user picks a file. Heartbeats stop then too, but that
//! is the user taking their time, not a freeze; the clock restarts when the
//! dialog closes.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// No heartbeat for this long while visible counts as a freeze. Windows marks
/// a window "not responding" after ~5s; 15s keeps slow-but-alive moments out.
const STALL_THRESHOLD: Duration = Duration::from_secs(15);
const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// A poll that wakes up much later than [`POLL_INTERVAL`] means the machine
/// slept (Windows' monotonic clock keeps counting through sleep). Heartbeats
/// could not arrive either, so the gap is not a freeze.
const SLEEP_GAP: Duration = Duration::from_secs(10);
const MARKER_FILE: &str = "ui-hang.json";
/// A main-thread probe still pending after this long means the event loop is
/// blocked. Probes go out every [`POLL_INTERVAL`] and normally run within
/// milliseconds, so anything under a poll and a bit is just timing.
const MAIN_PROBE_THRESHOLD: Duration = Duration::from_secs(3);
const RECENT_COMMANDS: usize = 8;
/// Sent every couple of seconds by the page itself: it would push every other
/// command out of the recent list.
const UNTRACKED_COMMANDS: &[&str] = &["ui_heartbeat"];
/// Sync commands that wait for the user in a native modal dialog.
const MODAL_COMMANDS: &[&str] = &["safe_open_dialog", "safe_save_dialog"];

/// The most recent long task the page observed before this heartbeat.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LongTaskInfo {
    pub duration_ms: f64,
    /// Milliseconds before the heartbeat was sent.
    pub ago_ms: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiBeat {
    pub visible: bool,
    #[serde(default)]
    pub route: Option<String>,
    #[serde(default)]
    pub last_long_task: Option<LongTaskInfo>,
    #[serde(default)]
    pub long_tasks_last_minute: u32,
    /// IPC calls the page is still waiting on, oldest first.
    #[serde(default)]
    pub pending_invokes: Vec<String>,
    /// Recent IPC calls that took long, most recent last.
    #[serde(default)]
    pub slow_invokes: Vec<String>,
}

#[derive(Debug, Default)]
struct WatchState {
    last_beat: Option<Instant>,
    visible: bool,
    route: String,
    last_long_task: Option<LongTaskInfo>,
    long_tasks_last_minute: u32,
    pending_invokes: Vec<String>,
    slow_invokes: Vec<String>,
    /// Set once a stall has been reported, so one freeze is one event.
    stalled_since: Option<Instant>,
}

#[derive(Debug, PartialEq)]
enum PollAction {
    Nothing,
    ReportStall { silent_for: Duration },
}

#[derive(Debug, PartialEq)]
enum BeatAction {
    Nothing,
    ReportRecovered { frozen_for: Duration },
}

fn state() -> &'static Mutex<WatchState> {
    static STATE: OnceLock<Mutex<WatchState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(WatchState::default()))
}

impl WatchState {
    fn on_beat(&mut self, beat: UiBeat, now: Instant) -> BeatAction {
        let action = match (self.stalled_since, self.last_beat) {
            (Some(_), Some(last)) => BeatAction::ReportRecovered {
                frozen_for: now.saturating_duration_since(last),
            },
            _ => BeatAction::Nothing,
        };
        self.last_beat = Some(now);
        self.visible = beat.visible;
        if let Some(route) = beat.route {
            self.route = route;
        }
        self.last_long_task = beat.last_long_task;
        self.long_tasks_last_minute = beat.long_tasks_last_minute;
        self.pending_invokes = beat.pending_invokes;
        self.slow_invokes = beat.slow_invokes;
        self.stalled_since = None;
        action
    }

    fn on_poll(&mut self, now: Instant, slept: bool, in_modal: bool) -> PollAction {
        let Some(last) = self.last_beat else {
            return PollAction::Nothing; // page has not loaded yet
        };
        if slept || (in_modal && self.stalled_since.is_none()) {
            // Restart the clock instead of reporting the sleep, or the time
            // the user spends in a file dialog, as a freeze.
            self.last_beat = Some(now);
            return PollAction::Nothing;
        }
        if !self.visible || self.stalled_since.is_some() {
            return PollAction::Nothing;
        }
        let silent_for = now.saturating_duration_since(last);
        if silent_for < STALL_THRESHOLD {
            return PollAction::Nothing;
        }
        self.stalled_since = Some(now);
        PollAction::ReportStall { silent_for }
    }
}

/// Heartbeat from the page. Async so it runs on the runtime pool rather than
/// queueing behind the main thread.
#[tauri::command]
pub async fn ui_heartbeat(beat: UiBeat) {
    let action = match state().lock() {
        Ok(mut guard) => guard.on_beat(beat, Instant::now()),
        Err(_) => return,
    };
    if let BeatAction::ReportRecovered { frozen_for } = action {
        clear_marker();
        let snapshot = snapshot();
        report(
            "ui_unresponsive_recovered",
            sentry::Level::Warning,
            &snapshot,
            Some(frozen_for),
        );
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    route: String,
    last_long_task: Option<LongTaskInfo>,
    long_tasks_last_minute: u32,
    /// Unix seconds when the stall was detected (marker file only).
    #[serde(default)]
    detected_at: u64,
    #[serde(default)]
    main_thread_blocked_ms: Option<u64>,
    #[serde(default)]
    main_thread_command: Option<String>,
    #[serde(default)]
    recent_commands: Vec<String>,
    #[serde(default)]
    page_pending_invokes: Vec<String>,
    #[serde(default)]
    page_slow_invokes: Vec<String>,
}

fn snapshot() -> Snapshot {
    let mut snap = state()
        .lock()
        .map(|s| Snapshot {
            route: s.route.clone(),
            last_long_task: s.last_long_task.clone(),
            long_tasks_last_minute: s.long_tasks_last_minute,
            page_pending_invokes: s.pending_invokes.clone(),
            page_slow_invokes: s.slow_invokes.clone(),
            ..Snapshot::default()
        })
        .unwrap_or_default();
    if let Ok(diag) = main_thread().lock() {
        diag.fill(&mut snap, Instant::now());
    }
    snap
}

/// What the host's main thread was doing, for the stall reports.
#[derive(Debug, Default)]
struct MainThreadDiag {
    /// When the probe now pending was posted; `None` once it has run.
    probe_sent: Option<Instant>,
    /// The command executing inside the IPC dispatch, and since when.
    running: Option<(String, Instant)>,
    /// Most recent first.
    recent: VecDeque<(String, Instant)>,
}

impl MainThreadDiag {
    /// Whether to post a probe now: one at a time, so a blocked thread does
    /// not pile them up and the pending one keeps its age.
    fn should_probe(&mut self, now: Instant) -> bool {
        if self.probe_sent.is_some() {
            return false;
        }
        self.probe_sent = Some(now);
        true
    }

    fn probe_ran(&mut self) {
        self.probe_sent = None;
    }

    fn command_started(&mut self, name: &str, now: Instant) {
        if UNTRACKED_COMMANDS.contains(&name) {
            return;
        }
        self.running = Some((name.to_string(), now));
        self.recent.push_front((name.to_string(), now));
        self.recent.truncate(RECENT_COMMANDS);
    }

    fn in_modal(&self) -> bool {
        self.running
            .as_ref()
            .is_some_and(|(name, _)| MODAL_COMMANDS.contains(&name.as_str()))
    }

    fn command_finished(&mut self, name: &str) {
        if self.running.as_ref().is_some_and(|(n, _)| n == name) {
            self.running = None;
        }
    }

    fn fill(&self, snap: &mut Snapshot, now: Instant) {
        let ms = |since: Instant| now.saturating_duration_since(since).as_millis() as u64;
        snap.main_thread_blocked_ms = self
            .probe_sent
            .filter(|sent| now.saturating_duration_since(*sent) >= MAIN_PROBE_THRESHOLD)
            .map(ms);
        snap.main_thread_command = self
            .running
            .as_ref()
            .map(|(name, since)| format!("{name} ({}ms)", ms(*since)));
        snap.recent_commands = self
            .recent
            .iter()
            .map(|(name, at)| format!("{name} -{}ms", ms(*at)))
            .collect();
    }
}

fn main_thread() -> &'static Mutex<MainThreadDiag> {
    static DIAG: OnceLock<Mutex<MainThreadDiag>> = OnceLock::new();
    DIAG.get_or_init(|| Mutex::new(MainThreadDiag::default()))
}

/// Wraps the app's invoke handler to note which command is being dispatched.
/// A sync command runs to completion inside `handler`; an async one is only
/// spawned there, so it is cleared again at once.
pub fn track_commands<R, F>(
    handler: F,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    R: tauri::Runtime,
    F: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        let name = invoke.message.command().to_string();
        if let Ok(mut diag) = main_thread().lock() {
            diag.command_started(&name, Instant::now());
        }
        let handled = handler(invoke);
        if let Ok(mut diag) = main_thread().lock() {
            diag.command_finished(&name);
        }
        handled
    }
}

/// Post a probe unless one is still pending. Never waits for it.
fn probe_main_thread(app: &tauri::AppHandle, now: Instant) {
    let post = main_thread()
        .lock()
        .map(|mut d| d.should_probe(now))
        .unwrap_or(false);
    if !post {
        return;
    }
    let posted = app.run_on_main_thread(|| {
        if let Ok(mut d) = main_thread().lock() {
            d.probe_ran();
        }
    });
    if posted.is_err() {
        // The event loop is gone (quitting): nothing to measure.
        if let Ok(mut d) = main_thread().lock() {
            d.probe_ran();
        }
    }
}

fn webview_version() -> String {
    tauri::webview_version().unwrap_or_else(|_| "unknown".into())
}

/// Coarse duration bucket for a tag, so issues can be filtered by severity.
fn duration_bucket(d: Duration) -> &'static str {
    match d.as_secs() {
        0..=29 => "15-30s",
        30..=59 => "30-60s",
        60..=299 => "1-5min",
        _ => "5min+",
    }
}

fn report(kind: &str, level: sentry::Level, snap: &Snapshot, duration: Option<Duration>) {
    let route = if snap.route.is_empty() {
        "unknown"
    } else {
        snap.route.as_str()
    };
    let message = match duration {
        Some(d) => format!("{kind}: route={route} for {}s", d.as_secs()),
        None => format!("{kind}: route={route}"),
    };
    crate::soft_log::warn(&format!("[UiWatchdog] {message}"));
    sentry::with_scope(
        |scope| {
            scope.set_tag("ui.kind", kind);
            scope.set_tag("ui.route", route);
            scope.set_tag("webview.version", webview_version());
            if let Some(d) = duration {
                scope.set_tag("ui.frozen", duration_bucket(d));
                scope.set_extra("frozen_secs", d.as_secs().into());
            }
            if let Some(task) = &snap.last_long_task {
                scope.set_extra("last_long_task_ms", task.duration_ms.into());
                scope.set_extra("last_long_task_ago_ms", task.ago_ms.into());
            }
            scope.set_extra("long_tasks_last_minute", snap.long_tasks_last_minute.into());
            scope.set_tag(
                "ui.main_thread",
                if snap.main_thread_blocked_ms.is_some() {
                    "blocked"
                } else {
                    "responsive"
                },
            );
            if let Some(ms) = snap.main_thread_blocked_ms {
                scope.set_extra("main_thread_blocked_ms", ms.into());
            }
            if let Some(command) = &snap.main_thread_command {
                scope.set_extra("main_thread_command", command.clone().into());
            }
            if !snap.recent_commands.is_empty() {
                scope.set_extra("recent_commands", snap.recent_commands.join(", ").into());
            }
            if !snap.page_pending_invokes.is_empty() {
                scope.set_extra(
                    "page_pending_invokes",
                    snap.page_pending_invokes.join(", ").into(),
                );
            }
            if !snap.page_slow_invokes.is_empty() {
                scope.set_extra(
                    "page_slow_invokes",
                    snap.page_slow_invokes.join(", ").into(),
                );
            }
            // One issue per kind and page, not one per duration.
            scope.set_fingerprint(Some(&[kind, route]));
        },
        || sentry::capture_message(&message, level),
    );
}

fn marker_path() -> PathBuf {
    crate::commands::brand_home_dir().join(MARKER_FILE)
}

fn write_marker(snap: &Snapshot) {
    let mut snap = snap.clone();
    snap.detected_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(json) = serde_json::to_vec(&snap) {
        let _ = std::fs::write(marker_path(), json);
    }
}

fn clear_marker() {
    let _ = std::fs::remove_file(marker_path());
}

/// A marker left by the previous run means it ended while frozen.
fn report_previous_run() {
    let path = marker_path();
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let _ = std::fs::remove_file(&path);
    let Ok(snap) = serde_json::from_slice::<Snapshot>(&bytes) else {
        return;
    };
    report("ui_unresponsive_quit", sentry::Level::Error, &snap, None);
}

/// Start the watchdog thread. Call once from setup.
pub fn spawn(app: tauri::AppHandle) {
    report_previous_run();
    let spawned = std::thread::Builder::new()
        .name("ui-watchdog".into())
        .spawn(move || {
            let mut last_poll = Instant::now();
            loop {
                std::thread::sleep(POLL_INTERVAL);
                let now = Instant::now();
                let slept = now.saturating_duration_since(last_poll) > SLEEP_GAP;
                last_poll = now;

                if is_exiting(&app) {
                    return;
                }
                if !slept {
                    probe_main_thread(&app, now);
                }
                let in_modal = main_thread().lock().is_ok_and(|d| d.in_modal());
                let action = match state().lock() {
                    Ok(mut guard) => guard.on_poll(now, slept, in_modal),
                    Err(_) => return,
                };
                if let PollAction::ReportStall { silent_for } = action {
                    let snap = snapshot();
                    write_marker(&snap);
                    report(
                        "ui_unresponsive",
                        sentry::Level::Error,
                        &snap,
                        Some(silent_for),
                    );
                }
            }
        });
    if let Err(err) = spawned {
        log::warn!("[UiWatchdog] failed to start: {err}");
    }
}

fn is_exiting(app: &tauri::AppHandle) -> bool {
    use tauri::Manager;
    app.try_state::<crate::commands::amuxd_supervisor::AmuxdSupervisor>()
        .is_some_and(|s| s.is_exiting())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn beat(visible: bool) -> UiBeat {
        UiBeat {
            visible,
            route: Some("skills".into()),
            last_long_task: None,
            long_tasks_last_minute: 0,
            pending_invokes: Vec::new(),
            slow_invokes: Vec::new(),
        }
    }

    #[test]
    fn no_report_before_first_heartbeat() {
        let mut s = WatchState::default();
        let t0 = Instant::now();
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(60), false, false),
            PollAction::Nothing
        );
    }

    #[test]
    fn reports_once_per_freeze_and_then_recovery() {
        let mut s = WatchState::default();
        let t0 = Instant::now();
        s.on_beat(beat(true), t0);
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(10), false, false),
            PollAction::Nothing
        );
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(16), false, false),
            PollAction::ReportStall {
                silent_for: Duration::from_secs(16)
            }
        );
        // Still frozen: not reported again.
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(40), false, false),
            PollAction::Nothing
        );
        assert_eq!(
            s.on_beat(beat(true), t0 + Duration::from_secs(50)),
            BeatAction::ReportRecovered {
                frozen_for: Duration::from_secs(50)
            }
        );
        // A later freeze is a new event.
        assert!(matches!(
            s.on_poll(t0 + Duration::from_secs(70), false, false),
            PollAction::ReportStall { .. }
        ));
    }

    #[test]
    fn hidden_page_is_not_a_freeze() {
        let mut s = WatchState::default();
        let t0 = Instant::now();
        s.on_beat(beat(false), t0);
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(120), false, false),
            PollAction::Nothing
        );
        assert_eq!(
            s.on_beat(beat(true), t0 + Duration::from_secs(121)),
            BeatAction::Nothing
        );
    }

    #[test]
    fn machine_sleep_restarts_the_clock() {
        let mut s = WatchState::default();
        let t0 = Instant::now();
        s.on_beat(beat(true), t0);
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(600), true, false),
            PollAction::Nothing
        );
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(605), false, false),
            PollAction::Nothing
        );
    }

    #[test]
    fn a_file_dialog_is_not_a_freeze() {
        let mut s = WatchState::default();
        let t0 = Instant::now();
        s.on_beat(beat(true), t0);
        // The user spends a minute in the dialog: no beats, no report.
        for secs in [10, 30, 60] {
            assert_eq!(
                s.on_poll(t0 + Duration::from_secs(secs), false, true),
                PollAction::Nothing
            );
        }
        // Dialog closed: the clock starts from the last modal poll, so a real
        // freeze right after still reports once its own threshold passes.
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(70), false, false),
            PollAction::Nothing
        );
        assert_eq!(
            s.on_poll(t0 + Duration::from_secs(76), false, false),
            PollAction::ReportStall {
                silent_for: Duration::from_secs(16)
            }
        );
    }

    #[test]
    fn modal_is_read_from_the_running_command() {
        let mut d = MainThreadDiag::default();
        let t0 = Instant::now();
        assert!(!d.in_modal());
        d.command_started("safe_open_dialog", t0);
        assert!(d.in_modal());
        d.command_finished("safe_open_dialog");
        assert!(!d.in_modal());
        d.command_started("voice_input_start", t0);
        assert!(!d.in_modal());
    }

    #[test]
    fn page_invoke_timing_reaches_the_snapshot() {
        let t0 = Instant::now();
        let mut b = beat(true);
        b.pending_invokes = vec!["plugin:fs|exists 5300ms".into()];
        b.slow_invokes = vec!["plugin:fs|stat 9700ms -300ms".into()];
        state().lock().unwrap().on_beat(b, t0);
        let snap = snapshot();
        assert_eq!(snap.page_pending_invokes, vec!["plugin:fs|exists 5300ms"]);
        assert_eq!(snap.page_slow_invokes, vec!["plugin:fs|stat 9700ms -300ms"]);
        let back: Snapshot = serde_json::from_slice(&serde_json::to_vec(&snap).unwrap()).unwrap();
        assert_eq!(back.page_slow_invokes, snap.page_slow_invokes);
    }

    #[test]
    fn route_is_kept_when_a_beat_omits_it() {
        let mut s = WatchState::default();
        let t0 = Instant::now();
        s.on_beat(beat(true), t0);
        let mut b = beat(true);
        b.route = None;
        s.on_beat(b, t0 + Duration::from_secs(2));
        assert_eq!(s.route, "skills");
    }

    #[test]
    fn pending_probe_past_threshold_reads_as_blocked() {
        let mut d = MainThreadDiag::default();
        let t0 = Instant::now();
        assert!(d.should_probe(t0));
        // Only one probe at a time: the pending one keeps its age.
        assert!(!d.should_probe(t0 + Duration::from_secs(2)));

        let mut snap = Snapshot::default();
        d.fill(&mut snap, t0 + Duration::from_secs(2));
        assert_eq!(snap.main_thread_blocked_ms, None);

        d.fill(&mut snap, t0 + Duration::from_secs(16));
        assert_eq!(snap.main_thread_blocked_ms, Some(16_000));

        d.probe_ran();
        d.fill(&mut snap, t0 + Duration::from_secs(17));
        assert_eq!(snap.main_thread_blocked_ms, None);
        assert!(d.should_probe(t0 + Duration::from_secs(18)));
    }

    #[test]
    fn sync_command_shows_while_it_runs_and_recent_list_is_bounded() {
        let mut d = MainThreadDiag::default();
        let t0 = Instant::now();
        d.command_started("voice_input_start", t0);
        let mut snap = Snapshot::default();
        d.fill(&mut snap, t0 + Duration::from_millis(1500));
        assert_eq!(
            snap.main_thread_command.as_deref(),
            Some("voice_input_start (1500ms)")
        );
        d.command_finished("voice_input_start");
        d.fill(&mut snap, t0 + Duration::from_millis(1600));
        assert_eq!(snap.main_thread_command, None);
        assert_eq!(snap.recent_commands, vec!["voice_input_start -1600ms"]);

        // Heartbeats would crowd everything else out.
        d.command_started("ui_heartbeat", t0);
        for i in 0..20 {
            d.command_started(&format!("cmd_{i}"), t0);
            d.command_finished(&format!("cmd_{i}"));
        }
        d.fill(&mut snap, t0);
        assert_eq!(snap.recent_commands.len(), RECENT_COMMANDS);
        assert_eq!(snap.recent_commands[0], "cmd_19 -0ms");
        assert!(snap
            .recent_commands
            .iter()
            .all(|c| !c.starts_with("ui_heartbeat")));
    }

    #[test]
    fn marker_keeps_main_thread_fields_and_reads_old_markers() {
        let snap = Snapshot {
            route: "chat".into(),
            main_thread_blocked_ms: Some(20_000),
            main_thread_command: Some("safe_open_dialog (19000ms)".into()),
            recent_commands: vec!["safe_open_dialog -19000ms".into()],
            ..Snapshot::default()
        };
        let back: Snapshot = serde_json::from_slice(&serde_json::to_vec(&snap).unwrap()).unwrap();
        assert_eq!(back.main_thread_blocked_ms, Some(20_000));
        assert_eq!(
            back.main_thread_command.as_deref(),
            Some("safe_open_dialog (19000ms)")
        );
        assert_eq!(back.recent_commands, snap.recent_commands);

        // A marker written by the previous release.
        let old: Snapshot = serde_json::from_str(
            r#"{"route":"chat","lastLongTask":null,"longTasksLastMinute":0,"detectedAt":1}"#,
        )
        .unwrap();
        assert_eq!(old.main_thread_blocked_ms, None);
        assert!(old.recent_commands.is_empty());
    }
}
