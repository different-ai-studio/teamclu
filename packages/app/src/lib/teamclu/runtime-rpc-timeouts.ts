/** Startup-path MQTT RPC timeouts (fetchWorkspaces, runtimeStart, etc.). */
export const RUNTIME_START_RPC_TIMEOUT_MS = 20_000

/** How long to wait for ActorPresence before proceeding or gating. */
export const DEVICE_PRESENCE_GATE_TIMEOUT_MS = 2_000

/**
 * A remote daemon that answered an RPC this recently is taken as alive without
 * a probe. Matches the `session_runtime_retry` tick, so a healthy agent is
 * probed at most once per retry cycle.
 */
export const REMOTE_DAEMON_RECENT_RESPONSE_MS = 15_000

/**
 * Liveness probe before runtimeStart for a remote daemon not heard from
 * recently. A live daemon answers in well under a second over MQTT; this only
 * bounds how long a silent one can hold up the gate (#2151).
 */
export const REMOTE_DAEMON_PROBE_TIMEOUT_MS = 3_000
