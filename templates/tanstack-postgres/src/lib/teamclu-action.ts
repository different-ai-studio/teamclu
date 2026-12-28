/**
 * Asking this app's agent to do something from a PAGE — the browser side of
 * `teamclu.action`, the twin of `server-action.ts`. Use this file; do not
 * write another wrapper around `/__teamclu/sdk.js`.
 *
 *   const out = await requestAgent('resume.screen', { resumeId }, {
 *     clientId: `resume-${resumeId}`,
 *     onUpdate: (a) => setProgress(a.reply),
 *   })
 *   switch (out.kind) {
 *     case 'done':        show(out.action.reply, out.action.result); break
 *     case 'pending':     setNote('还在处理，稍后刷新查看'); break
 *     case 'failed':
 *     case 'unavailable':
 *     case 'retry_later':
 *     case 'denied':
 *     case 'error':       setNote(out.message); break
 *     case 'signing_in':  break // the browser is on its way to the sign-in page
 *   }
 *
 * What it settles so every page behaves the same:
 *
 *  - The SDK exists only on the deployed app's own domain. Locally, during
 *    SSR, or when the platform does not serve it, the result is
 *    `unavailable`, never a crash: the page must work without the agent.
 *  - Every rejection the platform documents maps to one `kind` with a
 *    message a visitor can read (the `app-actions` skill's error table).
 *  - `clientId` is required: use a business key (`resume-<id>`) so a second
 *    click is the same action, not a second evaluation.
 *
 * Send ids and small fields in `data` (64 KB at most, all of it shown to the
 * owner). The agent reads the rows itself and writes its results back to
 * your tables; re-read them when the action is `done`.
 */

export type ActionStatus = 'queued' | 'delivered' | 'done' | 'failed' | 'expired'

export type ActionState = {
  id: string
  name: string
  status: ActionStatus
  /** The line the agent wants the visitor to read. */
  reply: string | null
  /** Optional JSON the agent returns for the page. */
  result: unknown
  createdAt: string
  finishedAt: string | null
}

export type ActionOutcome =
  /** The agent finished. */
  | { kind: 'done'; action: ActionState }
  /** The agent tried and could not. */
  | { kind: 'failed'; action: ActionState; message: string }
  /** Stored and still being handled after the wait, or expired unfinished. Not an error. */
  | { kind: 'pending'; action: ActionState }
  /** No agent to ask: local preview, main session off, today's allowance used, … */
  | { kind: 'unavailable'; code: string; message: string }
  /** Too many actions from this visitor just now. */
  | { kind: 'retry_later'; code: string; message: string }
  /** Signed in, but this account is not admitted to the app. */
  | { kind: 'denied'; code: string; message: string }
  /** The visitor is being sent to sign in; the page will reload after. */
  | { kind: 'signing_in' }
  /** A bug in the page (bad name, body, origin) or an unknown failure. */
  | { kind: 'error'; code: string; message: string }

type Handle = {
  id: string
  status: ActionStatus
  wait: (opts?: { timeoutMs?: number; onUpdate?: (a: ActionState) => void }) => Promise<ActionState>
}

type Sdk = {
  action: (
    name: string,
    data: unknown,
    opts?: { clientId?: string; onLogin?: (url: string) => void },
  ) => Promise<Handle>
  get: (id: string) => Promise<ActionState>
}

declare global {
  interface Window {
    teamclu?: Sdk
  }
}

const SDK_URL = '/__teamclu/sdk.js'
let loading: Promise<Sdk | null> | null = null

/** The platform SDK, or `null` where there is none (local dev, SSR). */
export function loadTeamclu(): Promise<Sdk | null> {
  if (typeof window === 'undefined') return Promise.resolve(null)
  if (window.teamclu) return Promise.resolve(window.teamclu)
  if (!loading) {
    loading = new Promise<Sdk | null>((resolve) => {
      const script = document.createElement('script')
      script.src = SDK_URL
      script.async = true
      script.onload = () => resolve(window.teamclu ?? null)
      script.onerror = () => {
        loading = null // a later call may try again
        resolve(null)
      }
      document.head.appendChild(script)
    })
  }
  return loading
}

const UNAVAILABLE_LOCAL = '这里没有平台联动（本地预览或未部署），AI 功能暂不可用。'

/** Map a rejection from the SDK to an outcome. Exported for tests. */
export function outcomeForError(err: unknown): ActionOutcome {
  const e = (err ?? {}) as { status?: number; code?: string; message?: string; loginUrl?: string }
  const code = e.code ?? (e.status ? `http_${e.status}` : 'unknown')
  switch (code) {
    case 'login_required':
      // The SDK navigates (or calls onLogin) only when it has somewhere to go.
      if (e.loginUrl) return { kind: 'signing_in' }
      return { kind: 'unavailable', code, message: '需要先登录才能使用 AI 功能，请刷新页面后重试。' }
    case 'no_main_session':
    case 'agent_disabled':
      return { kind: 'unavailable', code, message: 'AI 功能暂不可用：这个应用还没有开启 agent。' }
    case 'daily_cap':
      return { kind: 'unavailable', code, message: '今天的 AI 处理次数已用完，明天再试。' }
    case 'app_environment_unavailable':
      return { kind: 'unavailable', code, message: '当前环境的 AI 功能暂不可用，请联系应用管理员。' }
    case 'login_unavailable':
      return { kind: 'unavailable', code, message: '这个应用暂时无法登录，请告诉应用管理员。' }
    case 'rate_limited':
      return { kind: 'retry_later', code, message: '操作太频繁，请稍等一会儿再试。' }
    case 'not_admitted':
      return { kind: 'denied', code, message: '你的账号没有使用这个应用的权限。' }
    default:
      return { kind: 'error', code, message: e.message || '请求没有成功，请稍后再试。' }
  }
}

function outcomeForState(action: ActionState): ActionOutcome {
  if (action.status === 'done') return { kind: 'done', action }
  if (action.status === 'failed') {
    return { kind: 'failed', action, message: action.reply || 'agent 没能完成这次处理。' }
  }
  return { kind: 'pending', action }
}

/**
 * Ask the agent, wait up to `timeoutMs` (default 120 s) for it to finish,
 * and say how it went. Never throws.
 */
export async function requestAgent(
  name: string,
  data: unknown,
  opts: {
    clientId: string
    timeoutMs?: number
    onUpdate?: (action: ActionState) => void
    /** Replace the SDK's own redirect to the sign-in page. */
    onLogin?: (url: string) => void
  },
): Promise<ActionOutcome> {
  const sdk = await loadTeamclu()
  if (!sdk) return { kind: 'unavailable', code: 'no_sdk', message: UNAVAILABLE_LOCAL }
  let handle: Handle
  try {
    handle = await sdk.action(name, data, { clientId: opts.clientId, onLogin: opts.onLogin })
  } catch (err) {
    return outcomeForError(err)
  }
  try {
    const action = await handle.wait({ timeoutMs: opts.timeoutMs, onUpdate: opts.onUpdate })
    return outcomeForState(action)
  } catch (err) {
    return outcomeForError(err)
  }
}

/** Read an action again later (after a reload, from an id the page kept). */
export async function readAction(id: string): Promise<ActionOutcome> {
  const sdk = await loadTeamclu()
  if (!sdk) return { kind: 'unavailable', code: 'no_sdk', message: UNAVAILABLE_LOCAL }
  try {
    return outcomeForState(await sdk.get(id))
  } catch (err) {
    return outcomeForError(err)
  }
}
