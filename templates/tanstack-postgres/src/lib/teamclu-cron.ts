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
 *   if (!check.ok) return Response.json({ code: check.code, message: check.reason }, { status: check.status })
 *   if (!(await firstSighting(check.nonce))) return new Response(null, { status: 409 })
 *
 * Read the body ONCE, as text, and parse it after the check: the signature
 * covers the exact bytes that were sent.
 *
 * A valid signature can be replayed for five minutes by whoever captured the
 * request, so refuse a nonce you have seen before (`firstSighting`, AGENTS.md
 * shows one backed by a table) — or make the route harmless to run twice.
 *
 * Keep this file in step with the platform (services/fc/src/lib/app-cron-signing.ts).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

const MAX_SKEW_SECONDS = 300

export type TeamcluCronCheck =
  | { ok: true; jobId: string; nonce: string }
  | { ok: false; status: 401 | 503; code: string; reason: string }

export function verifyTeamcluCron(request: Request, body: string): TeamcluCronCheck {
  const key = process.env.TEAMCLU_CRON_SIGNING_KEY
  // Two causes, and only the first is fixed by redeploying: the app was last
  // deployed before signing existed, or this deployment has no app secrets key
  // (APP_SECRETS_ENCRYPTION_KEY) and sends cron requests unsigned.
  if (!key)
    return {
      ok: false,
      status: 503,
      code: 'CRON_SIGNING_UNAVAILABLE',
      reason:
        '没有 TEAMCLU_CRON_SIGNING_KEY：应用若部署于平台签名上线之前，重新部署一次即可；否则是这个部署没开平台签名（APP_SECRETS_ENCRYPTION_KEY 未配置），需要管理员配置',
    }

  const jobId = request.headers.get('x-teamclu-cron-job')
  const ts = request.headers.get('x-teamclu-cron-timestamp')
  const nonce = request.headers.get('x-teamclu-cron-nonce')
  const sig = request.headers.get('x-teamclu-cron-signature')
  if (!jobId || !ts || !nonce || !sig)
    return { ok: false, status: 401, code: 'CRON_NOT_SIGNED', reason: '请求没有平台签名' }

  const timestamp = Number(ts)
  if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > MAX_SKEW_SECONDS)
    return { ok: false, status: 401, code: 'CRON_SIGNATURE_STALE', reason: '签名时间超出 5 分钟' }

  const url = new URL(request.url)
  const payload = [
    'v1',
    String(timestamp),
    nonce,
    jobId,
    request.method.toUpperCase(),
    url.pathname + url.search,
    createHash('sha256').update(body, 'utf8').digest('hex'),
  ].join('\n')
  const expected = Buffer.from('v1=' + createHmac('sha256', key).update(payload, 'utf8').digest('hex'))
  const supplied = Buffer.from(sig)
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
    return { ok: false, status: 401, code: 'CRON_SIGNATURE_INVALID', reason: '签名不匹配' }
  return { ok: true, jobId, nonce }
}
