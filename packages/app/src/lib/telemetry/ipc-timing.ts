/**
 * Times every IPC call the page makes, for the UI watchdog's freeze reports.
 *
 * The Rust watchdog (`apps/desktop/src/ui_watchdog.rs`) sees only the app's
 * own commands. Plugin commands (`plugin:fs|exists`, `plugin:dialog|open`, …)
 * are dispatched by each plugin, outside that hook — yet plugin-fs's `stat`,
 * `exists`, `mkdir`, `remove` and `rename` are sync and run on the host's main
 * thread. TEAMCLU-RUST-1C on Windows reported the main thread blocked with no
 * tracked command at all, which is exactly what one of those would look like.
 *
 * The page sees every call, so it times them here and sends what was still
 * pending, and what finished slowly, with each heartbeat. Telemetry only: this
 * never changes what a call returns or throws.
 *
 * No imports: `tauri-core-shim.ts` loads this, and it must not reach back into
 * `@tauri-apps/api/core`.
 */

/** Calls at least this slow are kept for the next reports. */
export const SLOW_INVOKE_MS = 2_000
/** Pending calls younger than this are ordinary round trips, not news. */
export const PENDING_REPORT_MS = 1_000
const SLOW_WINDOW_MS = 60_000
const MAX_LISTED = 8
/** A call whose promise never settles must not grow the map forever. */
const MAX_PENDING = 500
/** Sent every couple of seconds; would crowd out everything else. */
const IGNORED = new Set(['ui_heartbeat'])

type Pending = { cmd: string; at: number }
type Slow = { cmd: string; durationMs: number; endedAt: number }

let nextId = 0
const pending = new Map<number, Pending>()
const slow: Slow[] = []

export function trackInvoke<T>(cmd: string, run: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  if (IGNORED.has(cmd)) return run()
  const id = ++nextId
  const at = now()
  pending.set(id, { cmd, at })
  if (pending.size > MAX_PENDING) {
    const oldest = pending.keys().next().value
    if (oldest !== undefined) pending.delete(oldest)
  }
  const done = () => {
    pending.delete(id)
    const ended = now()
    const durationMs = ended - at
    if (durationMs >= SLOW_INVOKE_MS) {
      slow.push({ cmd, durationMs, endedAt: ended })
      if (slow.length > MAX_LISTED) slow.shift()
    }
  }
  let promise: Promise<T>
  try {
    promise = run()
  } catch (error) {
    done()
    throw error
  }
  return promise.then(
    (value) => {
      done()
      return value
    },
    (error) => {
      done()
      throw error
    },
  )
}

export type IpcTimingSnapshot = {
  /** Oldest first: `"plugin:fs|exists 5300ms"`. */
  pendingInvokes: string[]
  /** Most recent last: `"plugin:fs|stat 9700ms -300ms"` (ended 300ms ago). */
  slowInvokes: string[]
}

export function ipcTimingSnapshot(now: number = Date.now()): IpcTimingSnapshot {
  const pendingInvokes = [...pending.values()]
    .filter((p) => now - p.at >= PENDING_REPORT_MS)
    .sort((a, b) => a.at - b.at)
    .slice(0, MAX_LISTED)
    .map((p) => `${p.cmd} ${Math.round(now - p.at)}ms`)
  const slowInvokes = slow
    .filter((s) => now - s.endedAt <= SLOW_WINDOW_MS)
    .map((s) => `${s.cmd} ${Math.round(s.durationMs)}ms -${Math.round(now - s.endedAt)}ms`)
  return { pendingInvokes, slowInvokes }
}

/** @internal tests only */
export function resetIpcTiming(): void {
  pending.clear()
  slow.length = 0
}
