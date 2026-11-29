/**
 * Asking this app's agent to do something from the SERVER — when the visitor
 * is not a platform user (an applicant with the app's own SMS login, a
 * webhook, a scheduled job).
 *
 * The platform injects two variables into this app's function:
 *
 *   TEAMCLU_ACTION_URL    where to post, this app's own server-actions URL
 *   TEAMCLU_ACTION_TOKEN  this deployment's token; a new one every deploy
 *
 * They are absent when the deployment has no server actions (and locally):
 * check `serverActionsAvailable()` and treat "absent" as "feature off".
 *
 * The app admin must also turn server actions on in the TeamClu app panel
 * (Agent group); until then every post answers 403 `server_actions_off`.
 *
 * Read the inherent `app-actions` skill before using this: post only after
 * your own checks (verified SMS, captcha, dedupe), put files in the app's
 * storage and send their keys, and use a business key as `clientId` so a
 * retry is the same action.
 */

export type ServerActionSubject = { ref?: string; label?: string }

export type ServerActionHandle = { id: string; status: string }

export type ServerActionState = {
  id: string
  name: string
  status: 'queued' | 'delivered' | 'done' | 'failed' | 'expired'
  reply: string | null
  result: unknown
  subjectRef: string | null
  createdAt: string
  finishedAt: string | null
}

export class ServerActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export function serverActionsAvailable(): boolean {
  return Boolean(process.env.TEAMCLU_ACTION_URL && process.env.TEAMCLU_ACTION_TOKEN)
}

async function call(path: string, init: RequestInit): Promise<Response> {
  const url = process.env.TEAMCLU_ACTION_URL
  const token = process.env.TEAMCLU_ACTION_TOKEN
  if (!url || !token) throw new ServerActionError(0, 'unavailable', 'server actions are not configured here')
  return fetch(url + path, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${token}` },
  })
}

async function failure(res: Response): Promise<ServerActionError> {
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } }
  return new ServerActionError(res.status, body.error?.code ?? `http_${res.status}`, body.error?.message ?? res.statusText)
}

/**
 * Post an action. `clientId` is the idempotency key: the same one again
 * answers with the first action, so retrying is safe.
 *
 * One retry on 401: during the few seconds a new deployment takes over, the
 * old version's token is already invalid and the platform keeps no grace.
 */
export async function postServerAction(input: {
  name: string
  clientId: string
  data?: unknown
  subject?: ServerActionSubject
}): Promise<ServerActionHandle> {
  const send = () =>
    call('', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
  let res = await send()
  if (res.status === 401) {
    await new Promise((r) => setTimeout(r, 2000))
    res = await send()
  }
  if (res.status !== 202) throw await failure(res)
  return (await res.json()) as ServerActionHandle
}

/** Read an action this app posted. */
export async function getServerAction(id: string): Promise<ServerActionState | null> {
  const res = await call(`/${encodeURIComponent(id)}`, { method: 'GET' })
  if (res.status === 404) return null
  if (!res.ok) throw await failure(res)
  return (await res.json()) as ServerActionState
}
