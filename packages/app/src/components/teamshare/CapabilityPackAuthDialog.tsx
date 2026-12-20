import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { LogIn, QrCode } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  isInteractiveLoginMode,
  type CapabilityPack,
  type CapabilityPackConnector,
} from '@/lib/backend/cloud-api/capability-packs'
import { probeManagedConnector, type ConnectorProbe } from '@/lib/daemon/capability-connectors'
import { authStartConnector, connectorsNeedingAuth } from '@/lib/capability-packs/auth-prompt'
import { useTeamShareBrowserStore } from '@/stores/team-share-browser'
import { EMPTY_PROBES, useCapabilityPackAuthStore } from '@/stores/capability-pack-auth'
import { useUIStore } from '@/stores/ui'
import { confirmLoginLabel, connectorLoginHint, LoginOutput, loginCopy, useConnectorLogin } from './capability-pack-login'

function ConnectorAuthSession({
  connector,
  autoStart,
  onOpenKeyVault,
  onCheck,
  onFinished,
  onCancelReady,
}: {
  connector: CapabilityPackConnector
  autoStart: boolean
  onOpenKeyVault: () => void
  onCheck: () => void
  onFinished: () => void
  onCancelReady: (cancel: (() => Promise<void>) | null) => void
}) {
  const { t } = useTranslation()
  const { start, cancel, confirm, view, running, note, awaitingScan } = useConnectorLogin(connector, onFinished)
  const copy = loginCopy(connector.loginMode)
  const hint = connectorLoginHint(connector)
  const interactive = isInteractiveLoginMode(connector.loginMode)
  const startRef = React.useRef(start)
  const cancelRef = React.useRef(cancel)
  startRef.current = start
  cancelRef.current = cancel

  React.useEffect(() => {
    onCancelReady(cancel)
    return () => onCancelReady(null)
  }, [cancel, onCancelReady])

  React.useEffect(() => {
    if (!autoStart || !interactive) return
    void startRef.current()
  }, [autoStart, interactive, connector.key])

  return (
    <div className="min-w-0 space-y-3 overflow-hidden">
      <p className="text-[12.5px] text-muted-foreground">{t(hint.key, hint.fallback)}</p>
      <div className="flex flex-wrap gap-2">
        {interactive && !autoStart ? (
          <Button type="button" size="sm" onClick={() => void start()} disabled={running}>
            {connector.loginMode === 'qrcode' ? (
              <QrCode className="mr-1.5 h-3.5 w-3.5" />
            ) : (
              <LogIn className="mr-1.5 h-3.5 w-3.5" />
            )}
            {running
              ? t('teamShare.packsLoginWaiting', 'Waiting for sign-in…')
              : t(copy.action.key, copy.action.fallback)}
          </Button>
        ) : null}
        {interactive && autoStart && running ? (
          <span className="text-[12.5px] text-ink-2">{t('teamShare.packsLoginWaiting', 'Waiting for sign-in…')}</span>
        ) : null}
        {interactive && autoStart && !running && view?.state === 'exited' ? (
          <Button type="button" variant="outline" size="sm" onClick={() => void start()}>
            {t(copy.action.key, copy.action.fallback)}
          </Button>
        ) : null}
        {connector.loginMode === 'token' ? (
          <>
            <Button type="button" size="sm" onClick={onOpenKeyVault}>
              {t('teamShare.packsOpenKeyVault', 'Open the key vault')}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={onCheck}>
              {t(copy.action.key, copy.action.fallback)}
            </Button>
          </>
        ) : null}
        {awaitingScan ? (
          <Button type="button" size="sm" onClick={() => void confirm()} disabled={running}>
            {t(
              confirmLoginLabel(awaitingScan, view?.output ?? '').key,
              confirmLoginLabel(awaitingScan, view?.output ?? '').fallback,
            )}
          </Button>
        ) : null}
        {running ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => void cancel()}>
            {t('common.cancel', 'Cancel')}
          </Button>
        ) : null}
      </div>
      {view?.qrPngBase64 && view.exitCode !== null && view.exitCode !== 0 ? null : view?.qrPngBase64 ? (
        <img
          alt={t('teamShare.packsQrCaption', 'Sign-in QR code')}
          src={`data:image/png;base64,${view.qrPngBase64}`}
          className="h-40 w-40 rounded-md border border-border bg-paper"
        />
      ) : null}
      {view ? <LoginOutput view={view} note={note} /> : null}
    </div>
  )
}

