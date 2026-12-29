import { panelTarget } from '@/lib/apps/environment-request'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { AppCopyJob, AppCopyTarget, AppRow } from '@/lib/backend/types'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import { useAppsStore } from '@/stores/apps-store'

const copyErrors: Record<string, string> = {
  app_copy_not_authorized: 'apps.copy.error.permission',
  app_copy_unavailable: 'apps.copy.error.unavailable',
  app_copy_source_unavailable: 'apps.copy.error.unavailable',
  app_copy_source_reader_unavailable: 'apps.copy.error.unavailable',
  app_copy_worker_unavailable: 'apps.copy.error.unavailable',
  app_copy_unmanaged_source: 'apps.copy.error.unsupported',
  app_copy_name_conflict: 'apps.copy.error.conflict',
  app_copy_sensitive_content: 'apps.copy.error.sensitive',
  app_copy_unsupported_git_object: 'apps.copy.error.unsupported',
  app_copy_schema_unsupported: 'apps.copy.error.unsupported',
  app_copy_migration_mismatch: 'apps.copy.error.baseline',
  app_copy_pending_database_mode: 'apps.copy.error.baseline',
}

const copyStatus: Record<AppCopyJob['status'], string> = {
  queued: 'apps.copy.status.queued',
  running: 'apps.copy.status.running',
  cleanup_pending: 'apps.copy.status.cleanup_pending',
  failed: 'apps.copy.status.failed',
  succeeded: 'apps.copy.status.succeeded',
}

const copyStage: Record<AppCopyJob['stage'], string> = {
  queued: 'apps.copy.stage.queued',
  snapshot_pinned: 'apps.copy.stage.snapshot_pinned',
  snapshot_validated: 'apps.copy.stage.snapshot_validated',
  git_ready: 'apps.copy.stage.git_ready',
  schema_ready: 'apps.copy.stage.schema_ready',
  verified: 'apps.copy.stage.verified',
  cleanup: 'apps.copy.stage.cleanup',
  complete: 'apps.copy.stage.complete',
}

const permissionError = 'apps.copy.error.permission'
const genericError = 'apps.copy.error.generic'

function errorKey(error: unknown) {
  if (!(error instanceof CloudApiError)) return genericError
  if (error.status === 401 || error.status === 403 || error.status === 404) return permissionError
  return copyErrors[error.code] ?? genericError
}

