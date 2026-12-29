//! Per-worktree pi process pool.
//!
//! One child per (isolation domain, process-env revision, canonical worktree).
//! Two modes:
//!
//! - **Host** (default): `node <cache>/pi/host/host.mjs` — the TeamClu
//!   multi-session host over the pi SDK. One process holds N concurrent
//!   `AgentSession`s; commands and events carry a `sessionId`. This is what
//!   makes several TeamClu sessions on one worktree run in parallel instead of
//!   failing with "pi is mid-turn on another session".
//! - **LegacyRpc**: `node <pi>/dist/cli.js --mode rpc` (the package's `bin`), the
//!   single-active-session protocol. Kept as the rollback switch
//!   (`[agents.pi] session_host = "rpc"`); nothing selects it on its own.
//!
//! Both run on the amuxd-managed Node against the amuxd-managed pi package
//! (`node_install`, `pi_install`): the paths are constants, not lookups.
//!
//! Sessions persist under `<state>/pi-sessions/<worktree-hash>/` via
//! `--session-dir` — keyed by worktree only, NOT by pool key, so a session
//! survives env changes and daemon restarts. Crash recovery is lazy: a dead
//! child is respawned on the next `ensure()` (attach / prompt).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{info, warn};

use crate::process_util::CommandNoWindow;
use crate::runtime::execution_context::{IsolationDomainKey, ProcessEnvRevision};

use super::client::PiClient;
use super::{events, Shared};

/// Soft cap on sessions held open inside one host process. Above it, the
/// least recently used idle session is `close_session`d before a new one is
/// opened; its route stays and the next prompt reopens it from its jsonl.
pub(crate) const MAX_OPEN_SESSIONS_PER_HOST: usize = 8;

/// Process pool key: the same three coordinates the opencode host pool
/// isolates on. Previously pi pooled on `worktree` alone with pool-global env
/// (first-wins per key), so workspace A's env stuck to the process and B could
/// never override it. Keying the pool on domain + env revision makes an env
/// change a *different process* instead of a silent leak.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct PoolKey {
    /// Only app attachments need a unique caller for PID-based app operations.
    pub(super) app_session: Option<String>,
    pub(crate) domain: IsolationDomainKey,
    pub(crate) env_revision: ProcessEnvRevision,
    /// Canonical worktree path.
    pub(crate) worktree: String,
}

impl PoolKey {
    pub(super) fn for_attachment(mut self, session: &str) -> Self {
        // One checkout can have multiple independent work bindings. A shared
        // host cannot prove which session ran a shell command. Keep the real
        // workspace domain for invalidation and never use this as authority.
        if crate::team_link::is_app_attachment(&self.worktree) {
            self.app_session = Some(session.to_owned());
        }
        self
    }
}

/// Spawn-affecting environment for one pool key. Carried by the caller on
/// every `ensure_with_env` (attach / workspace prewarm) and remembered per key
/// so a crash respawn (`ensure`) can rebuild the same process.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct SpawnEnv {
    pub(crate) extra_env: HashMap<String, String>,
    pub(crate) force_env_override: bool,
    /// `TEAMCLU_MCP_SERVERS` (JSON object string) — the workspace's other
    /// enabled local MCP servers, bridged into pi by the extension.
    pub(crate) mcp_servers: Option<String>,
}

/// How a spawned child speaks to us.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PiSessionMode {
    /// TeamClu multi-session host (`host.mjs`): commands/events carry
    /// `sessionId`, N sessions run concurrently.
    Host,
    /// `pi --mode rpc`: one active session, `switch_session` between them,
    /// guarded because switching destroys a live turn.
    LegacyRpc,
}

/// A live pi child for one pool key.
pub(crate) struct PiProcess {
    pub(crate) client: PiClient,
    pub(crate) mode: PiSessionMode,
    /// Fresh per spawn; reported as `host_generation_id` in startup metadata
    /// so "same worktree, respawned process" is observable.
    pub(crate) generation_id: String,
    /// Host mode: acp session id → last use. The set of sessions currently
    /// open inside the host (bounded by [`MAX_OPEN_SESSIONS_PER_HOST`]).
    pub(crate) open_sessions: parking_lot::Mutex<HashMap<String, Instant>>,
    /// LegacyRpc only: the acp session id currently active in this process.
    pub(crate) active_acp_session: parking_lot::Mutex<Option<String>>,
    /// LegacyRpc only. Held across "ask pi whether it is busy, then switch".
    /// Those are two round trips, and without the lock a second caller can
    /// pass the busy check with the answer the first one already invalidated.
    pub(crate) switch_lock: tokio::sync::Mutex<()>,
    child: parking_lot::Mutex<tokio::process::Child>,
    /// The child's process group (unix): the child is spawned as the leader of
    /// its own group so [`Self::kill`] can take its descendants with it.
    #[cfg(unix)]
    pgid: Option<u32>,
    /// Last few stderr lines from this child, for error reporting.
    ///
    /// When a child dies during startup its stdout carries nothing at all —
    /// node prints the reason (a bad extension, a bridge that could not spawn)
    /// to stderr and exits. Without this the daemon could only report "process
    /// exited before responding", which names the symptom and nothing else.
    stderr_tail: Arc<parking_lot::Mutex<std::collections::VecDeque<String>>>,
    /// Fingerprint of what this child was spawned with (binary + mode + env).
    /// `ensure` respawns when it no longer matches the wanted spawn.
    env_fingerprint: String,
    /// The env this child was spawned with, kept so a later `ensure` can say
    /// *what* changed when the fingerprint no longer matches, and can put it
    /// back when the replacement would be a degraded copy (see `ensure`).
    spawn_env: SpawnEnv,
    /// `node | package root | mode` this child was launched with.
    launch_desc: String,
    /// Set by every deliberate `kill()` (eviction, env-change respawn,
    /// shutdown). The stdout-EOF handler reads it to tell a crash — worth a
    /// respawn + `get_entries` backfill — from a child that was told to die
    /// and must stay dead.
    retired: std::sync::atomic::AtomicBool,
}

/// How many stderr lines to keep per child. Enough to carry a node stack trace
/// without turning an error message into a log dump.
const STDERR_TAIL_LINES: usize = 12;

impl PiProcess {
    /// The child's last stderr lines, newest last, as one string. Empty when it
    /// said nothing.
    pub(crate) fn stderr_tail(&self) -> String {
        let tail = self.stderr_tail.lock();
        tail.iter().cloned().collect::<Vec<_>>().join("\n")
    }

    pub(crate) fn is_alive(&self) -> bool {
        matches!(self.child.lock().try_wait(), Ok(None))
    }

    /// Kill the child and everything it started.
    ///
    /// Killing only the Node process orphaned its MCP stdio servers: each
    /// eviction left a set of them running with no parent to stop them, and
    /// evictions are routine (env change, credential change, idle reap). The
    /// child leads its own process group, so the signal goes to the group.
    /// Tools the agent started detached sit in their own session and are not
    /// reached, same as before.
    pub(crate) fn kill(&self) {
        self.retired
            .store(true, std::sync::atomic::Ordering::Release);
        let mut child = self.child.lock();
        #[cfg(unix)]
        if let Some(pgid) = self.pgid {
            // Only while the leader is unreaped: its pid then cannot have been
            // handed to another process, so the group id still names ours.
            if matches!(child.try_wait(), Ok(None)) {
                // SAFETY: plain syscall; a group that is already gone is ESRCH.
                unsafe {
                    libc::killpg(pgid as libc::pid_t, libc::SIGKILL);
                }
            }
        }
        let _ = child.start_kill();
    }

    pub(crate) fn is_retired(&self) -> bool {
        self.retired.load(std::sync::atomic::Ordering::Acquire)
    }
}

/// Pool of pi children keyed by [`PoolKey`].
pub(crate) struct PiProcessPool {
    procs: parking_lot::Mutex<HashMap<PoolKey, Arc<PiProcess>>>,
    /// Last spawn env per key — what a crash respawn uses.
    envs: parking_lot::Mutex<HashMap<PoolKey, SpawnEnv>>,
    /// Keys whose child outlived a refresh because it was mid-turn, and must
    /// be replaced once that turn settles. See [`Self::refresh_sparing`].
    pending_retire: parking_lot::Mutex<HashSet<PoolKey>>,
    /// When a child was first seen with no attached session. See
    /// [`Self::reap_idle`].
    unattached_since: parking_lot::Mutex<HashMap<PoolKey, Instant>>,
    context_service:
        parking_lot::RwLock<Option<Arc<crate::runtime::context_service::RuntimeContextService>>>,
}

impl PiProcessPool {
    pub(crate) fn new() -> Self {
        Self {
            procs: parking_lot::Mutex::new(HashMap::new()),
            envs: parking_lot::Mutex::new(HashMap::new()),
            pending_retire: parking_lot::Mutex::new(HashSet::new()),
            unattached_since: parking_lot::Mutex::new(HashMap::new()),
            context_service: parking_lot::RwLock::new(None),
        }
    }

    pub(crate) fn attach_context_service(
        &self,
        service: Arc<crate::runtime::context_service::RuntimeContextService>,
    ) {
        *self.context_service.write() = Some(service);
    }

    fn clear_generation_for_process(&self, proc: &PiProcess) {
        if let Some(service) = self.context_service.read().as_ref() {
            service.clear_generation(crate::proto::amux::AgentType::Pi, &proc.generation_id);
        }
    }

    fn retire_process(&self, proc: &PiProcess) {
        self.clear_generation_for_process(proc);
        if proc.is_alive() {
            // The pid ties this retirement to the `host pid=` the extension
            // stamps on its MCP startup lines. On Windows `kill` ends only the
            // Node process, so that host's MCP servers may outlive it; the
            // Windows install smoke dumps the process table to show whether
            // they do.
            info!(
                pid = ?proc.child.lock().id(),
                generation = %proc.generation_id,
                "retiring pi host"
            );
            proc.kill();
        }
    }

    /// Fingerprint of a wanted spawn: binary + resolved mode + env. A live
    /// child whose fingerprint differs is replaced by `ensure`.
    fn spawn_fingerprint(&self, env: &SpawnEnv, launch: &ResolvedLaunch) -> String {
        let mode = match launch.mode {
            LaunchMode::Host => "host",
            LaunchMode::LegacyRpc => "rpc",
        };
        // `env.mcp_servers` is deliberately not part of it. A live host takes
        // MCP changes in place: every attach rewrites `mcp.effective.json`
        // before it reaches here, and the extension watches that file and
        // re-bridges (and a new session bridges from the file, not the spawn
        // snapshot). Fingerprinting the list made two attaches whose MCP layers
        // differed — a team link landing between them — kill the shared host,
        // and with it a turn another session had running on it (#2059).
        // Sort extra env for a stable fingerprint regardless of map order.
        let mut extra: Vec<String> = env
            .extra_env
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        extra.sort();
        format!(
            "node={}\x1fpkg={}\x1fmode={mode}\x1fforce={}\x1fextra={}",
            launch.node.display(),
            launch.package_root.display(),
            env.force_env_override,
            extra.join("\x1e")
        )
    }