export function CapabilityPackAuthDialog({
  open,
  pack,
  probes,
  onClose,
  onOpenKeyVault,
  onCheck,
  onLoginFinished,
}: {
  open: boolean
  pack: CapabilityPack | null
  probes: Readonly<Record<string, ConnectorProbe | undefined>>
  onClose: () => void
  onOpenKeyVault: () => void
  onCheck?: (connector: CapabilityPackConnector) => void
  onLoginFinished?: (connector: CapabilityPackConnector) => void
}) {
  const { t } = useTranslation()
  const needing = pack ? connectorsNeedingAuth(pack, probes) : []
  const [pickedKey, setPickedKey] = React.useState<string | null>(null)
  const cancelRef = React.useRef<(() => Promise<void>) | null>(null)

  React.useEffect(() => {
    if (!open) setPickedKey(null)
  }, [open])

  const picked = pickedKey ? needing.find((connector) => connector.key === pickedKey) ?? null : null
  const active = picked ?? (needing.length === 1 ? needing[0] : null)
  const autoStart =
    active != null &&
    isInteractiveLoginMode(active.loginMode) &&
    (picked != null || authStartConnector(needing)?.key === active.key)

  const requestClose = React.useCallback(() => {
    void cancelRef.current?.()
    onClose()
  }, [onClose])

  const onCancelReady = React.useCallback((cancel: (() => Promise<void>) | null) => {
    cancelRef.current = cancel
  }, [])

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t('teamShare.packsAuthorizeTitle', 'Authorize {{name}}', { name: pack?.displayName ?? '' })}
          </DialogTitle>
          {needing.length > 1 && !active ? (
            <DialogDescription>
              {t(
                'teamShare.packsAuthorizePick',
                'This pack has more than one connector to sign in. Pick one to start.',
              )}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        {needing.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            {t('teamShare.packsAuthorizeReady', 'This pack is already signed in on this machine.')}
          </p>
        ) : active ? (
          <ConnectorAuthSession
            key={active.key}
            connector={active}
            autoStart={autoStart}
            onOpenKeyVault={onOpenKeyVault}
            onCheck={() => onCheck?.(active)}
            onFinished={() => onLoginFinished?.(active)}
            onCancelReady={onCancelReady}
          />
        ) : (
          <div className="flex flex-col items-start gap-2">
            {needing.map((connector) => (
              <Button
                key={connector.key}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPickedKey(connector.key)}
              >
                {t('teamShare.packsAuthorizeConnector', 'Authorize {{bin}}', { bin: connector.detectBin })}
              </Button>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** The one panel both the pack list and the pack detail open. */
export function CapabilityPackAuthDialogHost() {
  const slug = useCapabilityPackAuthStore((s) => s.slug)
  const close = useCapabilityPackAuthStore((s) => s.close)
  const noteProbes = useCapabilityPackAuthStore((s) => s.noteProbes)
  const probes = useCapabilityPackAuthStore((s) => (slug ? s.probesByPack[slug] ?? EMPTY_PROBES : EMPTY_PROBES))
  const pack = useTeamShareBrowserStore((s) =>
    slug ? s.packs.items.find((item) => item.slug === slug) ?? null : null,
  )
  const setFilter = useUIStore((s) => s.setSidebarFilter)
  const loadSection = useTeamShareBrowserStore((s) => s.loadSection)

  const record = React.useCallback(
    async (connector: CapabilityPackConnector) => {
      if (!slug) return
      let probe
      try {
        probe = await probeManagedConnector(connector)
      } catch {
        return
      }
      const current = useCapabilityPackAuthStore.getState().probesByPack[slug] ?? {}
      const next = { ...current, [connector.key]: probe }
      noteProbes(slug, next)
      const currentPack = useTeamShareBrowserStore.getState().packs.items.find((item) => item.slug === slug)
      if (currentPack && connectorsNeedingAuth(currentPack, next).length === 0) close()
    },
    [close, noteProbes, slug],
  )

  return (
    <CapabilityPackAuthDialog
      open={slug !== null && pack !== null}
      pack={pack}
      probes={probes}
      onClose={close}
      onOpenKeyVault={() => {
        close()
        setFilter({ kind: 'teamShare', section: 'env' })
        void loadSection('env', { force: true, coalesce: true })
      }}
      onCheck={(connector) => {
        void record(connector)
      }}
      onLoginFinished={(connector) => {
        void record(connector)
      }}
    />
  )
}
