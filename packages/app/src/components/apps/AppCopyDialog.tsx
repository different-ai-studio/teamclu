import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { AppCopyJob, AppCopyTarget, AppRow } from '@/lib/backend/types'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import { useAppsStore } from '@/stores/apps-store'

const copyErrors: Record<string, string> = {
  app_copy_not_authorized: 'permission',
  app_copy_unavailable: 'unavailable',
  app_copy_source_unavailable: 'unavailable',
  app_copy_source_reader_unavailable: 'unavailable',
  app_copy_worker_unavailable: 'unavailable',
  app_copy_unmanaged_source: 'unsupported',
  app_copy_name_conflict: 'conflict',
  app_copy_sensitive_content: 'sensitive',
  app_copy_unsupported_git_object: 'unsupported',
  app_copy_schema_unsupported: 'unsupported',
  app_copy_migration_mismatch: 'baseline',
  app_copy_pending_database_mode: 'baseline',
}

function errorKey(error: unknown) {
  if (!(error instanceof CloudApiError)) return 'generic'
  if (error.status === 401 || error.status === 403 || error.status === 404) return 'permission'
  return copyErrors[error.code] ?? 'generic'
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
  const [name, setName] = React.useState(() => t('apps.copy.defaultName', { name: app.name }).slice(0, 120))
  const [confirmed, setConfirmed] = React.useState(false)
  const [job, setJob] = React.useState<AppCopyJob | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [refresh, setRefresh] = React.useState(0)
  const request = React.useRef<{ fingerprint: string; key: string } | null>(null)
  const action = React.useRef(false)
  const hasJob = job !== null

  React.useEffect(() => {
    if (!open || hasJob) return
    let cancelled = false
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
    return () => { cancelled = true }
  }, [app.id, open, refresh, hasJob])

  React.useEffect(() => {
    if (!open || !job || error || job.status === 'failed' || job.status === 'succeeded') return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void useAppsStore.getState().getAppCopy(app.id, job.id).then(
        (next) => { if (!cancelled) setJob(next) },
        (failure: unknown) => { if (!cancelled) setError(errorKey(failure)) },
      )
    }, 2000)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [app.id, error, job, open])

  const start = async () => {
    if (action.current || busy || !teamId || !name.trim() || !confirmed) return
    const input = { targetTeamId: teamId, name: name.trim(), sharedContentConfirmed: true as const }
    const fingerprint = JSON.stringify(input)
    if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, key: crypto.randomUUID() }
    action.current = true
    setBusy(true)
    setError(null)
    try {
      setJob(await useAppsStore.getState().startAppCopy(app.id, input, request.current.key))
    } catch (failure) {
      setError(errorKey(failure))
    } finally {
      action.current = false
      setBusy(false)
    }
  }

  const loadMore = async () => {
    if (loading || !cursor) return
    setLoading(true)
    setError(null)
    try {
      const page = await useAppsStore.getState().listAppCopyTargets(app.id, cursor)
      setTeams((existing) => [...existing, ...page.items.filter((item) => !existing.some((team) => team.id === item.id))])
      setCursor(page.nextCursor)
    } catch (failure) {
      setError(errorKey(failure))
    } finally {
      setLoading(false)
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
            <p role="status">{t(`apps.copy.status.${job.status}`)}</p>
            {job.status === 'running' && <p className="text-muted-foreground">{t(`apps.copy.stage.${job.stage}`)}</p>}
            {job.status === 'succeeded' && <p>{t('apps.copy.setup')}</p>}
            {job.status === 'failed' && job.errorCode && (
              <p>{t(`apps.copy.error.${copyErrors[job.errorCode] ?? 'generic'}`)}</p>
            )}
          </div>
        )}
        {error && <p role="alert" className="text-[13px] text-destructive">{t(`apps.copy.error.${error}`)}</p>}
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
          {job && error && (job.status === 'queued' || job.status === 'running' || job.status === 'cleanup_pending') && error !== 'permission' && (
            <Button type="button" variant="outline" onClick={() => setError(null)}>{t('apps.copy.retry')}</Button>
          )}
          {job?.status === 'failed' && (
            <Button type="button" onClick={() => { request.current = null; setConfirmed(false); setJob(null) }}>{t('apps.copy.retry')}</Button>
          )}
          {targetAppId && (
            <Button type="button" disabled={busy} onClick={() => void openTarget(targetAppId)}>{t('apps.copy.open')}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