    pub(crate) fn get(&self, key: &PoolKey) -> Option<Arc<PiProcess>> {
        let mut procs = self.procs.lock();
        match procs.get(key) {
            Some(p) if p.is_alive() => Some(Arc::clone(p)),
            Some(_) => {
                procs.remove(key);
                None
            }
            None => None,
        }
    }

    /// Number of live children.
    pub(crate) fn live_count(&self) -> usize {
        self.procs.lock().values().filter(|p| p.is_alive()).count()
    }

    /// Any live child (used for the model catalog fallback).
    pub(crate) fn any_live(&self) -> Option<Arc<PiProcess>> {
        self.procs
            .lock()
            .values()
            .find(|p| p.is_alive())
            .map(Arc::clone)
    }

    /// Every live child.
    ///
    /// Used to fan a credential change out to the children already serving
    /// sessions: each holds its own `ModelRuntime`, so a provider signed in
    /// through one of them is invisible to the rest until they reload.
    pub(crate) fn all_live(&self) -> Vec<Arc<PiProcess>> {
        self.procs
            .lock()
            .values()
            .filter(|p| p.is_alive())
            .map(Arc::clone)
            .collect()
    }

    /// Kill children that have no attached session.
    ///
    /// `GET /v1/workspaces/:id/providers` rewrites `provider.team` and used to
    /// call [`Self::kill_all`]. The desktop fetches that list on the first send
    /// after daemon start, so the prompt's host died mid-request and the UI
    /// showed "pi prompt: process exited before responding". Prewarmed hosts
    /// with no session are idle and can be replaced; anything already in
    /// `keep` (a live attach, even before `turn_active`) must survive.
    pub(crate) fn kill_except(&self, keep: &HashSet<PoolKey>) -> usize {
        let victims: Vec<Arc<PiProcess>> = {
            let mut procs = self.procs.lock();
            let keys: Vec<PoolKey> = procs
                .keys()
                .filter(|k| !keep.contains(*k))
                .cloned()
                .collect();
            keys.into_iter().filter_map(|k| procs.remove(&k)).collect()
        };
        let mut killed = 0;
        for p in victims {
            self.clear_generation_for_process(&p);
            if p.is_alive() {
                p.kill();
                killed += 1;
            }
        }
        killed
    }

    /// Kill and drop all children. Returns the number that were alive.
    pub(crate) fn kill_all(&self) -> usize {
        // Spawn envs deliberately survive: a session prompting after an
        // eviction respawns its child through `ensure()`, which must still
        // carry the key's secrets/MCP payload.
        let procs: Vec<Arc<PiProcess>> = self.procs.lock().drain().map(|(_, p)| p).collect();
        let mut killed = 0;
        for p in procs {
            self.clear_generation_for_process(&p);
            if p.is_alive() {
                p.kill();
                killed += 1;
            }
        }
        killed
    }

    /// Replace every child except those in `busy`, and mark the busy ones to
    /// be replaced when their turn settles.
    ///
    /// A provider credential change has to reach every child, since each read
    /// its config at spawn. It used to be [`Self::kill_all`], which also took
    /// down turns that were running in other workspaces: one person saving an
    /// API key ended everyone else's reply on that machine. A child that is
    /// mid-turn now finishes on the credentials it started with and is
    /// replaced by [`Self::retire_if_pending`] afterwards. Returns the number
    /// killed now.
    pub(crate) fn refresh_sparing(&self, busy: &HashSet<PoolKey>) -> usize {
        let killed = self.kill_except(busy);
        let spared: Vec<PoolKey> = self
            .procs
            .lock()
            .iter()
            .filter(|(_, p)| p.is_alive())
            .map(|(k, _)| k.clone())
            .collect();
        if !spared.is_empty() {
            info!(
                spared = spared.len(),
                "pi hosts mid-turn kept; they are replaced when the turn settles"
            );
            self.pending_retire.lock().extend(spared);
        }
        killed
    }

    /// Whether `key`'s child is waiting to be replaced after its turn.
    pub(crate) fn is_pending_retire(&self, key: &PoolKey) -> bool {
        self.pending_retire.lock().contains(key)
    }

    /// Replace `key`'s child if a refresh spared it. The caller has checked
    /// that no turn is running on it. The next prompt respawns the child
    /// through [`Self::ensure`] with the recorded spawn env.
    pub(crate) fn retire_if_pending(&self, key: &PoolKey) -> bool {
        if !self.pending_retire.lock().remove(key) {
            return false;
        }
        let Some(proc) = self.procs.lock().remove(key) else {
            return false;
        };
        let was_alive = proc.is_alive();
        self.retire_process(&proc);
        if was_alive {
            info!(worktree = %key.worktree, "pi host replaced after its turn settled");
        }
        was_alive
    }

    /// Kill children that have had no attached session for `ttl`, and forget
    /// the bookkeeping of keys that have neither a child nor a session.
    ///
    /// Nothing else ends a child whose sessions have all detached: it stayed
    /// resident, with its MCP servers, until the daemon exited. On a small
    /// machine that is what the memory goes to. `attached` is every key some
    /// session routes to; `now` is passed in so the rule can be tested without
    /// waiting. Returns the number killed.
    pub(crate) fn reap_idle(
        &self,
        attached: &HashSet<PoolKey>,
        now: Instant,
        ttl: std::time::Duration,
    ) -> usize {
        let victims: Vec<Arc<PiProcess>> = {
            let mut procs = self.procs.lock();
            let mut since = self.unattached_since.lock();
            procs.retain(|_, p| p.is_alive());
            since.retain(|k, _| procs.contains_key(k) && !attached.contains(k));
            let mut expired = Vec::new();
            for key in procs.keys() {
                if attached.contains(key) {
                    continue;
                }
                let first_seen = *since.entry(key.clone()).or_insert(now);
                if now.saturating_duration_since(first_seen) >= ttl {
                    expired.push(key.clone());
                }
            }
            expired
                .into_iter()
                .filter_map(|k| {
                    since.remove(&k);
                    procs.remove(&k)
                })
                .collect()
        };
        let killed = victims.len();
        for p in &victims {
            self.retire_process(p);
        }
        // A key with no child and no session will never be respawned from its
        // recorded env; keeping it only keeps its secrets in memory. The key
        // carries the env revision, so every env change used to add one.
        {
            let procs = self.procs.lock();
            self.envs
                .lock()
                .retain(|k, _| procs.contains_key(k) || attached.contains(k));
            self.pending_retire.lock().retain(|k| procs.contains_key(k));
        }
        killed
    }

