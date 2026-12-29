import * as React from 'react'
import { useTranslation } from 'react-i18next'
import type { EnvironmentPage } from '@/lib/apps/environment-target'
import type { AppRow, AppSummary } from '@/lib/backend/types'
import { type EnvironmentScope, environmentKey, useAppEnvironmentStore } from '@/stores/app-environment-store'
import { appsCacheKey, useAppsStore } from '@/stores/apps-store'
import { useAuthStore } from '@/stores/auth-store'

interface PickerProps {
  page: EnvironmentPage
  selectedId: string | null
  onSelect: (id: string) => void
}

export function AppEnvironmentPicker({ page, selectedId, onSelect }: PickerProps) {
  const { t } = useTranslation()
  return (
    <label className="flex min-w-0 items-center gap-2 text-[12px] text-ink-2">
      {t('apps.environmentPicker.label')}
      <select
        className="min-w-0 flex-1 truncate rounded-[7px] border border-border bg-paper px-2 py-1.5 text-[13px] text-foreground"
        value={selectedId ?? ''}
        onChange={event => onSelect(event.target.value)}
      >
        <option value="" disabled>{t('apps.environmentPicker.choose')}</option>
        {page.items.map(({ appEnvironmentId: id, name }) => (
          <option key={id} value={id}>
            {[name, id === page.defaultEnvironmentId && t('apps.environmentPicker.defaultOpen'),
              id === page.defaultWorkEnvironmentId && t('apps.environmentPicker.defaultWork')].filter(Boolean).join(' · ')}
          </option>
        ))}
      </select>
    </label>
  )
}

export interface EnvironmentOverview {
  request: number
  refreshing: boolean
  scope: EnvironmentScope
  page: EnvironmentPage | null
  detail: AppRow | null
}

interface BoundaryProps {
  overview?: (context: EnvironmentOverview) => React.ReactNode
  app: Pick<AppRow, 'id' | 'teamId' | 'environmentMode'>
  children: (detail: AppRow) => React.ReactNode
}

function subscribeToServer(change: () => void) {
  window.addEventListener('teamclu:cloud-api-url-changed', change)
  return () => window.removeEventListener('teamclu:cloud-api-url-changed', change)
}

/** The panel and all tabs in this window observe one choice per application. */
export function AppEnvironmentBoundary({ app, children, overview }: BoundaryProps) {
  const { t } = useTranslation()
  const { teamId, id: appId, environmentMode } = app
  const team = useAppsStore(s => s.teamId)
  const loadedKey = useAppsStore(s => s.loadedKey)
  const revision = useAppsStore(s => s.summaryRevision)
  useAuthStore(s => s.session?.user?.id)
  const accountKey = React.useSyncExternalStore(subscribeToServer, () => appsCacheKey(teamId))
  const scope = React.useMemo(() => ({ accountKey, teamId, appId }), [accountKey, teamId, appId])
  const key = environmentKey(scope)
  const entry = useAppEnvironmentStore(s => s.entries[key])
  const { observe, reload, select } = useAppEnvironmentStore.getState()
  const supported = environmentMode === 'pilot' || environmentMode === 'multi'
  const active = supported && (!team || team === teamId) && (!loadedKey || loadedKey === accountKey)
  React.useEffect(() => {
    if (!active) return
    return observe(scope)
  }, [active, scope, revision, observe, environmentMode])

  if (!supported) return <p className="p-3 text-[13px] text-muted-foreground">{t('apps.environmentPicker.upgrade')}</p>
  if (!active) return null
  return (
    <>
      <div className="shrink-0 px-3.5 py-3">
        {entry?.page?.items.length ? (
          <AppEnvironmentPicker page={entry.page} selectedId={entry.selectedId} onSelect={id => void select(scope, id)} />
        ) : null}
        {!entry || entry.status === 'loading' ? (
          <p role="status" className="text-[12px] text-muted-foreground">{t('apps.environmentPicker.loading')}</p>
        ) : !entry.page?.items.length ? (
          <p role="status" className="text-[12px] text-muted-foreground">
            {t('apps.environmentPicker.unavailable')}
            <button type="button" className="ml-2 text-ink-2 underline" onClick={() => void reload(scope)}>
              {t('apps.environmentPicker.retry')}
            </button>
          </p>
        ) : null}
      </div>
      {overview ? entry && (
        <React.Fragment key={JSON.stringify([key, entry.selectedId])}>
          {overview({ scope, page: entry.page, detail: entry.detail,
            request: entry.request, refreshing: entry.status === 'loading' })}
        </React.Fragment>
      ) : entry?.detail && (
        <React.Fragment key={JSON.stringify([key, entry.selectedId])}>
          {children(entry.detail)}
        </React.Fragment>
      )}
    </>
  )
}

// A create/copy response may precede the capability-bearing list. Never use
// its missing mode as permission to mount the legacy panel.
export function useConfirmedApp(row: AppRow | AppSummary | null) {
  const listed = useAppsStore(s => !row || row.environmentMode ? null :
    s.items.find(item => item.id === row.id && item.teamId === row.teamId))
  const app = listed ?? row
  const teamId = app?.teamId
  const mode = app?.environmentMode
  React.useEffect(() => {
    if (!teamId || mode) return
    const state = useAppsStore.getState()
    if (!state.loading && (!state.teamId || state.teamId === teamId)) void state.load(teamId, { force: true })
  }, [teamId, mode, app?.id])
  return app
}
