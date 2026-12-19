import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, ExternalLink } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import type { CapabilityPackConnector, CapabilityPackLoginMode } from '@/lib/backend/cloud-api/capability-packs'
import {
  cancelManagedConnectorLogin,
  readManagedConnectorLogin,
  startManagedConnectorLogin,
  type ConnectorLogin,
} from '@/lib/daemon/capability-connectors'
import { baiduLoginStatus, nextBaiduLogin } from '@/lib/capability-packs/baidu-drive'
import { nextDouyinLogin } from '@/lib/capability-packs/douyin'
import { nextFeishuLogin } from '@/lib/capability-packs/feishu'
import { dreaminaUserCode, nextJimengLogin } from '@/lib/capability-packs/jimeng'
import {
  extractDeviceCode,
  extractLoginLinks,
  isDeviceVerificationUrl,
  loginStatusLine,
  verificationQrUrl,
} from '@/lib/capability-packs/login'
import { openExternalUrl } from '@/lib/utils'

const LOGIN_POLL_MS = 1000
const LOGIN_WATCH_MS = 10 * 60 * 1000

export function loginCopy(mode: CapabilityPackLoginMode): {
  hint: { key: string; fallback: string }
  action: { key: string; fallback: string }
} {
  switch (mode) {
    case 'browser':
      return {
        hint: {
          key: 'teamShare.packsLoginHintBrowser',
          fallback: 'Sign-in opens a browser on this machine. If it does not, use a link below. The credential stays in the CLI’s own file.',
        },
        action: { key: 'teamShare.packsLoginBrowser', fallback: 'Sign in with browser' },
      }
    case 'device_code':
      return {
        hint: {
          key: 'teamShare.packsLoginHintDevice',
          fallback: 'Scan the QR code below, or open the link. The credential stays in the CLI’s own file.',
        },
        action: { key: 'teamShare.packsLoginDevice', fallback: 'Get a sign-in code' },
      }
    case 'token':
      return {
        hint: {
          key: 'teamShare.packsLoginHintToken',
          fallback: 'This CLI signs in with a token from an environment variable. Add it in the key vault, then check again.',
        },
        action: { key: 'teamShare.packsCheckAgain', fallback: 'Check again' },
      }
    default:
      return {
        hint: {
          key: 'teamShare.packsLoginHint',
          fallback: 'Scan the QR code. The credential stays in the CLI’s own file on this machine.',
        },
        action: { key: 'teamShare.packsLogin', fallback: 'Scan to sign in' },
      }
  }
}

type LoginSnapshot = {
  view: ConnectorLogin | null
  starting: boolean
  note: 'feishu-user' | null
  awaitingScan: CapabilityPackConnector | null
}

type LoginRuntime = {
  connector: CapabilityPackConnector
  snapshot: LoginSnapshot
  listeners: Set<(snapshot: LoginSnapshot) => void>
  finished: Set<() => void>
  holds: number
  generation: number
  runningId: string | null
  task: Promise<void> | null
  pendingSpec: CapabilityPackConnector | null
  heldQr: string | null
}

const loginRuntimes = new Map<string, LoginRuntime>()

function emitLogin(rt: LoginRuntime) {
  const snapshot = rt.snapshot
  for (const listener of rt.listeners) listener(snapshot)
}

function patchLogin(rt: LoginRuntime, partial: Partial<LoginSnapshot>) {
  rt.snapshot = { ...rt.snapshot, ...partial }
  emitLogin(rt)
}

function runtimeFor(connector: CapabilityPackConnector): LoginRuntime {
  const existing = loginRuntimes.get(connector.key)
  if (existing) {
    existing.connector = connector
    return existing
  }
  const created: LoginRuntime = {
    connector,
    snapshot: { view: null, starting: false, note: null, awaitingScan: null },
    listeners: new Set(),
    finished: new Set(),
    holds: 0,
    generation: 0,
    runningId: null,
    task: null,
    pendingSpec: null,
    heldQr: null,
  }
  loginRuntimes.set(connector.key, created)
  return created
}

async function cancelRuntime(rt: LoginRuntime) {
  rt.generation += 1
  const id = rt.runningId
  rt.runningId = null
  rt.task = null
  rt.pendingSpec = null
  rt.heldQr = null
  patchLogin(rt, { starting: false, view: null, note: null, awaitingScan: null })
  if (id) await cancelManagedConnectorLogin(id).catch(() => {})
}