    /// Kill and drop the children of one isolation domain. Precise eviction:
    /// invalidating workspace A must not take down workspace B's sessions.
    pub(crate) fn kill_domain(&self, domain: &IsolationDomainKey) -> usize {
        let victims: Vec<(PoolKey, Arc<PiProcess>)> = {
            let mut procs = self.procs.lock();
            let keys: Vec<PoolKey> = procs
                .keys()
                .filter(|k| &k.domain == domain)
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|k| procs.remove(&k).map(|p| (k, p)))
                .collect()
        };
        let mut killed = 0;
        for (_key, p) in victims {
            self.clear_generation_for_process(&p);
            if p.is_alive() {
                p.kill();
                killed += 1;
            }
        }
        killed
    }

    /// Ensure a live child for `key`, recording `env` as the key's spawn env.
    #[track_caller]
    pub(crate) fn ensure_with_env(
        &self,
        shared: &Arc<Shared>,
        key: &PoolKey,
        env: SpawnEnv,
    ) -> crate::error::Result<Arc<PiProcess>> {
        self.envs.lock().insert(key.clone(), env);
        self.ensure(shared, key)
    }

    /// Ensure a live child for `key` using its recorded spawn env (empty when
    /// the key has never attached — e.g. a catalog probe).
    #[track_caller]
    pub(crate) fn ensure(
        &self,
        shared: &Arc<Shared>,
        key: &PoolKey,
    ) -> crate::error::Result<Arc<PiProcess>> {
        let caller = std::panic::Location::caller();
        let env = self.envs.lock().get(key).cloned().unwrap_or_default();
        let launch = self.resolve_launch();
        let want = self.spawn_fingerprint(&env, &launch);
        if let Some(p) = self.get(key) {
            if p.env_fingerprint == want {
                return Ok(p);
            }
            let diff = SpawnDiff::between(&p.spawn_env, &p.launch_desc, &env, &launch);
            // A respawn under the SAME key that would lose the team provider
            // can only be a degraded env (a probe's, or none at all): the key
            // carries a hash of the whole `extra_env`, so a real change to the
            // team provider (a team turning its gateway off) lands on a
            // different key and never comes through here. Swapping a working
            // host for one without team models is what made every following
            // `set_model team/…` fail with "Model not found" and every prompt
            // fall back to pi's `unknown/unknown` ("No API key found for the
            // selected model"). Keep the live host and its env instead.
            if let Some(lost) = diff.lost_team_binding() {
                warn!(
                    worktree = %key.worktree,
                    caller = %caller,
                    lost,
                    diff = %diff,
                    "pi env change would drop the team provider; keeping the live host"
                );
                self.envs.lock().insert(key.clone(), p.spawn_env.clone());
                return Ok(p);
            }
            // A turn is running on this host (any session routed to the key):
            // replacing it now would end that turn with no reply (#2059). Keep
            // it, and replace it once the turn settles — the same deferral a
            // credential refresh gets (`refresh_sparing`). The key's record
            // already holds the new env, so that respawn uses it.
            if super::busy_pool_keys(shared).contains(key) {
                info!(
                    worktree = %key.worktree,
                    caller = %caller,
                    diff = %diff,
                    "pi env changed mid-turn; keeping the host until the turn settles"
                );
                self.pending_retire.lock().insert(key.clone());
                return Ok(p);
            }
            // Env or mode changed since this child spawned (e.g. a prewarmed
            // child that predates the session's secrets) — replace.
            info!(
                worktree = %key.worktree,
                caller = %caller,
                diff = %diff,
                "pi env changed; respawning"
            );
            self.retire_process(&p);
            self.procs.lock().remove(key);
        }
        let proc = self.spawn(shared, key, &env, &launch, want)?;
        // A child spawned now has read the current config: nothing to replace.
        self.pending_retire.lock().remove(key);
        self.procs.lock().insert(key.clone(), Arc::clone(&proc));
        Ok(proc)
    }

    /// Ensure a live child for a *catalog probe*, without ever replacing one.
    ///
    /// `model_catalog_for_context` builds its [`SpawnEnv`] from a trait method
    /// that does not carry `force_env_override`,
    /// so a probe's env is a strictly poorer copy of the attach env for the
    /// same key and the two fingerprints can never match. Routed through
    /// [`Self::ensure`], every catalog publish therefore killed the child the
    /// session had just attached to — and a probe landing while an attach was
    /// mid-`new_session` surfaced as "pi new_session: process exited before
    /// responding".
    ///
    /// A probe only needs *a* live child to ask for the model list, and the
    /// catalog is host-level in both modes, so reusing whatever is already
    /// running costs nothing. Only a cold key spawns, and the probe's env never
    /// replaces one an attach recorded for the key: the attach owns that, and a
    /// later crash respawn must rebuild the attach's child, not the probe's.
    /// (This used to go through `ensure_with_env`, which overwrote the record
    /// despite what this comment promised.) A key nothing has recorded yet
    /// keeps the probe's env, so the child it spawns can be respawned at all.
    #[track_caller]
    pub(crate) fn ensure_for_catalog(
        &self,
        shared: &Arc<Shared>,
        key: &PoolKey,
        env: SpawnEnv,
    ) -> crate::error::Result<Arc<PiProcess>> {
        if let Some(p) = self.get(key) {
            return Ok(p);
        }
        self.envs.lock().entry(key.clone()).or_insert(env);
        self.ensure(shared, key)
    }

    /// Resolve what to spawn: binary + host/legacy mode. Read fresh per spawn
    /// so a config flip (`[agents.pi] session_host`) or a pi upgrade takes
    /// effect on the next respawn without a daemon restart.
    fn resolve_launch(&self) -> ResolvedLaunch {
        let node = crate::node_install::node_binary();
        let package_root = crate::pi_install::package_root();
        let mode = match session_host_preference() {
            SessionHostPreference::LegacyRpc => {
                info!("pi session_host = rpc (configured); using legacy single-session mode");
                LaunchMode::LegacyRpc
            }
            SessionHostPreference::Host => LaunchMode::Host,
        };
        ResolvedLaunch {
            node,
            package_root,
            mode,
        }
    }

    fn spawn(
        &self,
        shared: &Arc<Shared>,
        key: &PoolKey,
        env: &SpawnEnv,
        launch: &ResolvedLaunch,
        fingerprint: String,
    ) -> crate::error::Result<Arc<PiProcess>> {
        let worktree = key.worktree.as_str();
        let session_dir = session_dir_for(worktree);
        if let Err(e) = std::fs::create_dir_all(&session_dir) {
            warn!(dir = %session_dir.display(), error = %e, "pi session dir create failed");
        }

        let extension = match materialize_extension() {
            Ok(ext) => Some(ext),
            Err(e) => {
                warn!(error = %e, "pi extension materialize failed; permission gate off");
                None
            }
        };
        // The extension degrades to "no MCP servers" without the SDK (its
        // import is guarded), which otherwise shows up only as tools quietly
        // missing from the model's list. Say so where it is diagnosable.
        if extension.is_some() && !crate::pi_install::mcp_sdk::satisfied() {
            warn!(
                dir = %crate::pi_install::node_modules_dir().display(),
                required = %crate::pi_install::required_mcp_sdk_version(),
                installed = ?crate::pi_install::mcp_sdk::installed_version(),
                "MCP SDK missing or too old; pi will start with no MCP tools. \
                 Run `amuxd pi install` to repair"
            );
        }

        // Resolved once, used by both arms: whichever mode is selected, the
        // host must end up inside the same boundary.
        let sandbox_profile = sandbox_profile_for(sandbox_setting().as_deref());

        let (program, mode) = match launch.mode {
            LaunchMode::Host => {
                let host_script = materialize_host_script().map_err(|e| {
                    crate::error::AmuxError::Agent(format!("pi host script materialize: {e}"))
                })?;
                let mut cmd = host_base_command(
                    &launch.node,
                    sandbox_profile.as_deref(),
                    worktree,
                    &session_dir,
                );
                cmd.arg(&host_script)
                    .arg("--pi-package")
                    .arg(&launch.package_root)
                    .arg("--cwd")
                    .arg(worktree)
                    .arg("--session-dir")
                    .arg(&session_dir);
                if let Some(ext) = &extension {
                    cmd.arg("--extension").arg(ext);
                }
                (cmd, PiSessionMode::Host)
            }
            LaunchMode::LegacyRpc => {
                let mut cmd = host_base_command(
                    &launch.node,
                    sandbox_profile.as_deref(),
                    worktree,
                    &session_dir,
                );
                // `dist/cli.js` is the unbundled CLI entry; pi ≥ 0.99 declares
                // `dist/bundle/cli.js` as its `bin` but still ships this one.
                cmd.arg(launch.package_root.join("dist").join("cli.js"))
                    .arg("--mode")
                    .arg("rpc")
                    .arg("--session-dir")
                    .arg(&session_dir);
                if let Some(ext) = &extension {
                    cmd.arg("-e").arg(ext);
                }
                (cmd, PiSessionMode::LegacyRpc)
            }
        };
        let mut cmd = program;
        cmd.no_window();
        cmd.current_dir(worktree);

        // TeamClu extension env contract: permission gate + MCP bridges.
        let perms_file = permissions_file_for(worktree);
        if let Err(e) = write_default_permissions_if_absent(&perms_file) {
            warn!(path = %perms_file.display(), error = %e, "pi permissions file init failed");
        }
        cmd.env("TEAMCLU_PI_PERMISSIONS_FILE", &perms_file);
        cmd.env(
            "TEAMCLU_SKILL_CREATION_POLICY",
            crate::config::SKILL_CREATION_POLICY,
        );
        if let Some(servers) = &env.mcp_servers {
            cmd.env("TEAMCLU_MCP_SERVERS", servers);
        }
        // The merged map `effective_mcp_servers` wrote alongside the payload.
        // The extension watches it so a change to any MCP layer re-bridges in
        // place; the env payload alone only ever reflects spawn time.
        cmd.env(
            "TEAMCLU_MCP_CONFIG_PATH",
            teamclu_runtime_env::config_store::effective_mcp_path(Path::new(worktree)),
        );
        let generation_id = format!("pi-{}", uuid::Uuid::new_v4());
        if let Some(service) = self.context_service.read().as_ref() {
            let ctx_env =
                service.env_for_generation(crate::proto::amux::AgentType::Pi, &generation_id);
            for (k, v) in ctx_env {
                cmd.env(k, v);
            }
        }
        let tool_cache = mcp_tool_cache_dir();
        if let Err(e) = std::fs::create_dir_all(&tool_cache) {
            warn!(path = %tool_cache.display(), error = %e, "pi MCP tool cache dir unavailable");
        } else {
            cmd.env("TEAMCLU_MCP_TOOL_CACHE_DIR", &tool_cache);
        }
        // PATH led by the managed Node: `#!/usr/bin/env node` shims (npx-run
        // MCP servers, npm helpers) resolve to the same Node pi runs on, not
        // to whatever the user's shell would have found.
        // Capability-pack CLIs sit just after that Node, ahead of a global
        // npm install of the same name. `amuxd` itself stays in front.
        cmd.env(
            "PATH",
            crate::runtime::agent_bin::with_agent_bin(crate::tools_install::with_managed_tool_bin(
                crate::runtime::well_known_bin::augmented_path_led_by(launch.node.parent()),
            )),
        );
        for (k, v) in env.extra_env.iter() {
            if env.force_env_override || std::env::var_os(k).is_none() {
                cmd.env(k, v);
            }
        }
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        // Leader of its own process group, so `PiProcess::kill` reaches the
        // MCP servers it starts. A terminal Ctrl-C no longer reaches it
        // directly; the daemon's own shutdown kills it, and the host exits on
        // stdin EOF if the daemon dies without one.
        #[cfg(unix)]
        cmd.process_group(0);

        // `sandboxed` is on this line because nothing else can report it:
        // `sandbox-exec` execs into node, so the process it leaves behind
        // shows node's own command line and `ps` cannot tell a sandboxed host
        // from an unsandboxed one.
        info!(
            node = %launch.node.display(),
            package_root = %launch.package_root.display(),
            mode = ?mode,
            worktree,
            session_dir = %session_dir.display(),
            sandboxed = sandbox_profile.is_some(),
            force_env_override = env.force_env_override,
            extra_env_keys = env.extra_env.len(),
            team_provider = env.extra_env.contains_key(TEAM_PROVIDER_ENV),
            gateway_token = env.extra_env.contains_key(GATEWAY_TOKEN_ENV),
            "spawning pi child"
        );
        let mut child = cmd
            .spawn()
            .map_err(|e| spawn_failure(&e, worktree, &launch.node))?;

        // Tell the runtime-context service which OS process this generation
        // is. The cloud-token socket serves a caller only when its ancestry
        // reaches a registered host (`runtime::proc_tree`); unregistered,
        // nothing in this host's tree can draw the token.
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            if let Some(service) = self.context_service.read().as_ref() {
                service.register_host_worktree(&generation_id, worktree);
                match crate::runtime::proc_tree::process_info(pid) {
                    Some(info) => service.register_host_process(
                        crate::proto::amux::AgentType::Pi,
                        &generation_id,
                        crate::runtime::context_registry::HostProcess {
                            pid,
                            start_time: info.start_time,
                        },
                    ),
                    None => warn!(
                        pid,
                        generation = %generation_id,
                        "pi host start time unavailable; skills in this host cannot draw the cloud token"
                    ),
                }
            }
        }

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| crate::error::AmuxError::Agent("pi stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| crate::error::AmuxError::Agent("pi stdout unavailable".into()))?;
        let stderr_tail = Arc::new(parking_lot::Mutex::new(
            std::collections::VecDeque::<String>::with_capacity(STDERR_TAIL_LINES),
        ));
        if let Some(stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    {
                        let mut tail = tail.lock();
                        if tail.len() == STDERR_TAIL_LINES {
                            tail.pop_front();
                        }
                        tail.push_back(line.clone());
                    }
                    warn!(target: "pi_rpc", "{line}");
                }
            });
        }

        let client = PiClient::new(stdin);
        let proc = Arc::new(PiProcess {
            client: client.clone(),
            mode,
            generation_id,
            open_sessions: parking_lot::Mutex::new(HashMap::new()),
            active_acp_session: parking_lot::Mutex::new(None),
            switch_lock: tokio::sync::Mutex::new(()),
            #[cfg(unix)]
            pgid: child.id(),
            child: parking_lot::Mutex::new(child),
            env_fingerprint: fingerprint,
            spawn_env: env.clone(),
            launch_desc: launch.describe(),
            retired: std::sync::atomic::AtomicBool::new(false),
            stderr_tail,
        });
        events::spawn_reader(
            Arc::clone(shared),
            key.clone(),
            mode,
            Arc::downgrade(&proc),
            stdout,
            client,
        );
        Ok(proc)
    }
}

struct ResolvedLaunch {
    /// The managed Node (`node_install::node_binary`).
    node: PathBuf,
    /// pi's npm package root (`pi_install::package_root`).
    package_root: PathBuf,
    mode: LaunchMode,
}

impl ResolvedLaunch {
    /// `node | package root | mode`, for telling a launch change apart from
    /// an env change when a child is respawned.
    fn describe(&self) -> String {
        format!(
            "{} | {} | {:?}",
            self.node.display(),
            self.package_root.display(),
            self.mode
        )
    }
}

#[derive(Clone, Copy, Debug)]
enum LaunchMode {
    Host,
    LegacyRpc,
}

