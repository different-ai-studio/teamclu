import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, ExternalLink } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import type { CapabilityPackConnector, CapabilityPackLoginMode } from '@/lib/backend/cloud-api/capability-packs'
import {
  cancelManagedConnectorLogin,
  readManagedConnectorLogin,
  startManagedConnectorLogin,
  type ConnectorLogin,
} from '@/lib/daemon/capability-connectors'
import { extractDeviceCode, extractLoginLinks } from '@/lib/capability-packs/login'
import { openExternalUrl } from '@/lib/utils'

const LOGIN_POLL_MS = 1000
const LOGIN_WATCH_MS = 5 * 60 * 1000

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
          fallback: 'Open the link and enter the code shown below. The credential stays in the CLI’s own file.',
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

/**
 * One login run on the local daemon. The process is killed when the card
 * unmounts or the user cancels: a browser login holds a local callback port,
 * so a forgotten one makes the next attempt fail.
 */
export function useConnectorLogin(connector: CapabilityPackConnector, onFinished: () => void) {
  const [view, setView] = React.useState<ConnectorLogin | null>(null)
  const [starting, setStarting] = React.useState(false)
  const runningId = React.useRef<string | null>(null)
  const alive = React.useRef(true)
  const onFinishedRef = React.useRef(onFinished)
  onFinishedRef.current = onFinished

  React.useEffect(
    () => () => {
      alive.current = false
      const id = runningId.current
      runningId.current = null
      if (id) void cancelManagedConnectorLogin(id).catch(() => {})
    },
    [],
  )

  const start = React.useCallback(async () => {
    const previous = runningId.current
    runningId.current = null
    if (previous) await cancelManagedConnectorLogin(previous).catch(() => {})
    setStarting(true)
    setView(null)
    let id: string
    try {
      id = await startManagedConnectorLogin(connector)
    } catch (err) {
      setStarting(false)
      if (alive.current) toast.error(err instanceof Error ? err.message : String(err))
      return
    }
    if (!alive.current) {
      await cancelManagedConnectorLogin(id).catch(() => {})
      return
    }
    runningId.current = id
    const startedAt = Date.now()
    let last: ConnectorLogin | null = null
    try {
      while (runningId.current === id && Date.now() - startedAt < LOGIN_WATCH_MS) {
        const next = await readManagedConnectorLogin(id)
        if (runningId.current !== id) return
        last = next
        setStarting(false)
        setView(next)
        if (next.state === 'exited') break
        await new Promise((resolve) => setTimeout(resolve, LOGIN_POLL_MS))
      }
    } catch (err) {
      if (runningId.current === id && alive.current) toast.error(err instanceof Error ? err.message : String(err))
    }
    if (runningId.current !== id) return
    runningId.current = null
    setStarting(false)
    if (last?.state !== 'exited') {
      await cancelManagedConnectorLogin(id).catch(() => {})
      setView(null)
    } else if (last.exitCode === 0) {
      setView(null)
    }
    onFinishedRef.current()
  }, [connector])

  const cancel = React.useCallback(async () => {
    const id = runningId.current
    runningId.current = null
    setStarting(false)
    setView(null)
    if (id) await cancelManagedConnectorLogin(id).catch(() => {})
  }, [])

  const running = starting || view?.state === 'running'
  return { view, running, start, cancel }
}

export function LoginOutput({ view }: { view: ConnectorLogin }) {
  const { t } = useTranslation()
  const links = extractLoginLinks(view.output)
  const code = view.loginMode === 'device_code' ? extractDeviceCode(view.output) : null
  const failed = view.state === 'exited' && view.exitCode !== 0
  const showOutput = view.output.trim() && (view.loginMode !== 'qrcode' || failed)
  return (
    <div className="space-y-2">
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
      {view.loginMode !== 'qrcode' && links.length ? (
        <ul className="space-y-1">
          {links.map((url) => (
            <li key={url} className="min-w-0">
              <button
                type="button"
                onClick={() => void openExternalUrl(url)}
                className="flex max-w-full items-center gap-1 text-left font-mono text-[11.5px] text-ink-2 underline decoration-border underline-offset-2 hover:text-foreground"
              >
                <ExternalLink className="h-3 w-3 shrink-0" />
                <span className="truncate">{url}</span>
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
      {showOutput ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-soft bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
          {view.output.trim()}
        </pre>
      ) : null}
    </div>
  )
}
