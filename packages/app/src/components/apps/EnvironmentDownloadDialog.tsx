import * as React from 'react'
import { GitBranch } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { isSelectable, resolveSelection } from '@/lib/apps/environment-selection'
import type { EnvironmentPage } from '@/lib/apps/environment-target'
import { getBackend } from '@/lib/backend/provider'
import type { AppSummary } from '@/lib/backend/types'
import { appsCacheKey, useAppsStore } from '@/stores/apps-store'

function choices(page: EnvironmentPage) {
  return page.items.filter(item => isSelectable(item) && item.branch?.trim())
}

export function EnvironmentDownloadDialog({ app, onClose, onDownloaded }: {
  app: AppSummary
  onClose: () => void
  onDownloaded?: () => void
}) {
  const { t } = useTranslation()
  const [page, setPage] = React.useState<EnvironmentPage>()
  const [selected, setSelected] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [account] = React.useState(() => appsCacheKey(app.teamId))
  const active = React.useRef(false)
  const options = page ? choices(page) : []
  const choice = options.find(item => item.appEnvironmentId === selected)

  React.useEffect(() => {
    let cancelled = false
    active.current = true
    getBackend().apps.listAppEnvironments(app.id).then(result => {
      if (cancelled || appsCacheKey(app.teamId) !== account) return
      setPage(result)
      const id = resolveSelection('work', null, result)
      if (id && choices(result).some(item => item.appEnvironmentId === id)) setSelected(id)
    }).catch(() => { if (!cancelled) setError('loadFailed') })
    return () => { cancelled = true; active.current = false }
  }, [account, app.id, app.teamId])

  async function confirm() {
    if (!choice?.branch || busy) return
    setBusy(true)
    setError('')
    try {
      const apps = getBackend().apps
      const appEnvironmentId = choice.appEnvironmentId
      const [row, latest] = await Promise.all([
        apps.getApp(app.id, { appEnvironmentId, includeOriginSecurity: false }),
        apps.listAppEnvironments(app.id),
      ])
      if (!active.current || appsCacheKey(app.teamId) !== account) return
      const binding = choices(latest).find(item => item.appEnvironmentId === appEnvironmentId)
      if (!row || row.id !== app.id || row.teamId !== app.teamId || row.environmentMode !== 'multi' ||
          row.appEnvironmentId !== appEnvironmentId || !binding || binding.branch !== choice.branch ||
          binding.bindingRevision !== choice.bindingRevision) {
        setPage(latest)
        setSelected('')
        setError('changed')
        return
      }
      await useAppsStore.getState().download(row, choice.branch)
      if (!active.current || appsCacheKey(app.teamId) !== account) return
      if (!useAppsStore.getState().localAppIds?.includes(app.id)) {
        setError('failed')
        return
      }
      onClose()
      onDownloaded?.()
    } catch {
      setError('failed')
    } finally {
      if (active.current) setBusy(false)
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{t('apps.branchDownload.title', { name: app.name })}</DialogTitle>
        <DialogDescription>{t('apps.branchDownload.hint')}</DialogDescription>
      </DialogHeader>
      {options.length > 0 ? <fieldset disabled={busy} className="divide-y divide-border-soft overflow-hidden rounded-[12px] border border-border">
        {options.map(item => <label key={item.appEnvironmentId} className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-panel">
          <input type="radio" name="download-environment" checked={selected === item.appEnvironmentId}
            onChange={() => { setSelected(item.appEnvironmentId); setError('') }} className="accent-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-semibold" title={item.name}>{item.name}</span>
            <span className="flex items-center gap-1 font-mono text-[12px] text-muted-foreground">
              <GitBranch className="size-3 shrink-0" /><span className="truncate" title={item.branch ?? ''}>{item.branch}</span>
            </span>
          </span>
          {item.appEnvironmentId === page?.defaultWorkEnvironmentId &&
            <span className="text-[11.5px] text-muted-foreground">{t('apps.branchDownload.work')}</span>}
        </label>)}
      </fieldset> : !error && <p role="status">{t(page ? 'apps.branchDownload.empty' : 'apps.branchDownload.loading')}</p>}
      {error && <p role="alert" className="text-[12px] text-destructive">
        {error === 'changed' ? t('apps.branchDownload.changed')
          : error === 'loadFailed' ? t('apps.branchDownload.loadFailed')
          : t('apps.branchDownload.failed')}
      </p>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
        <Button disabled={!choice || busy} onClick={() => void confirm()}>
          {t(busy ? 'apps.branchDownload.downloading' : 'apps.libraryDownload')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