/// The env var the pi extension registers the team gateway from
/// (`assets/pi-extension/teamclu.ts`, `registerTeamProvider`).
const TEAM_PROVIDER_ENV: &str = "TEAMCLU_TEAM_PROVIDER";
/// The binding `TEAMCLU_TEAM_PROVIDER`'s `apiKeyEnv` names. Without it pi
/// registers the team provider but treats every model on it as unavailable.
const GATEWAY_TOKEN_ENV: &str = "tc_gateway_token";

/// What differs between the env a live child was spawned with and the env an
/// `ensure` now wants — names only, never values, so it can go in a log line.
///
/// Exists because "pi env changed; respawning" used to be the whole story: on
/// Windows hosts were being replaced right after an attach by children with no
/// team models, and the log could not say whether the env, the MCP servers, the
/// override flag or the launch had changed, nor who asked.
#[derive(Debug, Default)]
struct SpawnDiff {
    launch_changed: bool,
    force_changed: Option<(bool, bool)>,
    mcp_servers_changed: bool,
    added: Vec<String>,
    removed: Vec<String>,
    changed: Vec<String>,
}

impl SpawnDiff {
    fn between(
        old: &SpawnEnv,
        old_launch: &str,
        new: &SpawnEnv,
        new_launch: &ResolvedLaunch,
    ) -> Self {
        let mut diff = SpawnDiff {
            launch_changed: old_launch != new_launch.describe(),
            force_changed: (old.force_env_override != new.force_env_override)
                .then_some((old.force_env_override, new.force_env_override)),
            mcp_servers_changed: old.mcp_servers != new.mcp_servers,
            ..Default::default()
        };
        for (k, v) in &new.extra_env {
            match old.extra_env.get(k) {
                None => diff.added.push(k.clone()),
                Some(old_v) if old_v != v => diff.changed.push(k.clone()),
                Some(_) => {}
            }
        }
        for k in old.extra_env.keys() {
            if !new.extra_env.contains_key(k) {
                diff.removed.push(k.clone());
            }
        }
        diff.added.sort();
        diff.removed.sort();
        diff.changed.sort();
        diff
    }

    /// The team binding the new env would lose, if any.
    fn lost_team_binding(&self) -> Option<&'static str> {
        [TEAM_PROVIDER_ENV, GATEWAY_TOKEN_ENV]
            .into_iter()
            .find(|k| self.removed.iter().any(|r| r == k))
    }
}

impl std::fmt::Display for SpawnDiff {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut parts: Vec<String> = Vec::new();
        if self.launch_changed {
            parts.push("launch".into());
        }
        if let Some((old, new)) = self.force_changed {
            parts.push(format!("force_env_override {old}->{new}"));
        }
        if self.mcp_servers_changed {
            parts.push("mcp_servers".into());
        }
        for (label, keys) in [
            ("added", &self.added),
            ("removed", &self.removed),
            ("changed", &self.changed),
        ] {
            if !keys.is_empty() {
                parts.push(format!("{label}=[{}]", keys.join(",")));
            }
        }
        if parts.is_empty() {
            f.write_str("nothing")
        } else {
            f.write_str(&parts.join("; "))
        }
    }
}

// ---------------------------------------------------------------------------
// Launch resolution
// ---------------------------------------------------------------------------

enum SessionHostPreference {
    Host,
    LegacyRpc,
}

/// `[agents.pi] session_host` from daemon.toml; anything but "rpc" (including
/// absent) means the multi-session host. Read at spawn time (cursor-config
/// pattern) so flipping it needs a respawn, not a daemon restart.
fn session_host_preference() -> SessionHostPreference {
    let configured =
        crate::config::DaemonConfig::load(&crate::config::DaemonConfig::default_path())
            .ok()
            .and_then(|c| c.agents.pi.and_then(|pi| pi.session_host));
    match configured.as_deref() {
        Some("rpc") => SessionHostPreference::LegacyRpc,
        _ => SessionHostPreference::Host,
    }
}

/// `[agents.pi] sandbox` from daemon.toml. Read at spawn time, same as
/// `session_host_preference`, so flipping it needs a respawn rather than a
/// daemon restart.
fn sandbox_setting() -> Option<String> {
    crate::config::DaemonConfig::load(&crate::config::DaemonConfig::default_path())
        .ok()
        .and_then(|c| c.agents.pi.and_then(|pi| pi.sandbox))
}

/// Stable (FNV-1a) hash of the canonical worktree path, used to name the
/// per-worktree session directory. Must stay stable across daemon restarts —
/// session resume depends on it — so no `DefaultHasher`.
pub(crate) fn worktree_hash(worktree: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in worktree.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

pub(crate) fn session_dir_for(worktree: &str) -> PathBuf {
    // Keyed by worktree only (NOT the pool key): the session files must be
    // findable again after an env change or daemon restart re-keys the pool.
    crate::config::layout::active_state_dir()
        .join("pi-sessions")
        .join(worktree_hash(worktree))
}

// ---------------------------------------------------------------------------
// TeamClu extension + host script + permission rules file
// ---------------------------------------------------------------------------

/// The TeamClu pi extension, embedded at compile time and materialized to
/// disk at spawn (loaded via `pi -e <path>` / host `--extension`).
const TEAMCLU_EXTENSION_TS: &str = include_str!("../../../assets/pi-extension/teamclu.ts");

/// Read-only allowlist imported by `teamclu.ts`. Materialized beside it so
/// the relative import resolves in the pi process.
const TEAMCLU_READONLY_ALLOW_MJS: &str =
    include_str!("../../../assets/pi-extension/readonly-allow.mjs");

/// Names the calling session for shell commands; imported by `teamclu.ts`.
const TEAMCLU_SHELL_SESSION_MJS: &str =
    include_str!("../../../assets/pi-extension/shell-session.mjs");

/// Session switch for team library lookup, imported by `teamclu.ts`.
const TEAMCLU_KNOWLEDGE_GATE_MJS: &str =
    include_str!("../../../assets/pi-extension/knowledge-gate.mjs");

/// Loopback OAuth helper imported by `teamclu.ts` for remote MCP servers.
const TEAMCLU_MCP_OAUTH_MJS: &str = include_str!("../../../assets/pi-extension/mcp-oauth.mjs");

/// The TeamClu multi-session host, embedded and materialized the same way.
const TEAMCLU_HOST_MJS: &str = include_str!("../../../assets/pi-host/host.mjs");

/// Seatbelt profile for the host. Materialized next to the host script and
/// passed to `sandbox-exec -f`. See `assets/pi-sandbox/README.md`.
const TEAMCLU_SANDBOX_SB: &str = include_str!("../../../assets/pi-sandbox/pi-host.sb");

/// `cache/pi/` — machine-level pi runtime files (the materialized extension,
/// host script, and per-worktree permission grants). Under `cache/` per the
/// layout spec: deleting it costs a re-materialize and re-prompts, nothing
/// more.
fn amuxd_pi_dir() -> PathBuf {
    crate::pi_install::pi_dir()
}

/// Where the extension is materialized. Also an npm root: the extension's MCP
/// bridge imports `@modelcontextprotocol/sdk`, and pi resolves an extension's
/// bare imports from a `node_modules/` next to it, so
/// `pi_install::mcp_sdk` installs into this same directory.
pub(crate) fn extension_dir() -> PathBuf {
    amuxd_pi_dir().join("extensions")
}

pub(crate) fn extension_path() -> PathBuf {
    extension_dir().join("teamclu.ts")
}

pub(crate) fn host_script_path() -> PathBuf {
    amuxd_pi_dir().join("host").join("host.mjs")
}

/// Where the extension caches each MCP server's `tools/list` result
/// (`TEAMCLU_MCP_TOOL_CACHE_DIR`). Bridging a server takes seconds — measured
/// 4.2s for the slowest one here — and pi cannot start a session until the
/// extension has registered its tools. With a cached list the tools register
/// at once and the child is spawned in the background instead.
///
/// Scoped by version because the cache key is not: the extension signs an entry
/// with the server's command and environment, and `teamclu-introspect` ships at
/// the same path in every build. Without this, an upgrade that changes a tool's
/// description or arguments keeps registering the previous release's list —
/// the tool behaves as newly built while the model is still told the old rules.
fn mcp_tool_cache_dir() -> PathBuf {
    amuxd_pi_dir()
        .join("mcp-tools")
        .join(env!("CARGO_PKG_VERSION"))
}

/// Write embedded content to its on-disk path (only when the content changed,
/// so mtimes stay stable across spawns).
fn materialize(path: PathBuf, content: &str) -> std::io::Result<PathBuf> {
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if current != content {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, content)?;
    }
    Ok(path)
}

fn materialize_extension() -> std::io::Result<PathBuf> {
    materialize(
        extension_dir().join("readonly-allow.mjs"),
        TEAMCLU_READONLY_ALLOW_MJS,
    )?;
    materialize(
        extension_dir().join("shell-session.mjs"),
        TEAMCLU_SHELL_SESSION_MJS,
    )?;
    materialize(
        extension_dir().join("knowledge-gate.mjs"),
        TEAMCLU_KNOWLEDGE_GATE_MJS,
    )?;
    materialize(extension_dir().join("mcp-oauth.mjs"), TEAMCLU_MCP_OAUTH_MJS)?;
    materialize(extension_path(), TEAMCLU_EXTENSION_TS)
}

fn materialize_host_script() -> std::io::Result<PathBuf> {
    materialize(host_script_path(), TEAMCLU_HOST_MJS)
}

/// The `teamclu-introspect` binary, as the device MCP config names it.
///
/// The sandbox has to allow this one by path: the host spawns it as an MCP
/// server, and a profile that only permits exec under the Node root kills it
/// with `spawn EPERM`, taking every TeamClu tool with it.
///
/// `None` when the device config has no such entry — then nothing is allowed
/// and the placeholder below keeps the profile well-formed.
fn introspect_binary() -> Option<PathBuf> {
    let server = crate::config::device_mcp::load_device_mcp().remove("teamclu-introspect")?;
    let program = server.command.first()?.trim().to_string();
    if program.is_empty() {
        return None;
    }
    Some(PathBuf::from(program))
}

fn sandbox_profile_path() -> PathBuf {
    amuxd_pi_dir().join("pi-host.sb")
}

fn materialize_sandbox_profile() -> std::io::Result<PathBuf> {
    materialize(sandbox_profile_path(), TEAMCLU_SANDBOX_SB)
}