function startRuntime(rt: LoginRuntime, override?: CapabilityPackConnector): Promise<void> {
  if (rt.task) return rt.task
  rt.pendingSpec = override ?? null
  const token = ++rt.generation
  const task = runLogin(rt, token).finally(() => {
    if (rt.task === task) rt.task = null
  })
  rt.task = task
  return task
}

async function runLogin(rt: LoginRuntime, token: number) {
  const previous = rt.runningId
  rt.runningId = null
  if (previous) await cancelManagedConnectorLogin(previous).catch(() => {})
  if (rt.generation !== token) return
  const override = rt.pendingSpec
  rt.pendingSpec = null
  if (!override) rt.heldQr = null
  patchLogin(rt, { starting: true, view: null, note: null, awaitingScan: null })
  let spec = override ?? rt.connector
  let didInit = spec.loginArgs[0] === 'config' && spec.loginArgs[1] === 'init'
  try {
    while (rt.generation === token) {
      let id: string
      try {
        id = await startManagedConnectorLogin(spec)
      } catch (err) {
        if (rt.generation === token) {
          patchLogin(rt, { starting: false })
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return
      }
      if (rt.generation !== token) {
        await cancelManagedConnectorLogin(id).catch(() => {})
        return
      }
      rt.runningId = id
      const startedAt = Date.now()
      let last: ConnectorLogin | null = null
      try {
        while (rt.generation === token && rt.runningId === id && Date.now() - startedAt < LOGIN_WATCH_MS) {
          const next = await readManagedConnectorLogin(id)
          if (rt.generation !== token || rt.runningId !== id) return
          if (next.qrPngBase64) rt.heldQr = next.qrPngBase64
          last = next.qrPngBase64 || !rt.heldQr ? next : { ...next, qrPngBase64: rt.heldQr }
          patchLogin(rt, { starting: false, view: last })
          if (next.state === 'exited') break
          await new Promise((resolve) => setTimeout(resolve, LOGIN_POLL_MS))
        }
      } catch (err) {
        if (rt.generation === token && rt.runningId === id) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      }
      if (rt.generation !== token || rt.runningId !== id) return
      rt.runningId = null
      const douyinNext = last?.state === 'exited' ? nextDouyinLogin(spec, last.output, last.exitCode) : null
      if (douyinNext && last) {
        patchLogin(rt, { awaitingScan: douyinNext, view: last, starting: false, note: null })
        return
      }
      const jimengNext = last?.state === 'exited' ? nextJimengLogin(spec, last.output, last.exitCode) : null
      if (jimengNext && last) {
        patchLogin(rt, { awaitingScan: jimengNext, view: last, starting: false, note: null })
        return
      }
      const baiduNext = last?.state === 'exited' ? nextBaiduLogin(spec, last.output, last.exitCode) : null
      if (baiduNext && last) {
        patchLogin(rt, { awaitingScan: baiduNext, view: last, starting: false, note: null })
        return
      }
      const follow = last?.state === 'exited' ? nextFeishuLogin(spec, last.output, last.exitCode) : null
      const followIsInit = follow?.loginArgs[0] === 'config' && follow.loginArgs[1] === 'init'
      if (follow && !(followIsInit && didInit)) {
        if (followIsInit) didInit = true
        patchLogin(rt, { note: followIsInit ? null : 'feishu-user', view: null, starting: true })
        spec = follow
        continue
      }
      patchLogin(rt, { starting: false })
      if (last?.state !== 'exited') {
        await cancelManagedConnectorLogin(id).catch(() => {})
        patchLogin(rt, { view: null })
      } else if (last.exitCode === 0) {
        patchLogin(rt, { view: null })
      }
      for (const done of rt.finished) done()
      return
    }
  } finally {
    if (rt.generation === token) patchLogin(rt, { starting: false })
  }
}

/**
 * One login run on the local daemon, shared by every card that shows it.
 *
 * React StrictMode and a hot reload both unmount and mount again. Cancelling
 * on that unmount kills the device code the user is already scanning and
 * replaces it with a new one, so the scan never lands. A real departure
 * still cancels, on the next turn, once nothing is showing the login.
 * Closing the panel cancels immediately.
 */
export function useConnectorLogin(connector: CapabilityPackConnector, onFinished: () => void) {
  const rt = runtimeFor(connector)
  const [snapshot, setSnapshot] = React.useState(rt.snapshot)
  const onFinishedRef = React.useRef(onFinished)
  onFinishedRef.current = onFinished

  React.useEffect(() => {
    const listener = (next: LoginSnapshot) => setSnapshot(next)
    const done = () => onFinishedRef.current()
    rt.listeners.add(listener)
    rt.finished.add(done)
    rt.holds += 1
    setSnapshot(rt.snapshot)
    return () => {
      rt.listeners.delete(listener)
      rt.finished.delete(done)
      rt.holds -= 1
      const generation = rt.generation
      queueMicrotask(() => {
        if (rt.holds !== 0 || rt.generation !== generation) return
        if (loginRuntimes.get(rt.connector.key) !== rt) return
        void cancelRuntime(rt)
      })
    }
  }, [rt])

  const start = React.useCallback(() => startRuntime(rt), [rt])
  const confirm = React.useCallback(() => {
    const next = rt.snapshot.awaitingScan
    if (next) return startRuntime(rt, next)
    return Promise.resolve()
  }, [rt])
  const cancel = React.useCallback(() => cancelRuntime(rt), [rt])
  const running = snapshot.starting || snapshot.view?.state === 'running'
  return {
    view: snapshot.view,
    running,
    note: snapshot.note,
    awaitingScan: snapshot.awaitingScan,
    start,
    confirm,
    cancel,
  }
}

export function confirmLoginLabel(
  connector: CapabilityPackConnector,
  output = '',
): { key: string; fallback: string } {
  if (connector.key === 'dreamina' || connector.detectBin === 'dreamina') {
    return { key: 'teamShare.packsDreaminaConfirm', fallback: 'I have authorized' }
  }
  if (connector.key === 'bdpan' || connector.detectBin === 'bdpan') {
    if (baiduLoginStatus(output) === 'confirmation_required') {
      return { key: 'teamShare.packsBaiduConfirmNotice', fallback: 'I confirm the security notice' }
    }
    return { key: 'teamShare.packsBaiduConfirmAuth', fallback: 'I have authorized' }
  }
  return { key: 'teamShare.packsDouyinConfirm', fallback: 'I have scanned' }
}

export function connectorLoginHint(connector: CapabilityPackConnector): { key: string; fallback: string } {
  if (connector.key === 'douyin-open-cli' || connector.detectBin === 'douyin-open-cli') {
    return {
      key: 'teamShare.packsDouyinLoginHint',
      fallback: 'Scan with Douyin. After you confirm on the phone, click “I have scanned”. The credential stays on this machine.',
    }
  }
  if (connector.key === 'dreamina' || connector.detectBin === 'dreamina') {
    return {
      key: 'teamShare.packsDreaminaLoginHint',
      fallback: 'Open the link or scan the QR code and authorize in the browser. Then click “I have authorized”. The credential stays on this machine.',
    }
  }
  if (connector.key === 'xhs' || connector.detectBin === 'xhs') {
    return {
      key: 'teamShare.packsXhsLoginHint',
      fallback: 'A QR code is drawn below. Scan it with the Xiaohongshu app. The credential stays on this machine.',
    }
  }
  if (connector.key === 'bdpan' || connector.detectBin === 'bdpan') {
    return {
      key: 'teamShare.packsBaiduLoginHint',
      fallback:
        'Confirm the security notice, open the authorization link, and finish in the browser. Then click to continue. The credential stays in the CLI’s own file.',
    }
  }
  if (connector.key === 'quarkclouddrive' || connector.detectBin === 'quarkclouddrive') {
    return {
      key: 'teamShare.packsQuarkLoginHint',
      fallback: 'Sign-in opens a browser for Quark OAuth. The password is not stored. The credential stays on this machine.',
    }
  }
  if (connector.key === 'zhihu-cli' || connector.detectBin === 'zhihu-cli') {
    return {
      key: 'teamShare.packsZhihuLoginHint',
      fallback:
        'Open the link or scan the QR code, check the user code, and approve it on Zhihu. Keep this panel open until the CLI finishes. The Access Secret stays in this machine’s keychain.',
    }
  }
  return loginCopy(connector.loginMode).hint
}

/** Drops in-flight login state. Tests use this so one case cannot leak into the next. */
export function resetConnectorLoginRuntimes() {
  for (const rt of loginRuntimes.values()) {
    rt.generation += 1
    rt.runningId = null
    rt.task = null
    rt.holds = 0
  }
  loginRuntimes.clear()
}

export function LoginOutput({ view, note }: { view: ConnectorLogin; note?: 'feishu-user' | null }) {
  const { t } = useTranslation()
  const links = extractLoginLinks(view.output)
  const code =
    view.loginMode === 'device_code' ? extractDeviceCode(view.output) ?? dreaminaUserCode(view.output) : null
  const baiduPending = baiduLoginStatus(view.output)
  const failed =
    view.state === 'exited' &&
    view.exitCode !== 0 &&
    baiduPending !== 'confirmation_required' &&
    baiduPending !== 'authorization_required'
  const parsedQr = view.loginMode === 'device_code' ? verificationQrUrl(view.output) : null
  const qrForLogin = React.useRef<{ id: string; url: string } | null>(null)
  if (qrForLogin.current && qrForLogin.current.id !== view.id) qrForLogin.current = null
  if (parsedQr) {
    const held = qrForLogin.current
    const heldDevice = held != null && held.id === view.id && isDeviceVerificationUrl(held.url)
    if (!(heldDevice && !isDeviceVerificationUrl(parsedQr))) {
      qrForLogin.current = { id: view.id, url: parsedQr }
    }
  }
  const qrUrl =
    view.state === 'running' && qrForLogin.current?.id === view.id ? qrForLogin.current.url : null
  const status = qrUrl ? loginStatusLine(view.output) : null
  const shownLinks = qrUrl ? [qrUrl] : links
  const terminalQr = /[▀▄█]/.test(view.output)
  const showOutput = view.output.trim() && !qrUrl && (view.loginMode !== 'qrcode' || failed) && !terminalQr
  return (
    <div className="min-w-0 space-y-2 overflow-hidden">
      {note === 'feishu-user' ? (
        <p className="text-[12.5px] text-ink-2">
          {t(
            'teamShare.packsFeishuUserLogin',
            'The app is configured. Scan once more to sign in to your Feishu account.',
          )}
        </p>
      ) : null}
      {qrUrl ? (
        <div
          role="img"
          aria-label={t('teamShare.packsQrCaption', 'Sign-in QR code')}
          className="inline-flex rounded-md border border-border bg-paper p-2"
        >
          <QRCodeSVG value={qrUrl} size={200} level="M" bgColor="#ffffff" fgColor="#1a1a14" />
        </div>
      ) : null}
      {status ? <p className="truncate text-[12px] text-muted-foreground">{status}</p> : null}
      {code ? (
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-muted-foreground">
            {t('teamShare.packsDeviceCode', 'Code')}
          </span>
          <span className="rounded-[4px] border border-border bg-paper px-2 py-0.5 font-mono text-[15px] font-semibold tracking-wider text-foreground">
            {code}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              void navigator.clipboard
                .writeText(code)
                .then(() => toast.success(t('teamShare.packsDeviceCodeCopied', 'Code copied')))
                .catch(() => {})
            }}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>
      ) : null}
      {view.loginMode !== 'qrcode' && shownLinks.length ? (
        <ul className="min-w-0 space-y-1">
          {shownLinks.map((url) => (
            <li key={url} className="min-w-0">
              <button
                type="button"
                onClick={() => void openExternalUrl(url)}
                className="flex w-full min-w-0 items-center gap-1 overflow-hidden text-left font-mono text-[11.5px] text-ink-2 underline decoration-border underline-offset-2 hover:text-foreground"
              >
                <ExternalLink className="h-3 w-3 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{url}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {failed ? (
        <p className="text-[12.5px] text-destructive">
          {view.exitCode === null
            ? t('teamShare.packsLoginStopped', 'Sign-in stopped before it finished.')
            : t('teamShare.packsLoginFailed', 'Sign-in exited with code {{code}}.', { code: view.exitCode })}
        </p>
      ) : null}
      {terminalQr ? (
        <pre className="max-h-96 overflow-auto whitespace-pre rounded-lg border border-border-soft bg-paper px-2.5 py-2 font-mono text-[8px] leading-[8px] text-foreground">
          {view.output.trim()}
        </pre>
      ) : null}
      {showOutput ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-soft bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
          {view.output.trim()}
        </pre>
      ) : null}
    </div>
  )
}
