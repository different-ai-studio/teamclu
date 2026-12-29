/**
 * The setup an app session needs before its agent may run: the local daemon
 * seated in it, and the session bound to the app's checkout.
 *
 * Opening an app session used to await that setup before switching to it, so
 * every click in the app's session list sat still on daemon calls and Cloud API
 * round trips before anything on screen moved. The switch now goes first and
 * the setup follows, which leaves one thing that must still wait: starting the
 * agent. Runtime-start resolves the session's workspace, and a session whose
 * binding has not landed resolves to the desktop's current workspace instead —
 * the app's files then get written into whatever folder happens to be open.
 * This registry is how runtime-start waits for exactly the setup in flight.
 *
 * It also makes the setup happen once per session per launch. Both halves are
 * idempotent, and redoing them on every switch back and forth was most of what
 * made the list slow.
 *
 * Deliberately free of imports: runtime-start reads it, and it must not drag
 * the app-session module graph into that path.
 */

interface SetupEntry {
  appId: string
  /** Resolves true when the setup fully landed. */
  promise: Promise<boolean>
}

const entries = new Map<string, SetupEntry>()

// Workspace setup can be cached. Permission to start an agent cannot.
// Keep this gate even when setup fails or the local checkout is forgotten.
const workChecks = new Map<string, () => Promise<boolean>>()

export function registerWorkCheck(sessionId: string, verify: () => Promise<boolean>) {
  workChecks.set(sessionId, verify)
}

/**
 * How long a runtime start waits on a setup before going ahead anyway. Past
 * this the setup is stuck on the network, and blocking the agent forever would
 * be worse than the wrong-directory fallback it guards against.
 */
export const APP_SESSION_SETUP_WAIT_MS = 15_000

/**
 * Run `setup` for this session unless a run is already in flight or has
 * completed. A run that resolves false (something did not land) or rejects is
 * forgotten once it settles, so the next open tries again.
 */
export function runAppSessionSetupOnce(
  appId: string,
  sessionId: string,
  setup: () => Promise<boolean>,
): Promise<void> {
  const existing = entries.get(sessionId)
  if (existing && existing.appId === appId) return existing.promise.then(() => undefined)

  const forget = () => {
    if (entries.get(sessionId)?.promise === promise) entries.delete(sessionId)
  }
  const promise = setup().then(
    (complete) => {
      if (!complete) forget()
      return complete
    },
    (error: unknown) => {
      forget()
      throw error
    },
  )
  // Registered before the first await, so a runtime start triggered by the
  // switch that follows this call already sees it.
  entries.set(sessionId, { appId, promise })
  return promise.then(() => undefined)
}

/** Mark a session whose setup already happened elsewhere (e.g. at creation). */
export function recordAppSessionSetup(appId: string, sessionId: string): void {
  entries.set(sessionId, { appId, promise: Promise.resolve(true) })
}

/**
 * Resolves once any setup started for this session has settled, or after
 * `timeoutMs`. Legacy sessions remain best-effort. Work sessions require
 * both completed workspace setup and fresh authorization.
 */
export async function waitForAppSessionSetup(
  sessionId: string,
  timeoutMs: number = APP_SESSION_SETUP_WAIT_MS,
): Promise<void> {
  const entry = entries.get(sessionId)
  const verify = workChecks.get(sessionId)
  if (!entry && !verify) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const ready = await Promise.race([
      entry?.promise.catch(() => false) ?? Promise.resolve(false),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
    if (verify && (!(await verify()) || !ready || workChecks.get(sessionId) !== verify)) {
      throw new Error('Work session unavailable')
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Forget every setup recorded for an app — its checkout moved, so each
 * session's binding names a directory that is no longer there and has to be
 * redone on the next open.
 */
export function forgetAppSessionSetups(appId: string): void {
  for (const [sessionId, entry] of entries) {
    if (entry.appId === appId) entries.delete(sessionId)
  }
}

/** Runtime starts may precede the sidebar, including after a window reload.
 * Resolve linkage under the caller's identity before adding any participants.
 * Only load app-session and its store graph for a linked application. */
export async function prepareRuntimeSession(sessionId: string, teamId: string): Promise<void> {
  const { getBackend } = await import('@/lib/backend')
  const { sessions, apps } = getBackend()
  const row = await sessions.getSession(sessionId, teamId)
  if (!row || row.id !== sessionId || row.team_id !== teamId) throw new Error('Session unavailable')

  let appId = row.app_id
  if (appId === undefined) {
    // Older detail endpoints omitted appId. The team-scoped list already
    // exposed it, and can positively identify ordinary sessions.
    let cursor: import('@/lib/backend/types').SessionListCursor | null = null
    do {
      const page = await sessions.listCurrentActorSessions({ teamId, cursor, limit: 50 })
      const linked = page.rows.find(item => item.id === sessionId && item.team_id === teamId)
      if (linked) {
        appId = linked.app_id
        break
      }
      cursor = page.nextCursor ?? null
    } while (cursor)
  }
  if (appId !== null) {
    if (!appId) throw new Error('Session linkage unavailable')
    const app = (await apps.listApps(teamId)).find(item => item.id === appId && item.teamId === teamId)
    if (!app || app.environmentMode === 'unknown') throw new Error('Work session unavailable')
    if (app.environmentMode !== 'legacy') {
      const { openAppSession } = await import('./app-session')
      // openAppSession already performed the live permission check. Inspect
      // its actual workspace result, including setup failures it normally
      // tolerates when only the history is being displayed.
      await openAppSession(app, sessionId, true)
      const entry = entries.get(sessionId)
      if (entry?.appId !== appId || !(await entry.promise) || entry !== entries.get(sessionId)) {
        throw new Error('Work session unavailable')
      }
      return
    }
  }
  await waitForAppSessionSetup(sessionId)
}