/// Resolve every symlink on the way.
///
/// `sandbox-exec` matches on the path the kernel resolves to, so a `-D` value
/// carrying a symlink silently matches nothing: `/var/folders/...` never
/// matches a rule written against the `/private/var/folders/...` the kernel
/// sees. The failure is an EPERM on a path the profile plainly allows, which
/// reads exactly like a missing rule.
fn real_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Where the profile comes from for this spawn, or `None` to run unsandboxed.
fn sandbox_profile_for(setting: Option<&str>) -> Option<PathBuf> {
    let setting = setting.map(str::trim).filter(|s| !s.is_empty())?;
    if setting.eq_ignore_ascii_case("off") || setting.eq_ignore_ascii_case("false") {
        return None;
    }
    if !cfg!(target_os = "macos") {
        warn!(
            setting,
            "agents.pi.sandbox is set but sandbox-exec is macOS-only; running unsandboxed"
        );
        return None;
    }
    if setting.eq_ignore_ascii_case("on") || setting.eq_ignore_ascii_case("true") {
        return match materialize_sandbox_profile() {
            Ok(path) => {
                info!(profile = %path.display(), "pi host sandbox enabled");
                Some(path)
            }
            Err(e) => {
                // Falling back to unsandboxed is the deliberate choice: the
                // sandbox is hardening, and refusing to start would turn a
                // hardening failure into an outage.
                warn!(error = %e, "sandbox profile materialize failed; running unsandboxed");
                None
            }
        };
    }
    let path = PathBuf::from(setting);
    if path.is_file() {
        info!(profile = %path.display(), "pi host sandbox enabled (profile from config)");
        Some(path)
    } else {
        warn!(path = %path.display(), "agents.pi.sandbox profile not found; running unsandboxed");
        None
    }
}

/// The base command for the host: either `node` directly, or `sandbox-exec`
/// primed to exec it.
///
/// Both launch modes go through here on purpose. They are two arms of one
/// `match`, and wrapping only the `Host` arm would leave `LegacyRpc` — which
/// the `session_host = "rpc"` switch still selects — as a way around the
/// sandbox entirely.
///
/// Callers append the node arguments afterwards, exactly as before; the
/// wrapper only prepends.
fn host_base_command(
    node: &Path,
    profile: Option<&Path>,
    worktree: &str,
    session_dir: &Path,
) -> tokio::process::Command {
    let Some(profile) = profile else {
        return tokio::process::Command::new(node);
    };
    let node_root = node
        .parent()
        .and_then(|bin| bin.parent())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| node.to_path_buf());
    let tmpdir = std::env::var_os("TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));

    let mut cmd = tokio::process::Command::new("sandbox-exec");
    cmd.arg("-f").arg(profile);
    // A profile that names an undefined `(param ...)` is rejected outright, so
    // every key here is always passed. With no introspect entry configured the
    // placeholder points at a path that cannot exist, which allows nothing.
    let introspect = introspect_binary()
        .map(|p| real_path(&p))
        .unwrap_or_else(|| PathBuf::from("/nonexistent/teamclu-introspect"));

    for (key, value) in [
        ("NODE_ROOT", real_path(&node_root)),
        ("WORKTREE", real_path(Path::new(worktree))),
        ("PI_ROOT", real_path(&amuxd_pi_dir())),
        ("SESSION_DIR", real_path(session_dir)),
        ("TMPDIR", real_path(&tmpdir)),
        ("INTROSPECT_BIN", introspect),
        ("AMUXD_RUN", real_path(&crate::config::layout::run_dir())),
    ] {
        cmd.arg("-D").arg(format!("{key}={}", value.display()));
    }
    cmd.arg(node);
    cmd
}

/// Per-worktree permission rules file read by the TeamClu pi extension
/// (`TEAMCLU_PI_PERMISSIONS_FILE`). The daemon appends patterns to it when
/// the host resolves a permission with option_id "always".
pub(crate) fn permissions_file_for(worktree: &str) -> PathBuf {
    amuxd_pi_dir()
        .join("permissions")
        .join(format!("{}.json", worktree_hash(worktree)))
}

fn default_permissions() -> serde_json::Value {
    serde_json::json!({ "defaultAction": "ask", "alwaysAllowed": [] })
}

pub(crate) fn write_default_permissions_if_absent(path: &Path) -> std::io::Result<()> {
    if path.exists() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_string_pretty(&default_permissions())?)
}

/// Append an "always allow" pattern to the rules file (dedup; a missing or
/// corrupt file is replaced with defaults + the pattern).
pub(crate) fn append_always_pattern(path: &Path, pattern: &str) -> std::io::Result<()> {
    let mut rules = std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(default_permissions);
    let obj = rules.as_object_mut().expect("rules is an object");
    let list = obj
        .entry("alwaysAllowed")
        .or_insert_with(|| serde_json::json!([]));
    if !list.is_array() {
        *list = serde_json::json!([]);
    }
    let arr = list.as_array_mut().expect("alwaysAllowed is an array");
    if !arr.iter().any(|v| v.as_str() == Some(pattern)) {
        arr.push(serde_json::json!(pattern));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_string_pretty(&rules)?)
}

#[cfg(test)]
pub(crate) fn test_pool_key(worktree: &str) -> PoolKey {
    PoolKey {
        app_session: None,
        domain: IsolationDomainKey::Workspace("test-ws".into()),
        env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
        worktree: worktree.to_string(),
    }
}

