//! Request-scoped TeamClu session context for MCP tools under concurrent sessions.
//!
//! Backend adapters resolve a backend session to a TeamClu cloud session via the
//! daemon's internal loopback API instead of worktree-level ambient state.

pub const TEAMCLU_REQUIRE_EXPLICIT_SESSION_ID_ENV: &str = "TEAMCLU_REQUIRE_EXPLICIT_SESSION_ID";
pub const TEAMCLU_RUNTIME_CONTEXT_URL_ENV: &str = "TEAMCLU_RUNTIME_CONTEXT_URL";
pub const TEAMCLU_RUNTIME_CONTEXT_TOKEN_ENV: &str = "TEAMCLU_RUNTIME_CONTEXT_TOKEN";
pub const TEAMCLU_HOST_GENERATION_ID_ENV: &str = "TEAMCLU_HOST_GENERATION_ID";
pub const TEAMCLU_AGENT_BACKEND_ENV: &str = "TEAMCLU_AGENT_BACKEND";
/// Percent-encoded backend session id of the conversation running a shell
/// command. The pi extension sets it per command (`shell-session.mjs`), because
/// one host serves many sessions. A claim: valid only with the token above.
pub const TEAMCLU_BACKEND_SESSION_ID_ENV: &str = "TEAMCLU_BACKEND_SESSION_ID";
/// Unix only: the socket on which amuxd hands its cloud access token to the
/// processes of the agent hosts it spawned. There is no token to present on
/// it; the daemon identifies the caller by its process ancestry
/// (`runtime::proc_tree`). Unset on Windows and on a daemon that could not
/// bind the socket.
pub const TEAMCLU_RUNTIME_CONTEXT_SOCK_ENV: &str = "TEAMCLU_RUNTIME_CONTEXT_SOCK";

/// Headers the `teamclu-introspect` sidecar forwards to the desktop's introspect
/// API, carrying the token, host generation and backend above exactly as amuxd
/// set them for the agent host that spawned it. The desktop checks them with the
/// daemon (`/internal/runtime-context/verify`) before any call that changes
/// something: a copy of the sidecar that some other program started has no host
/// generation to present.
pub const INTROSPECT_CALLER_TOKEN_HEADER: &str = "x-teamclu-runtime-context-token";
pub const INTROSPECT_CALLER_GENERATION_HEADER: &str = "x-teamclu-host-generation-id";
pub const INTROSPECT_CALLER_BACKEND_HEADER: &str = "x-teamclu-agent-backend";

/// Session-scoped TeamClu MCP tools that must receive an explicit `session_id`.
pub const SESSION_SCOPED_MCP_TOOLS: &[&str] = &[
    "get_session_deeplink",
    "manage_participants",
    "archive_session",
    "export_pi_transcript",
    "memory_search",
    "memory_propose",
];

pub fn is_session_scoped_mcp_tool(name: &str) -> bool {
    let base = name.rsplit('/').next().unwrap_or(name).trim();
    SESSION_SCOPED_MCP_TOOLS.contains(&base)
}

pub fn require_explicit_session_id_from_env() -> bool {
    matches!(
        std::env::var(TEAMCLU_REQUIRE_EXPLICIT_SESSION_ID_ENV)
            .ok()
            .as_deref()
            .map(str::trim),
        Some("1" | "true" | "yes")
    )
}

/// Standalone CLI / legacy paths: warn once per process when falling back to the
/// workspace `active-session-id` file (Phase 2 deprecation).
pub fn warn_deprecated_active_session_file_fallback() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static WARNED: AtomicBool = AtomicBool::new(false);
    if WARNED
        .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
        .is_ok()
    {
        eprintln!(
            "warning: resolving session_id from workspace active-session-id is deprecated; \
             pass session_id explicitly or run under a daemon-managed agent runtime"
        );
    }
}
