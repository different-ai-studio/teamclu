import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { requestAgentDeploy } from '@/lib/apps/app-deploy-prompt'
import { useAppDeployRequestPending } from '@/lib/apps/app-deploy-request-state'
import { readDeployTarget, type ConfirmedDeploy } from '@/lib/apps/app-deploy-target'
import type { AppRow } from '@/lib/backend/types'
import { useSessionSelectionStore } from '@/stores/session-selection-store'
import { appsCacheKey } from '@/stores/apps-store'
import { environmentKey, useAppEnvironmentStore } from '@/stores/app-environment-store'

/** One confirmation flow for publish, config changes and reinstall. Never navigate
 * to a different session on the user's behalf for a scoped deployment. */
export function useDeployConfirmation(app: AppRow) {
  const { t } = useTranslation()
  const sessionId = useSessionSelectionStore(s => s.activeSessionId)
  const { id, teamId, appEnvironmentId } = app
  const requesting = useAppDeployRequestPending(id, appEnvironmentId, sessionId)
  const scope = appEnvironmentId && environmentKey({ accountKey: appsCacheKey(teamId), teamId, appId: id })
  const entry = useAppEnvironmentStore(s => scope ? s.entries[scope] : undefined)
  const choice = entry?.page?.items.find(item => item.appEnvironmentId === appEnvironmentId)
  const pending = useRef<symbol | null>(null)
  const [dialog, setDialog] = useState<ConfirmedDeploy | 'loading' | null>(null)
  useLayoutEffect(() => {
    setDialog(null)
    return () => { pending.current = null }
  }, [id, teamId, appEnvironmentId, sessionId, entry])

  const start = () => {
    if (requesting || dialog) return
    if (!appEnvironmentId) {
      if (app.environmentMode === 'legacy') void requestAgentDeploy(app)
      return
    }
    if (!sessionId) {
      toast.error(t('apps.deployNoSession'))
      return
    }
    const request = Symbol()
    pending.current = request
    const owner = () => scope === environmentKey({ accountKey: appsCacheKey(teamId), teamId, appId: id })
    const current = () => request === pending.current &&
      sessionId === useSessionSelectionStore.getState().activeSessionId &&
      owner() &&
      (!scope || entry === useAppEnvironmentStore.getState().entries[scope])
    setDialog('loading')
    void readDeployTarget(app).then(({ snapshot }) => {
      if (!current()) return
      const refresh = () => {
        if (current()) useAppEnvironmentStore.getState().refreshObserved({ accountKey: appsCacheKey(teamId), teamId, appId: id })
      }
      setDialog({ ...snapshot, sessionId, current, owner, refresh })
    }).catch(() => {
      if (current()) {
        setDialog(null)
        toast.error(t('apps.deployTargetUnavailable'))
      }
    })
  }
  const cancel = () => {
    pending.current = null
    setDialog(null)
  }
  const confirm = () => {
    if (!dialog || dialog === 'loading' || !dialog.current() || requesting) return
    setDialog(null)
    void requestAgentDeploy(app, dialog)
  }
  const label = appEnvironmentId ? t('apps.publishTo', '发布到 {{name}}', { name: choice?.name ?? t('apps.selectedEnvironment') }) : null
  return {
    requesting, start, label,
    disabled: appEnvironmentId ? app.canManageDeployment !== true || choice?.branch === null : app.environmentMode !== 'legacy',
    confirmation: dialog && <EnvironmentDeployConfirm target={dialog} cancel={cancel} confirm={confirm} />,
  }
}

function EnvironmentDeployConfirm({ target, cancel, confirm }: {
  target: ConfirmedDeploy | 'loading'
  cancel: () => void
  confirm: () => void
}) {
  const { t } = useTranslation()
  const pin = target === 'loading' ? null : target
  return <Dialog open onOpenChange={open => { if (!open) cancel() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{pin ? <>{t('apps.publishTo', '发布到 {{name}}', { name: pin.name })}
          {pin.formal && <span className="ml-2 rounded-[4px] border px-1 text-[11px]">{t('apps.formalTarget', '正式')}</span>}</> : t('common.loading')}</DialogTitle>
        <DialogDescription>{t('apps.confirmPinHint')}</DialogDescription>
      </DialogHeader>
      {pin && <div className="space-y-1 break-all font-mono text-[12px]">
        <p>{pin.name} · {pin.branch} · {pin.commitSha.slice(0, 10)}</p>
        <p>{pin.url ?? t('apps.noDeployUrl')}</p>
      </div>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={cancel}>{t('common.cancel', '取消')}</Button>
        {pin && <Button type="button" data-testid="environment-deploy-confirm" onClick={confirm}>
          {t('apps.publishTo', '发布到 {{name}}', { name: pin.name })}
        </Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