/// Name what is actually missing when spawning pi fails.
///
/// `Command::spawn` reports a missing program *and* a missing `current_dir` as
/// the same `NotFound`. The worktree is the one that goes missing in practice:
/// a workspace row stores an absolute path from whichever machine created it,
/// so a teammate's app points somewhere that does not exist here. Blaming the
/// binary sent people to `amuxd install-pi` for a Node.js that was present the
/// whole time, which is a dead end — so check the cwd before the binary.
fn spawn_failure(
    err: &std::io::Error,
    worktree: &str,
    node: &std::path::Path,
) -> crate::error::AmuxError {
    if err.kind() != std::io::ErrorKind::NotFound {
        return crate::error::AmuxError::Agent(format!("spawn pi ({}): {err}", node.display()));
    }
    if !std::path::Path::new(worktree).is_dir() {
        return crate::error::AmuxError::Agent(format!(
            "pi worktree does not exist on this machine: {worktree}"
        ));
    }
    crate::error::agent_binary_missing(
        "pi",
        format_args!(
            "managed Node.js ({}) not found; run `amuxd install-pi`",
            node.display()
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_keys_separate_domains_and_revisions() {
        let base = test_pool_key("/w");
        let other_domain = PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace("other-ws".into()),
            ..base.clone()
        };
        let other_env = PoolKey {
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::from([(
                "K".to_string(),
                "V".to_string(),
            )])),
            ..base.clone()
        };
        assert_ne!(base, other_domain);
        assert_ne!(base, other_env);
        let mut map = HashMap::new();
        map.insert(base.clone(), 1);
        map.insert(other_domain, 2);
        map.insert(other_env, 3);
        assert_eq!(map.len(), 3, "all three keys must hash distinctly");
    }

    #[test]
    fn spawn_fingerprint_isolates_env_per_key_shape() {
        let pool = PiProcessPool::new();
        let launch = ResolvedLaunch {
            node: PathBuf::from("/managed/node/bin/node"),
            package_root: PathBuf::from("/managed/pi/node_modules/@earendil-works/pi-coding-agent"),
            mode: LaunchMode::LegacyRpc,
        };
        let a = SpawnEnv {
            extra_env: HashMap::from([("A".into(), "1".into())]),
            ..Default::default()
        };
        let b = SpawnEnv {
            extra_env: HashMap::from([("A".into(), "2".into())]),
            ..Default::default()
        };
        assert_ne!(
            pool.spawn_fingerprint(&a, &launch),
            pool.spawn_fingerprint(&b, &launch),
            "different env values must produce different fingerprints"
        );
        assert_eq!(
            pool.spawn_fingerprint(&a, &launch),
            pool.spawn_fingerprint(&a.clone(), &launch)
        );
    }

    #[test]
    fn default_permissions_written_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("perms.json");
        write_default_permissions_if_absent(&path).unwrap();
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["defaultAction"], "ask");
        assert_eq!(v["alwaysAllowed"], serde_json::json!([]));
        // Second call must not clobber user-modified content.
        std::fs::write(&path, r#"{"defaultAction":"allow","alwaysAllowed":["x"]}"#).unwrap();
        write_default_permissions_if_absent(&path).unwrap();
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["defaultAction"], "allow");
    }

    #[test]
    fn append_always_pattern_dedups_and_heals_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("perms.json");
        // Missing file: created from defaults + pattern.
        append_always_pattern(&path, "ls *").unwrap();
        append_always_pattern(&path, "ls *").unwrap();
        append_always_pattern(&path, "edit").unwrap();
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["defaultAction"], "ask");
        assert_eq!(v["alwaysAllowed"], serde_json::json!(["ls *", "edit"]));
        // Corrupt file: replaced with defaults + pattern.
        std::fs::write(&path, "not json").unwrap();
        append_always_pattern(&path, "git *").unwrap();
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["alwaysAllowed"], serde_json::json!(["git *"]));
    }

    #[test]
    fn permissions_file_is_per_worktree() {
        assert_ne!(permissions_file_for("/a/b"), permissions_file_for("/a/c"));
        assert_eq!(permissions_file_for("/a/b"), permissions_file_for("/a/b"));
    }

    #[test]
    fn worktree_hash_is_stable_and_distinct() {
        assert_eq!(worktree_hash("/a/b"), worktree_hash("/a/b"));
        assert_ne!(worktree_hash("/a/b"), worktree_hash("/a/c"));
        assert_eq!(worktree_hash("/a/b").len(), 16);
    }

    /// A catalog probe and an attach land on the same [`PoolKey`] with
    /// fingerprints that can never match: `model_catalog_for_context`
    /// implements a trait method that does not carry `force_env_override`,
    /// while an attach passes the assembled spawn env
    /// through, whose `force_env_override` is unconditionally true
    /// (`runtime/env_assembly.rs`). This asserts the divergence rather than
    /// wishing it away — it is why the probe must not go through `ensure`.
    #[test]
    fn probe_and_attach_fingerprints_diverge_by_construction() {
        let pool = PiProcessPool::new();
        let launch = ResolvedLaunch {
            node: PathBuf::from("/managed/node/bin/node"),
            package_root: PathBuf::from("/managed/pi/node_modules/@earendil-works/pi-coding-agent"),
            mode: LaunchMode::LegacyRpc,
        };
        let extra_env = HashMap::from([("BASE_URL".to_string(), "https://gw".to_string())]);
        let attach = SpawnEnv {
            extra_env: extra_env.clone(),
            force_env_override: true,
            mcp_servers: None,
        };
        let probe = SpawnEnv {
            extra_env,
            force_env_override: false,
            mcp_servers: None,
        };
        assert_ne!(
            pool.spawn_fingerprint(&attach, &launch),
            pool.spawn_fingerprint(&probe, &launch),
        );
    }

    /// The regression: a catalog probe on a key an attached session already
    /// owns must reuse that child, never replace it. Before
    /// [`PiProcessPool::ensure_for_catalog`] the probe went through `ensure`,
    /// whose fingerprint check killed the session's child — and a probe landing
    /// while an attach was mid-`new_session` reported "pi new_session: process
    /// exited before responding".
    #[cfg(unix)]
    #[tokio::test]
    async fn catalog_probe_reuses_the_attached_session_child() {
        use std::os::unix::fs::PermissionsExt;

        // Hermetic home: spawning materializes the extension and the
        // per-worktree permissions file under `cache/`.
        let home = tempfile::tempdir().unwrap();
        let _env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        // Stand-in for pi: stays alive, answers nothing. Enough to own a pool
        // slot and to have a request in flight when it would be killed.
        let bin_dir = tempfile::tempdir().unwrap();
        let fake_pi = bin_dir.path().join("fake-pi");
        std::fs::write(
            &fake_pi,
            "#!/bin/sh\necho 'fake-pi startup noise' >&2\ncat > /dev/null\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_pi, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Point the pool at the stand-in the way a developer would: the
        // `[agents.pi] node` / `package_root` overrides, in legacy rpc mode,
        // so the fake is spawned as `<node> <root>/dist/cli.js --mode rpc`.
        let pkg = bin_dir.path().join("pkg");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        std::fs::write(pkg.join("dist/cli.js"), "").unwrap();
        let config_path = crate::config::DaemonConfig::default_path();
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        std::fs::write(
            &config_path,
            format!(
                "[actor]\nid = \"d\"\nname = \"m\"\n[mqtt]\nbroker_url = \"tcp://x:1883\"\n\
                 [agents.pi]\nnode = {:?}\npackage_root = {:?}\nsession_host = \"rpc\"\n",
                fake_pi.to_string_lossy(),
                pkg.to_string_lossy()
            ),
        )
        .unwrap();

        let worktree = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let key = PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace("ws-1".into()),
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
            worktree: worktree.path().to_string_lossy().into_owned(),
        };

        // 1. attach: assembled env => force_env_override = true.
        let attached = shared
            .pool
            .ensure_with_env(
                &shared,
                &key,
                SpawnEnv {
                    force_env_override: true,
                    ..Default::default()
                },
            )
            .expect("attach spawn");
        assert!(attached.is_alive(), "attach child is up");

        // 2. a command in flight on it, exactly as `new_session` is mid-attach.
        let client = attached.client.clone();
        let in_flight = tokio::spawn(async move {
            client
                .request(serde_json::json!({"type":"new_session"}))
                .await
        });
        // Poll rather than sleep a fixed span: spawning a shell and getting its
        // first stderr line back takes longer than any constant is safe to
        // assume on a loaded machine.
        //
        // The ceiling is a deadlock guard, not a latency estimate — the loop
        // leaves the moment stderr arrives, so a generous budget costs nothing
        // on an idle machine and is the difference between green and a
        // `got ""` on a CI runner compiling and running 1200 other tests. Two
        // seconds was not enough there.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while attached.stderr_tail().is_empty() && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            attached.stderr_tail().contains("fake-pi startup noise"),
            "stderr is captured for error reporting, got {:?}",
            attached.stderr_tail()
        );

        // 3. the catalog probe: same key, poorer env.
        let probed = shared
            .pool
            .ensure_for_catalog(&shared, &key, SpawnEnv::default())
            .expect("probe");

        assert!(
            Arc::ptr_eq(&attached, &probed),
            "the probe must reuse the attached session's child"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(
            attached.is_alive(),
            "the session's child survived the probe"
        );
        assert!(
            !in_flight.is_finished(),
            "the session's in-flight command was not killed"
        );

        in_flight.abort();
        shared.pool.kill_all();
    }

    #[test]
    fn spawn_diff_names_what_changed_without_values() {
        let launch = ResolvedLaunch {
            node: PathBuf::from("/n/node"),
            package_root: PathBuf::from("/p"),
            mode: LaunchMode::Host,
        };
        let old = SpawnEnv {
            extra_env: HashMap::from([
                (TEAM_PROVIDER_ENV.to_string(), "{\"models\":[]}".to_string()),
                (GATEWAY_TOKEN_ENV.to_string(), "secret-token".to_string()),
                ("KEEP".to_string(), "same".to_string()),
                ("ROTATED".to_string(), "v1".to_string()),
            ]),
            force_env_override: true,
            mcp_servers: Some("{}".into()),
        };
        let new = SpawnEnv {
            extra_env: HashMap::from([
                ("KEEP".to_string(), "same".to_string()),
                ("ROTATED".to_string(), "v2".to_string()),
                ("FRESH".to_string(), "x".to_string()),
            ]),
            force_env_override: false,
            mcp_servers: Some("{}".into()),
        };
        let diff = SpawnDiff::between(&old, &launch.describe(), &new, &launch);
        let text = diff.to_string();
        assert_eq!(
            text,
            "force_env_override true->false; added=[FRESH]; \
             removed=[TEAMCLU_TEAM_PROVIDER,tc_gateway_token]; changed=[ROTATED]"
        );
        assert!(!text.contains("secret-token"), "values never reach the log");
        assert_eq!(diff.lost_team_binding(), Some(TEAM_PROVIDER_ENV));

        let same = SpawnDiff::between(&old, &launch.describe(), &old, &launch);
        assert_eq!(same.to_string(), "nothing");
        assert_eq!(same.lost_team_binding(), None);
    }

    /// The Windows field report (2026-11-20): a session attached to a host
    /// with the team models, and tens of milliseconds later the same pool key
    /// was respawned from an env without them. Every `set_model team/…` after
    /// that failed with "Model not found", and every prompt fell back to pi's
    /// `unknown/unknown` ("No API key found for the selected model") until the
    /// host was reaped. A same-key env that drops the team provider is a
    /// degraded copy, never a real change (that changes the key), so the live
    /// host and its env stay.
    #[cfg(unix)]
    #[tokio::test]
    async fn same_key_env_without_the_team_provider_keeps_the_live_host() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let _env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        let bin_dir = tempfile::tempdir().unwrap();
        let fake_pi = bin_dir.path().join("fake-pi");
        std::fs::write(&fake_pi, "#!/bin/sh\ncat > /dev/null\n").unwrap();
        std::fs::set_permissions(&fake_pi, std::fs::Permissions::from_mode(0o755)).unwrap();
        let pkg = bin_dir.path().join("pkg");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        std::fs::write(pkg.join("dist/cli.js"), "").unwrap();
        let config_path = crate::config::DaemonConfig::default_path();
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        std::fs::write(
            &config_path,
            format!(
                "[actor]\nid = \"d\"\nname = \"m\"\n[mqtt]\nbroker_url = \"tcp://x:1883\"\n\
                 [agents.pi]\nnode = {:?}\npackage_root = {:?}\nsession_host = \"rpc\"\n",
                fake_pi.to_string_lossy(),
                pkg.to_string_lossy()
            ),
        )
        .unwrap();

        let worktree = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let key = PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace("ws-1".into()),
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
            worktree: worktree.path().to_string_lossy().into_owned(),
        };
        let team_env = SpawnEnv {
            extra_env: HashMap::from([
                (TEAM_PROVIDER_ENV.to_string(), "{}".to_string()),
                (GATEWAY_TOKEN_ENV.to_string(), "tok".to_string()),
            ]),
            force_env_override: true,
            mcp_servers: None,
        };

        let attached = shared
            .pool
            .ensure_with_env(&shared, &key, team_env.clone())
            .expect("attach spawn");

        // A later caller records an env for the same key that has lost the
        // team binding (the shape of a probe's, or of nothing recorded).
        let again = shared
            .pool
            .ensure_with_env(&shared, &key, SpawnEnv::default())
            .expect("ensure");
        assert!(
            Arc::ptr_eq(&attached, &again),
            "the host with the team provider is kept"
        );
        assert!(attached.is_alive());
        assert_eq!(
            shared.pool.envs.lock().get(&key),
            Some(&team_env),
            "the key's record is put back, so a crash respawn rebuilds the team host"
        );

        // A same-key change that keeps the team binding still respawns.
        let mut changed = team_env.clone();
        changed
            .extra_env
            .insert("TEAMCLU_OTHER".to_string(), "1".to_string());
        let replaced = shared
            .pool
            .ensure_with_env(&shared, &key, changed)
            .expect("respawn");
        assert!(
            !Arc::ptr_eq(&attached, &replaced),
            "a real change still respawns"
        );

        shared.pool.kill_all();
    }

    /// GET /providers used to `kill_all()` when `provider.team` bytes changed.
    /// After daemon start the desktop fetches that list on the first send,
    /// while a prompt is already on the attached host — and a prewarmed
    /// neighbour worktree was killed with it. Keep the attached child.
    #[cfg(unix)]
    #[tokio::test]
    async fn provider_reconcile_does_not_kill_an_attached_session_child() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let _env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        let bin_dir = tempfile::tempdir().unwrap();
        let fake_pi = bin_dir.path().join("fake-pi");
        std::fs::write(
            &fake_pi,
            "#!/bin/sh\necho 'fake-pi startup noise' >&2\ncat > /dev/null\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_pi, std::fs::Permissions::from_mode(0o755)).unwrap();

        let pkg = bin_dir.path().join("pkg");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        std::fs::write(pkg.join("dist/cli.js"), "").unwrap();
        let config_path = crate::config::DaemonConfig::default_path();
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        std::fs::write(
            &config_path,
            format!(
                "[actor]\nid = \"d\"\nname = \"m\"\n[mqtt]\nbroker_url = \"tcp://x:1883\"\n\
                 [agents.pi]\nnode = {:?}\npackage_root = {:?}\nsession_host = \"rpc\"\n",
                fake_pi.to_string_lossy(),
                pkg.to_string_lossy()
            ),
        )
        .unwrap();

        let attached_dir = tempfile::tempdir().unwrap();
        let prewarm_dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let attached_key = PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace("ws-attached".into()),
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
            worktree: attached_dir.path().to_string_lossy().into_owned(),
        };
        let prewarm_key = PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace("ws-prewarm".into()),
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
            worktree: prewarm_dir.path().to_string_lossy().into_owned(),
        };

        let attached = shared
            .pool
            .ensure_with_env(&shared, &attached_key, SpawnEnv::default())
            .expect("attached spawn");
        let prewarmed = shared
            .pool
            .ensure_with_env(&shared, &prewarm_key, SpawnEnv::default())
            .expect("prewarm spawn");
        assert!(attached.is_alive());
        assert!(prewarmed.is_alive());

        let client = attached.client.clone();
        let in_flight =
            tokio::spawn(
                async move { client.request(serde_json::json!({"type": "prompt"})).await },
            );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while attached.stderr_tail().is_empty() && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let (tx, _rx) = crate::runtime::pi_rpc::event_sink::EventSink::capture();
        shared.routes.lock().insert(
            "pi:/s.jsonl".into(),
            crate::runtime::pi_rpc::Route {
                event_tx: tx,
                permission: crate::runtime::permission_policy::PermissionPolicy::Ask,
                pool_key: attached_key.clone(),
                session_path: "/s.jsonl".into(),
                turn_active: false,
                user_cancel_requested: false,
                turn_reply_to: None,
                turn_requester: None,
                translate: crate::runtime::pi_rpc::translate::TranslateState::default(),
                last_entry_id: None,
            },
        );

        let keep: HashSet<PoolKey> = shared
            .routes
            .lock()
            .values()
            .map(|r| r.pool_key.clone())
            .collect();
        let killed = shared.pool.kill_except(&keep);
        assert_eq!(killed, 1, "only the unattached prewarm host is replaced");
        assert!(
            attached.is_alive(),
            "the session's child must survive a provider-list reconcile"
        );
        let dead_by = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while prewarmed.is_alive() && std::time::Instant::now() < dead_by {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            !prewarmed.is_alive(),
            "a host with no session is idle and can be replaced"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(
            !in_flight.is_finished(),
            "the in-flight prompt must not see process-exited"
        );

        in_flight.abort();
        shared.pool.kill_all();
    }

    /// Writes a fake `pi` and a `daemon.toml` pointing at it. The script is the
    /// child's whole behaviour; the guards must outlive the test body.
    #[cfg(unix)]
    fn fake_pi_home(
        script: &str,
    ) -> (
        tempfile::TempDir,
        tempfile::TempDir,
        crate::test_brand_env::BrandEnvGuard,
    ) {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let bin_dir = tempfile::tempdir().unwrap();
        let fake_pi = bin_dir.path().join("fake-pi");
        std::fs::write(&fake_pi, script).unwrap();
        std::fs::set_permissions(&fake_pi, std::fs::Permissions::from_mode(0o755)).unwrap();
        let pkg = bin_dir.path().join("pkg");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        std::fs::write(pkg.join("dist/cli.js"), "").unwrap();
        let config_path = crate::config::DaemonConfig::default_path();
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        std::fs::write(
            &config_path,
            format!(
                "[actor]\nid = \"d\"\nname = \"m\"\n[mqtt]\nbroker_url = \"tcp://x:1883\"\n\
                 [agents.pi]\nnode = {:?}\npackage_root = {:?}\nsession_host = \"rpc\"\n",
                fake_pi.to_string_lossy(),
                pkg.to_string_lossy()
            ),
        )
        .unwrap();
        (home, bin_dir, env)
    }

    #[cfg(unix)]
    fn test_key(workspace: &str, dir: &tempfile::TempDir) -> PoolKey {
        PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace(workspace.into()),
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
            worktree: dir.path().to_string_lossy().into_owned(),
        }
    }

    #[cfg(unix)]
    fn test_route(key: &PoolKey, turn_active: bool) -> crate::runtime::pi_rpc::Route {
        let (tx, _rx) = crate::runtime::pi_rpc::event_sink::EventSink::capture();
        crate::runtime::pi_rpc::Route {
            event_tx: tx,
            permission: crate::runtime::permission_policy::PermissionPolicy::Ask,
            pool_key: key.clone(),
            session_path: "/s.jsonl".into(),
            turn_active,
            user_cancel_requested: false,
            turn_reply_to: None,
            turn_requester: None,
            translate: crate::runtime::pi_rpc::translate::TranslateState::default(),
            last_entry_id: None,
        }
    }

    #[cfg(unix)]
    async fn wait_dead(proc: &PiProcess) -> bool {
        let dead_by = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while proc.is_alive() && std::time::Instant::now() < dead_by {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        !proc.is_alive()
    }

    #[cfg(unix)]
    #[test]
    fn app_work_sessions_are_isolated_before_seeding() {
        let home = tempfile::tempdir().unwrap();
        let _env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());
        let root = crate::config::layout::team_apps_dir("other-team").join("app");
        std::fs::create_dir_all(&root).unwrap();
        let moved = tempfile::tempdir().unwrap();
        crate::sync::app_workdir::set_override("other-team", "another", moved.path()).unwrap();
        for dir in [root.as_path(), moved.path()] {
            let key = test_pool_key(dir.to_str().unwrap());
            assert_ne!(key.clone().for_attachment("a"), key.for_attachment("b"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn app_work_sessions_keep_unambiguous_hosts_on_return() {
        use crate::runtime::context_registry::{HostCaller, RuntimeContextRegistry};
        let _home = fake_pi_home("#!/bin/sh\ncat > /dev/null\n");
        let dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let base = test_key("workspace", &dir);
        let key = |session| base.clone().for_attachment(session);
        assert_eq!(
            key("default"),
            key("test"),
            "ordinary workspace still pools"
        );
        std::fs::write(dir.path().join("teamclu.app.json"), "{}").unwrap();
        let attach = |session| {
            shared
                .pool
                .ensure_with_env(&shared, &key(session), SpawnEnv::default())
                .unwrap()
        };
        let a = attach("default");
        let b = attach("test");
        let mut registry = RuntimeContextRegistry::default();
        for (child, id) in [(&a, "default"), (&b, "test")] {
            registry.register_parent("pi", &child.generation_id, id, id, id);
        }
        let returned = attach("default");
        assert!(Arc::ptr_eq(&returned, &a));
        for (child, id) in [(&a, "default"), (&b, "test"), (&returned, "default")] {
            let caller = HostCaller {
                backend_kind: "pi".into(),
                host_generation_id: child.generation_id.clone(),
                host_pid: 1,
            };
            assert_eq!(registry.unique_host_session(&caller).as_deref(), Some(id));
        }
        assert_eq!(shared.pool.kill_except(&HashSet::new()), 2);
    }

    /// Saving a provider credential used to `kill_all()`: a reply running in
    /// another workspace died with "process exited before responding". The
    /// busy host must finish its turn and only then be replaced.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_credential_refresh_waits_for_a_running_turn() {
        let _home = fake_pi_home("#!/bin/sh\ncat > /dev/null\n");
        let busy_dir = tempfile::tempdir().unwrap();
        let idle_dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let busy_key = test_key("ws-busy", &busy_dir);
        let idle_key = test_key("ws-idle", &idle_dir);
        let busy = shared
            .pool
            .ensure_with_env(&shared, &busy_key, SpawnEnv::default())
            .expect("busy spawn");
        let idle = shared
            .pool
            .ensure_with_env(&shared, &idle_key, SpawnEnv::default())
            .expect("idle spawn");
        shared
            .routes
            .lock()
            .insert("pi:/busy.jsonl".into(), test_route(&busy_key, true));
        shared
            .routes
            .lock()
            .insert("pi:/idle.jsonl".into(), test_route(&idle_key, false));

        let busy_keys: HashSet<PoolKey> = [busy_key.clone()].into_iter().collect();
        assert_eq!(shared.pool.refresh_sparing(&busy_keys), 1);
        assert!(
            wait_dead(&idle).await,
            "an attached but idle host is replaced now"
        );
        assert!(busy.is_alive(), "the host with a running turn is not");
        assert!(shared.pool.is_pending_retire(&busy_key));

        // Still mid-turn: the hook must not fire.
        crate::runtime::pi_rpc::retire_stale_host_after_turn(&shared, &busy_key);
        assert!(busy.is_alive());

        // The turn settles.
        shared
            .routes
            .lock()
            .get_mut("pi:/busy.jsonl")
            .unwrap()
            .turn_active = false;
        crate::runtime::pi_rpc::retire_stale_host_after_turn(&shared, &busy_key);
        assert!(wait_dead(&busy).await, "replaced once its turn settled");
        assert!(!shared.pool.is_pending_retire(&busy_key));

        // The next prompt gets a fresh child for the same key.
        let respawned = shared.pool.ensure(&shared, &busy_key).expect("respawn");
        assert!(respawned.is_alive());
        assert!(!Arc::ptr_eq(&busy, &respawned));
        shared.pool.kill_all();
    }

    /// #2059: a second session attached to the same worktree with a different
    /// MCP list, and `ensure` killed the shared host — ending the first
    /// session's turn with no reply. A live host takes MCP changes through the
    /// effective file, so the list is not part of what forces a respawn.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_mcp_list_change_keeps_the_live_host() {
        let _home = fake_pi_home("#!/bin/sh\ncat > /dev/null\n");
        let dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let key = test_key("ws-mcp", &dir);
        let first = shared
            .pool
            .ensure_with_env(&shared, &key, SpawnEnv::default())
            .expect("spawn");

        let with_mcp = SpawnEnv {
            mcp_servers: Some("{\"added\":{\"type\":\"remote\",\"url\":\"https://x\"}}".into()),
            ..Default::default()
        };
        let again = shared
            .pool
            .ensure_with_env(&shared, &key, with_mcp.clone())
            .expect("ensure");
        assert!(Arc::ptr_eq(&first, &again), "same host, not a respawn");
        assert!(first.is_alive());
        assert!(!shared.pool.is_pending_retire(&key));
        assert_eq!(
            shared.pool.envs.lock().get(&key),
            Some(&with_mcp),
            "the newer list is recorded for a later (crash) respawn"
        );
        shared.pool.kill_all();
    }

    /// #2059: an env change that does need a new host (here a changed extra
    /// env) arriving while a turn runs on the host must not end that turn. The
    /// host is kept, marked, and replaced once the turn settles — and the
    /// replacement is spawned with the new env.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_env_change_mid_turn_waits_for_the_turn() {
        let _home = fake_pi_home("#!/bin/sh\ncat > /dev/null\n");
        let dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let key = test_key("ws-turn", &dir);
        let running = shared
            .pool
            .ensure_with_env(&shared, &key, SpawnEnv::default())
            .expect("spawn");
        shared
            .routes
            .lock()
            .insert("pi:/a.jsonl".into(), test_route(&key, true));

        let changed = SpawnEnv {
            extra_env: HashMap::from([("TEAMCLU_OTHER".into(), "1".into())]),
            ..Default::default()
        };
        let during = shared
            .pool
            .ensure_with_env(&shared, &key, changed.clone())
            .expect("ensure mid-turn");
        assert!(
            Arc::ptr_eq(&running, &during),
            "the attaching session shares the live host"
        );
        assert!(running.is_alive(), "the running turn's host is not killed");
        assert!(shared.pool.is_pending_retire(&key));

        // Another ensure while the turn still runs changes nothing.
        let still = shared.pool.ensure(&shared, &key).expect("ensure");
        assert!(Arc::ptr_eq(&running, &still));
        crate::runtime::pi_rpc::retire_stale_host_after_turn(&shared, &key);
        assert!(running.is_alive(), "not replaced while the turn runs");

        // The turn settles: replaced, and the next ensure spawns with the new env.
        shared
            .routes
            .lock()
            .get_mut("pi:/a.jsonl")
            .unwrap()
            .turn_active = false;
        crate::runtime::pi_rpc::retire_stale_host_after_turn(&shared, &key);
        assert!(wait_dead(&running).await, "replaced once the turn settled");
        let fresh = shared.pool.ensure(&shared, &key).expect("respawn");
        assert!(!Arc::ptr_eq(&running, &fresh));
        assert_eq!(fresh.spawn_env, changed, "the replacement has the new env");
        assert!(!shared.pool.is_pending_retire(&key));
        shared.pool.kill_all();
    }

    /// A host whose sessions all detached stayed resident until daemon exit.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_host_with_no_session_is_reaped_after_the_ttl() {
        let _home = fake_pi_home("#!/bin/sh\ncat > /dev/null\n");
        let attached_dir = tempfile::tempdir().unwrap();
        let loose_dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let attached_key = test_key("ws-attached", &attached_dir);
        let loose_key = test_key("ws-loose", &loose_dir);
        let attached = shared
            .pool
            .ensure_with_env(&shared, &attached_key, SpawnEnv::default())
            .expect("attached spawn");
        let loose = shared
            .pool
            .ensure_with_env(&shared, &loose_key, SpawnEnv::default())
            .expect("loose spawn");
        let keep: HashSet<PoolKey> = [attached_key.clone()].into_iter().collect();
        let ttl = std::time::Duration::from_secs(600);
        let t0 = Instant::now();

        assert_eq!(
            shared.pool.reap_idle(&keep, t0, ttl),
            0,
            "the clock starts now"
        );
        assert_eq!(
            shared.pool.reap_idle(&keep, t0 + ttl / 2, ttl),
            0,
            "not yet"
        );
        // A session attaching in between resets the clock.
        let both: HashSet<PoolKey> = [attached_key.clone(), loose_key.clone()]
            .into_iter()
            .collect();
        assert_eq!(shared.pool.reap_idle(&both, t0 + ttl, ttl), 0);
        assert_eq!(
            shared.pool.reap_idle(&keep, t0 + ttl + ttl / 2, ttl),
            0,
            "detached again: a fresh ttl"
        );
        assert_eq!(shared.pool.reap_idle(&keep, t0 + ttl * 3, ttl), 1);
        assert!(wait_dead(&loose).await);
        assert!(attached.is_alive(), "a host with a session is never reaped");
        assert!(
            !shared.pool.envs.lock().contains_key(&loose_key),
            "its recorded spawn env went with it"
        );
        assert!(shared.pool.envs.lock().contains_key(&attached_key));
        shared.pool.kill_all();
    }

    /// Killing only the host left its MCP servers running with no parent.
    #[cfg(unix)]
    #[tokio::test]
    async fn killing_a_host_takes_its_children_with_it() {
        let pid_dir = tempfile::tempdir().unwrap();
        let pid_file = pid_dir.path().join("child.pid");
        let _home = fake_pi_home(&format!(
            "#!/bin/sh\nsleep 300 &\necho $! > {:?}\ncat > /dev/null\n",
            pid_file.to_string_lossy()
        ));
        let dir = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let key = test_key("ws", &dir);
        let host = shared
            .pool
            .ensure_with_env(&shared, &key, SpawnEnv::default())
            .expect("spawn");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let grandchild: i32 = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse() {
                    break pid;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "fake pi never started"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        // SAFETY: signal 0 only probes for existence.
        let alive = |pid: i32| unsafe { libc::kill(pid, 0) == 0 };
        assert!(alive(grandchild));

        shared.pool.kill_all();
        assert!(wait_dead(&host).await);
        let gone_by = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while alive(grandchild) && std::time::Instant::now() < gone_by {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(!alive(grandchild), "the host's child outlived it");
    }

    /// The 2026-09-16 freeze: one session whose events nobody drains must not
    /// stop the reader from delivering request responses for the whole child.
    /// Before the event sink, the reader parked on the second event for that
    /// session and this request sat unanswered until its 30s timeout.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_undrained_session_does_not_stall_responses_for_the_child() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let _env = crate::test_brand_env::BrandEnvGuard::set_amuxd_home(home.path());

        // Waits for the first request, floods the session with events, then
        // answers the request.
        let bin_dir = tempfile::tempdir().unwrap();
        let fake_pi = bin_dir.path().join("fake-pi");
        std::fs::write(
            &fake_pi,
            r#"#!/bin/sh
IFS= read -r line
id=$(printf '%s' "$line" | sed -n 's/.*"id":"\(amux-[0-9]*\)".*/\1/p')
i=0
while [ $i -lt 600 ]; do
  echo '{"type":"extension_ui_request","id":"t'$i'","method":"setTitle","title":"t'$i'","sessionId":"pi:/s.jsonl"}'
  i=$((i+1))
done
echo '{"type":"response","id":"'$id'","command":"get_state","success":true,"data":{}}'
cat > /dev/null
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake_pi, std::fs::Permissions::from_mode(0o755)).unwrap();

        let pkg = bin_dir.path().join("pkg");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        std::fs::write(pkg.join("dist/cli.js"), "").unwrap();
        let config_path = crate::config::DaemonConfig::default_path();
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        std::fs::write(
            &config_path,
            format!(
                "[actor]\nid = \"d\"\nname = \"m\"\n[mqtt]\nbroker_url = \"tcp://x:1883\"\n\
                 [agents.pi]\nnode = {:?}\npackage_root = {:?}\nsession_host = \"rpc\"\n",
                fake_pi.to_string_lossy(),
                pkg.to_string_lossy()
            ),
        )
        .unwrap();

        let worktree = tempfile::tempdir().unwrap();
        let shared = super::Shared::new();
        let key = PoolKey {
            app_session: None,
            domain: IsolationDomainKey::Workspace("ws-stall".into()),
            env_revision: ProcessEnvRevision::from_bindings(&HashMap::new()),
            worktree: worktree.path().to_string_lossy().into_owned(),
        };
        let child = shared
            .pool
            .ensure_with_env(&shared, &key, SpawnEnv::default())
            .expect("spawn");

        // A runtime handle with one slot that nobody reads.
        let (handle_tx, _handle_rx) = tokio::sync::mpsc::channel(1);
        shared.routes.lock().insert(
            "pi:/s.jsonl".into(),
            crate::runtime::pi_rpc::Route {
                event_tx: crate::runtime::pi_rpc::event_sink::EventSink::forward_to(handle_tx),
                permission: crate::runtime::permission_policy::PermissionPolicy::Ask,
                pool_key: key.clone(),
                session_path: "/s.jsonl".into(),
                turn_active: false,
                user_cancel_requested: false,
                turn_reply_to: None,
                turn_requester: None,
                translate: crate::runtime::pi_rpc::translate::TranslateState::default(),
                last_entry_id: None,
            },
        );

        let answered = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            child
                .client
                .request(serde_json::json!({"type": "get_state"})),
        )
        .await;
        shared.pool.kill_all();
        let response = answered
            .expect("the response must not wait on an undrained session")
            .expect("request");
        assert_eq!(
            response.get("success").and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    /// The misdiagnosis this guards: a teammate's workspace path does not
    /// exist here, `spawn` reports `NotFound` for the *cwd*, and the daemon
    /// used to blame the binary — sending people to `amuxd install-pi` for a
    /// Node.js that was sitting right there.
    #[test]
    fn a_missing_worktree_is_not_blamed_on_node() {
        let err = std::io::Error::from(std::io::ErrorKind::NotFound);
        let msg = spawn_failure(
            &err,
            "/Users/someone-else/.amuxd/teams/t/apps/a",
            std::path::Path::new("/usr/local/bin/node"),
        )
        .to_string();
        assert!(msg.contains("worktree does not exist"), "{msg}");
        // The whole point: do not send anyone to reinstall a working runtime.
        assert!(!msg.contains("install-pi"), "{msg}");
        assert!(!msg.contains("Node.js"), "{msg}");
    }

    #[test]
    fn a_genuinely_missing_binary_still_names_the_binary() {
        let dir = tempfile::tempdir().expect("tempdir");
        let err = std::io::Error::from(std::io::ErrorKind::NotFound);
        let msg = spawn_failure(
            &err,
            &dir.path().to_string_lossy(),
            std::path::Path::new("/nope/node"),
        )
        .to_string();
        // `agent_binary_missing(pi)` is a wire contract the desktop matches on.
        assert!(msg.contains("agent_binary_missing(pi)"), "{msg}");
        assert!(msg.contains("install-pi"), "{msg}");
    }

    #[test]
    fn other_spawn_errors_pass_through_unchanged() {
        let dir = tempfile::tempdir().expect("tempdir");
        let err = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let msg = spawn_failure(
            &err,
            &dir.path().to_string_lossy(),
            std::path::Path::new("/x/node"),
        )
        .to_string();
        assert!(msg.contains("spawn pi"), "{msg}");
        assert!(!msg.contains("worktree does not exist"), "{msg}");
    }
}

#[cfg(test)]
mod sandbox_tests {
    use super::*;

    #[test]
    fn off_and_unset_run_unsandboxed() {
        assert!(sandbox_profile_for(None).is_none());
        assert!(sandbox_profile_for(Some("")).is_none());
        assert!(sandbox_profile_for(Some("  ")).is_none());
        assert!(sandbox_profile_for(Some("off")).is_none());
        assert!(sandbox_profile_for(Some("OFF")).is_none());
        assert!(sandbox_profile_for(Some("false")).is_none());
    }

    #[test]
    fn a_missing_profile_path_does_not_stop_the_spawn() {
        // The sandbox is hardening. Refusing to launch because a profile is
        // missing would turn a hardening failure into an outage.
        assert!(sandbox_profile_for(Some("/nonexistent/profile.sb")).is_none());
    }

    #[test]
    fn an_explicit_profile_path_is_used_as_given() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("custom.sb");
        std::fs::write(&profile, "(version 1)(allow default)").unwrap();
        let resolved = sandbox_profile_for(Some(profile.to_str().unwrap()));
        if cfg!(target_os = "macos") {
            assert_eq!(resolved.as_deref(), Some(profile.as_path()));
        } else {
            assert!(resolved.is_none(), "sandbox-exec is macOS-only");
        }
    }

    #[test]
    fn without_a_profile_the_command_is_node_itself() {
        let cmd = host_base_command(
            Path::new("/opt/node/bin/node"),
            None,
            "/ws",
            Path::new("/sess"),
        );
        assert_eq!(
            cmd.as_std().get_program(),
            std::ffi::OsStr::new("/opt/node/bin/node")
        );
        assert_eq!(cmd.as_std().get_args().count(), 0, "nothing is prepended");
    }

    #[test]
    fn with_a_profile_node_is_exec_d_through_sandbox_exec() {
        let cmd = host_base_command(
            Path::new("/opt/node/bin/node"),
            Some(Path::new("/tmp/p.sb")),
            "/ws",
            Path::new("/sess"),
        );
        assert_eq!(
            cmd.as_std().get_program(),
            std::ffi::OsStr::new("sandbox-exec")
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args[0], "-f");
        assert_eq!(args[1], "/tmp/p.sb");
        // node comes last so the caller's `.arg(...)` chain still lands on it.
        assert_eq!(args.last().unwrap(), "/opt/node/bin/node");
        for key in ["NODE_ROOT", "WORKTREE", "PI_ROOT", "SESSION_DIR", "TMPDIR"] {
            assert!(
                args.iter().any(|a| a.starts_with(&format!("{key}="))),
                "profile parameter {key} must be passed"
            );
        }
    }

    #[test]
    fn node_root_is_the_grandparent_of_the_binary() {
        // The profile allows `(subpath NODE_ROOT)`; pointing it at `bin/`
        // would leave node's own lib/ unreadable.
        let cmd = host_base_command(
            Path::new("/opt/node/bin/node"),
            Some(Path::new("/tmp/p.sb")),
            "/ws",
            Path::new("/sess"),
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(
            args.iter().any(|a| a == "NODE_ROOT=/opt/node"),
            "got {args:?}"
        );
    }
}
