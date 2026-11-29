/**
 * Checking that a request really is this app's scheduled task.
 *
 * The control panel's 定时任务 send their requests from the platform with no
 * login session, so a cron route is usually public — and anything public can
 * be called by anyone who knows the URL. The platform signs every scheduled
 * request (and every 立即运行) with a key only it and this app hold:
 *
 *   TEAMCLU_CRON_SIGNING_KEY   injected at deploy; never set it yourself
 *
 * Use it at the top of a cron route:
 *
 *   const body = await request.text()
 *   const check = verifyTeamcluCron(request, body)
 *   if (!check.ok) return new Response(null, { status: check.status })
 *
 * Read the body ONCE, as text, and parse it after the check: the signature
 * covers the exact bytes that were sent.
 *
 * Keep this file in step with the platform (services/fc/src/lib/app-cron-signing.ts).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

const MAX_SKEW_SECONDS = 300

export type TeamcluCronCheck =
  | { ok: true; jobId: string }
  | { ok: false; status: 401 | 503; reason: string }

export function verifyTeamcluCron(request: Request, body: string): TeamcluCronCheck {
  const key = process.env.TEAMCLU_CRON_SIGNING_KEY
  // Deployed before signing existed: redeploy once and the key arrives.
  if (!key) return { ok: false, status: 503, reason: 'TEAMCLU_CRON_SIGNING_KEY missing; redeploy' }

  const jobId = request.headers.get('x-teamclu-cron-job')
  const ts = request.headers.get('x-teamclu-cron-timestamp')
  const sig = request.headers.get('x-teamclu-cron-signature')
  if (!jobId || !ts || !sig) return { ok: false, status: 401, reason: 'not signed' }

  const timestamp = Number(ts)
  if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > MAX_SKEW_SECONDS)
    return { ok: false, status: 401, reason: 'stale' }

  const url = new URL(request.url)
  const payload = [
    'v1',
    String(timestamp),
    jobId,
    request.method.toUpperCase(),
    url.pathname + url.search,
    createHash('sha256').update(body, 'utf8').digest('hex'),
  ].join('\n')
  const expected = Buffer.from('v1=' + createHmac('sha256', key).update(payload, 'utf8').digest('hex'))
  const supplied = Buffer.from(sig)
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
    return { ok: false, status: 401, reason: 'bad signature' }
  return { ok: true, jobId }
}
