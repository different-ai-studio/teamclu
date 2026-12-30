import { EnvironmentPreview } from './EnvironmentPreview'
import { usePanelActive } from './use-panel-target'
import { useTranslation } from 'react-i18next'
import { Eye, Globe, Loader2, Rocket, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { deployDisabledReason, isDeployInFlight } from '@/lib/apps/app-list-helpers'
import { toast } from 'sonner'
import { useEffect, useState } from 'react'
import { resolveAppType } from '@/lib/apps/app-types'
import { getBackend } from '@/lib/backend/provider'
import { useDeployConfirmation } from './EnvironmentDeployConfirm'
import { useAppsStore } from '@/stores/apps-store'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { openAppAuth, openAppEnv, openAppPreview } from '@/lib/tabs/app-tabs'
import { AppDeploymentControl } from './AppDeploymentControl'
import type { AppRow } from '@/lib/backend/types'

/**
 * Deploy, preview and uninstall, in the app's control panel.
 *
 * Deploy does not run the pipeline here: it hands the job to the app's agent as
 * a chat message (see `requestAgentDeploy`). The agent checks the checkout and
 * uses `amuxd app deploy` to run preflight and publish.
 */
export function AppDeployActions({ app }: { app: AppRow }) {
  const { t } = useTranslation()
  const active = usePanelActive()
  const deploy = useDeployConfirmation(app)
  const { requesting } = deploy
  const [confirmingSetup, setConfirmingSetup] = useState(false)
  const [setupOpen, setSetupOpen] = useState(false)
  const [reviewed, setReviewed] = useState(false)

  const [preview, setPreview] = useState<string[] | 'manual' | null>()
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const showMigrations = !!app.copyDeploymentPending && resolveAppType(app.type).needsDatabase
  const canReview = !showMigrations || preview != null

  useEffect(() => {
    if (!setupOpen || !showMigrations) return
    let cancelled = false
    // Recheck target access on each open, even when the list cached a prior detail.
    const apps = getBackend().apps
    const read = app.appEnvironmentId ? apps.getApp(app.id, { appEnvironmentId: app.appEnvironmentId }) : apps.getApp(app.id)
    void read.then(
      (detail) => {
        if (cancelled) return
        // A static copy can become a data app before its first deployment.
        // An absent snapshot list does not mean that no migrations will run.
        if (!detail?.copyDeploymentPending || (app.appEnvironmentId &&
            (detail.id !== app.id || detail.teamId !== app.teamId || detail.appEnvironmentId !== app.appEnvironmentId ||
             detail.canManageDeployment !== true))) setPreview(null)
        else setPreview(detail.copyPendingMigrationNames ?? (detail.canManageDeployment ? 'manual' : null))
      },
      () => { if (!cancelled) setPreview(null) },
    )
    return () => { cancelled = true }
  }, [app.id, app.teamId, app.appEnvironmentId, setupOpen, showMigrations, previewAttempt])

  const confirmSetup = async () => {
    if (!reviewed || !canReview || confirmingSetup || requesting || !app.copyDeploymentPending ||
        (app.appEnvironmentId && app.canManageDeployment !== true)) return
    setConfirmingSetup(true)
    try {
      await useAppsStore.getState().confirmAppCopyDeployment(app.appEnvironmentId ? { appId: app.id, appEnvironmentId: app.appEnvironmentId } : app.id)
      setSetupOpen(false)
    } catch {
      if (active.current) toast.error(t('apps.copy.confirmSetupFailed'))
    } finally {
      setConfirmingSetup(false)
    }
  }

  const blocked = deployDisabledReason(app)
  const inFlight = isDeployInFlight(app)
  // Setup is not a publish. Confirmation refreshes the scoped detail via
  // confirmAppCopyDeployment, then a separate click must pass canDeploy.
  const actionDisabled = app.appEnvironmentId && app.copyDeploymentPending
    ? app.canManageDeployment !== true : deploy.disabled
  const deployDisabled = actionDisabled || requesting || inFlight || app.provisionStatus !== 'ready' || !!blocked
  const previewUrl = app.publicUrl ?? app.fcEndpoint
  const previewDisabled = !previewUrl || app.fcStatus !== 'live'

  const handleDeploy = () => {
    if (deployDisabled) return
    if (app.copyDeploymentPending) {
      setPreview(undefined)
      setReviewed(false)
      setSetupOpen(true)
      return
    }
    deploy.start()
  }

  const liveUrl = app.fcStatus === 'live' ? (app.publicUrl ?? app.fcEndpoint ?? null) : null

  return (
    <div className="space-y-2.5" data-testid="app-deploy-actions">
      <div className={app.appEnvironmentId ? "grid" : "grid grid-cols-2 gap-2"}>
        <Button
          type="button"
          size="sm"
          disabled={deployDisabled}
          onClick={handleDeploy}
          title={app.appEnvironmentId ? t('apps.confirmPinHint') : t('apps.deployViaAgentHint', '发一条消息让 AI 检查、提交并部署')}
          data-testid="app-deploy-actions-deploy"
          className="h-8 gap-1.5 rounded-[7px] text-[12.5px]"
        >
          {requesting || inFlight ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Rocket className="h-3.5 w-3.5" />
          )}
          {requesting || inFlight ? t('apps.deploying', '部署中…') : app.copyDeploymentPending ? t('apps.copy.setupTitle') : app.appEnvironmentId ? t('apps.publish', '发布') : t('apps.deploy', '部署')}
        </Button>
        {!app.appEnvironmentId && <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={previewDisabled}
          onClick={() => openAppPreview(app)}
          data-testid="app-deploy-actions-preview"
          className="h-8 gap-1.5 rounded-[7px] text-[12.5px]"
        >
          <Eye className="h-3.5 w-3.5" />
          {t('apps.preview', '预览')}
        </Button>}
      </div>

      {deploy.confirmation}
      {app.copyDeploymentPending && (
        <Dialog open={setupOpen} onOpenChange={setSetupOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('apps.copy.setupTitle')}</DialogTitle>
              <DialogDescription>{t('apps.copy.setup')}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" type="button" onClick={() => {
                setSetupOpen(false)
                openAppAuth(app, t('apps.auth.tabTitle'))
              }}>{t('apps.auth.tabTitle')}</Button>
              <Button variant="outline" type="button" onClick={() => {
                setSetupOpen(false)
                openAppEnv(app, t('apps.env.tabTitle'))
              }}>{t('apps.env.tabTitle')}</Button>
            </div>
            {showMigrations && (
              <section className="space-y-1.5 text-[12.5px]">
                <h3 className="font-semibold">{t('apps.copy.pendingMigrations')}</h3>
                {preview === undefined ? (
                  <p role="status">{t('common.loading')}</p>
                ) : preview === null ? (
                  <div className="flex items-center justify-between gap-2">
                    <p role="alert">{t('apps.copy.previewUnavailable')}</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => {
                      setPreview(undefined)
                      setPreviewAttempt((value) => value + 1)
                    }}>{t('apps.copy.retry')}</Button>
                  </div>
                ) : preview === 'manual' ? (
                  <p>{t('apps.copy.reviewRepo')}</p>
                ) : preview.length === 0 ? (
                  <p>{t('apps.copy.noPendingMigrations')}</p>
                ) : (
                  <ul className="max-h-32 space-y-1 overflow-y-auto break-all font-mono text-[11.5px]">
                    {preview.map((filename) => <li key={filename}>{filename}</li>)}
                  </ul>
                )}
                {Array.isArray(preview) && <p className="text-muted-foreground">{t('apps.copy.snapshotNote')}</p>}
              </section>
            )}
            <label className="flex items-start gap-2 text-[13px]">
              <input type="checkbox" className="mt-0.5" disabled={!canReview} checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} />
              {t('apps.copy.setupConfirm')}
            </label>
            <DialogFooter>
              <Button type="button" disabled={!reviewed || !canReview || confirmingSetup || requesting} onClick={() => void confirmSetup()}>
                {t('apps.copy.setupConfirmButton')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {!app.appEnvironmentId && <p className="flex items-center gap-1.5 text-[11.5px] leading-snug text-muted-foreground">
        <Sparkles className="h-3 w-3 shrink-0 text-faint" />
        {t('apps.deployViaAgentHint', '发一条消息让 AI 检查、提交并部署')}
      </p>}

      {blocked && !['uninstalling', 'uninstall_failed'].includes(app.fcStatus ?? '') && (
        <p className="text-[11.5px] leading-snug text-faint">
          {t(blocked, '第三方登录尚未支持部署')}
        </p>
      )}

      {/* Scoped history is readable even before the first successful deployment. */}
      {(app.appEnvironmentId || (app.fcStatus && app.fcStatus !== 'not_deployed')) && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-border-soft pt-2.5">
          {liveUrl && (
            <a
              href={liveUrl}
              onClick={(event) => {
                event.preventDefault()
                openAppPreview(app)
              }}
              title={liveUrl}
              className="flex min-w-0 flex-1 basis-[140px] items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
              data-testid="app-deploy-actions-live-url"
            >
              <Globe className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="min-w-0 truncate font-mono text-[11.5px]">
                {liveUrl.replace(/^https?:\/\//, '')}
              </span>
            </a>
          )}
          {app.appEnvironmentId && <EnvironmentPreview app={app} />}
          <AppDeploymentControl key={app.appEnvironmentId ?? app.id} app={app} compact disabled={requesting || inFlight} />
        </div>
      )}
    </div>
  )
}
