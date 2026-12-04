/** Startup-path MQTT RPC timeouts (fetchWorkspaces, runtimeStart, etc.). */
export const RUNTIME_START_RPC_TIMEOUT_MS = 20_000

/** How long to wait for ActorPresence before proceeding or gating. */
export const DEVICE_PRESENCE_GATE_TIMEOUT_MS = 2_000

/**
 * A remote daemon that answered an RPC this recently is taken as alive without
 * a probe. Short on purpose: a daemon that goes silent right after answering is
 * not probed until this lapses, and its first runtimeStart can still sit out
 * the full timeout. The ping is answered off the daemon's message pump
 * (#2157), so probing nearly every time costs one broker round trip and
 * nothing else; this only folds a burst of ensures into one probe.
 */
export const REMOTE_DAEMON_RECENT_RESPONSE_MS = 2_000

/**
 * Liveness ping before runtimeStart for a remote daemon not heard from
 * recently. A live daemon answers in well under a second over MQTT, busy or
 * not; this only bounds how long a silent one can hold up the gate (#2151).
 */
export const REMOTE_DAEMON_PROBE_TIMEOUT_MS = 3_000