export function AppCopyDialog({ app, open, onOpenChange }: {
  app: AppRow
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const formId = React.useId()
  const [teams, setTeams] = React.useState<AppCopyTarget[]>([])
  const [cursor, setCursor] = React.useState<string | null>(null)
  const [teamId, setTeamId] = React.useState('')
  const [name, setName] = React.useState(() => t('apps.copy.defaultName', '{{name}} copy', { name: app.name }).slice(0, 120))
  const [confirmed, setConfirmed] = React.useState(false)
  const [job, setJob] = React.useState<AppCopyJob | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [refresh, setRefresh] = React.useState(0)
  const request = React.useRef<{ fingerprint: string; key: string } | null>(null)
  const action = React.useRef(false)
  const targetGeneration = React.useRef(0)
  const hasJob = job !== null

  React.useEffect(() => {
    if (!open || hasJob) return
    let cancelled = false
    const generation = targetGeneration.current
    setLoading(true)
    setError(null)
    void useAppsStore.getState().listAppCopyTargets(app.id).then(
      (page) => {
        if (cancelled) return
        setTeams(page.items)
        setCursor(page.nextCursor)
      },
      (failure: unknown) => {
        if (cancelled) return
        setTeams([])
        setCursor(null)
        setError(errorKey(failure))
      },
    ).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true; targetGeneration.current = generation + 1 }
  }, [app.id, open, refresh, hasJob])

  React.useEffect(() => {
    if (!open && hasJob) setError(null)
  }, [open, hasJob])

  React.useEffect(() => {
    if (!open || !job || error || job.status === 'failed' || job.status === 'succeeded') return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void useAppsStore.getState().getAppCopy(panelTarget(app), job.id).then(
        (next) => { if (!cancelled) setJob(next) },
        (failure: unknown) => { if (!cancelled) setError(errorKey(failure)) },
      )
    }, 2000)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [app, error, job, open])

  const startAnother = () => {
    request.current = null
    setConfirmed(false)
    setTeamId('')
    setTeams([])
    setCursor(null)
    setError(null)
    setLoading(true)
    setJob(null)
  }

  const start = async () => {
    if (action.current || busy || !teams.some((team) => team.id === teamId) || !name.trim() || !confirmed) return
    const input = { targetTeamId: teamId, name: name.trim(), sharedContentConfirmed: true as const }
    const fingerprint = JSON.stringify([panelTarget(app), input])
    if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, key: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('') }
    action.current = true
    setBusy(true)
    setError(null)
    try {
      setJob(await useAppsStore.getState().startAppCopy(panelTarget(app), input, request.current.key))
    } catch (failure) {
      setError(errorKey(failure))
    } finally {
      action.current = false
      setBusy(false)
    }
  }

  const loadMore = async () => {
    if (loading || !cursor) return
    const generation = targetGeneration.current
    setLoading(true)
    setError(null)
    try {
      const page = await useAppsStore.getState().listAppCopyTargets(app.id, cursor)
      if (targetGeneration.current !== generation) return
      setTeams((existing) => [...existing, ...page.items.filter((item) => !existing.some((team) => team.id === item.id))])
      setCursor(page.nextCursor)
    } catch (failure) {
      if (targetGeneration.current === generation) setError(errorKey(failure))
    } finally {
      if (targetGeneration.current === generation) setLoading(false)
    }
  }

  const openTarget = async (targetAppId: string) => {
    if (action.current) return
    action.current = true
    setBusy(true)
    setError(null)
    try {
      await useAppsStore.getState().openAppCopy(teamId, targetAppId)
      onOpenChange(false)
    } catch (failure) {
      setError(errorKey(failure))
    } finally {
      action.current = false
      setBusy(false)
    }
  }

  const targetAppId = job?.status === 'succeeded' ? job.targetAppId : undefined

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('apps.copy.title')}</DialogTitle>
          <DialogDescription>{t('apps.copy.scope')}</DialogDescription>
        </DialogHeader>
        {!job && (
          <form id={formId} className="space-y-3" onSubmit={(event) => {
            event.preventDefault()
            void start()
          }}>
            <label className="grid gap-1.5 text-[13px]">
              {t('apps.copy.team')}
              <select className="h-9 w-full rounded-md border border-border bg-paper px-2.5 text-foreground"
                value={teamId} disabled={busy || (loading && teams.length === 0)}
                onChange={(event) => setTeamId(event.target.value)}>
                <option value="">{t('apps.copy.selectTeam')}</option>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </select>
            </label>
            {loading && <p role="status" className="text-[12px] text-muted-foreground">{t('common.loading')}</p>}
            {!loading && teams.length === 0 && !error && (
              <p className="text-[12px] text-muted-foreground">{t('apps.copy.noTeams')}</p>
            )}
            {cursor && <Button variant="outline" type="button" size="sm" disabled={loading || busy} onClick={() => void loadMore()}>{t('apps.copy.more')}</Button>}
            <label className="grid gap-1.5 text-[13px]">
              {t('apps.copy.name')}
              <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} disabled={busy} />
            </label>
            <label className="flex items-start gap-2 text-[12px]">
              <input className="mt-0.5" type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
              {t('apps.copy.confirm')}
            </label>
          </form>
        )}
        {job && (
          <div className="space-y-2 text-[13px]">
            <p role="status">{t(copyStatus[job.status])}</p>
            {job.source && job.source.appEnvironmentId === app.appEnvironmentId && (
              <div className="space-y-1 break-all font-mono text-[11px] text-muted-foreground">
                <p>{t('apps.environments.branchCommit')} · {job.source.branch} · {job.source.sha}</p>
                <p>{t('apps.environments.servingCommit')} · {job.source.servingSha ?? t('apps.environments.notServing')}</p>
              </div>
            )}
            {job.status === 'running' && <p className="text-muted-foreground">{t(copyStage[job.stage])}</p>}
            {job.status === 'succeeded' && <p>{t('apps.copy.setup')}</p>}
            {job.status === 'failed' && job.errorCode && (
              <p>{t(copyErrors[job.errorCode] ?? genericError)}</p>
            )}
          </div>
        )}
        {error && <p role="alert" className="text-[13px] text-destructive">{t(error)}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('common.close')}</Button>
          {!job && (
            <>
              {error && teams.length === 0 && (
                <Button type="button" variant="outline" onClick={() => setRefresh((value) => value + 1)}>{t('apps.copy.retry')}</Button>
              )}
              <Button type="submit" form={formId} disabled={!teams.some((team) => team.id === teamId) || !name.trim() || !confirmed || busy}>
                {t('apps.copy.submit')}
              </Button>
            </>
          )}
          {job && error && (job.status === 'queued' || job.status === 'running' || job.status === 'cleanup_pending') && error !== permissionError && (
            <Button type="button" variant="outline" onClick={() => setError(null)}>{t('apps.copy.retry')}</Button>
          )}
          {job?.status === 'failed' && (
            <Button type="button" onClick={() => { request.current = null; setConfirmed(false); setJob(null) }}>{t('apps.copy.retry')}</Button>
          )}
          {job?.status === 'succeeded' && (
            <Button type="button" variant="outline" disabled={busy} onClick={startAnother}>{t('apps.copy.again')}</Button>
          )}
          {targetAppId && (
            <Button type="button" disabled={busy} onClick={() => void openTarget(targetAppId)}>{t('apps.copy.open')}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
