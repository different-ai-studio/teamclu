import * as React from 'react'
import { Bot, GitBranch, Globe } from 'lucide-react'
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

export function EnvironmentUses({ page, id }: { page: EnvironmentPage; id: string }) {
  const { t } = useTranslation()
  const badge = 'inline-flex items-center gap-1 rounded-[5px] border border-border-soft bg-panel px-1.5 py-0.5 text-[11px] text-ink-2'
  return <div className="flex flex-wrap gap-1">
    {page.defaultEnvironmentId === id && <span className={badge}>
      <Globe className="size-3" />{t('apps.environmentPicker.defaultOpen')}
    </span>}
    {page.defaultWorkEnvironmentId === id && <span className={badge}>
      <Bot className="size-3" />{t('apps.environmentPicker.defaultWork')}
    </span>}
  </div>
}

export function AppEnvironmentPicker({ page, selectedId, onSelect }: PickerProps) {
  const { t } = useTranslation()
  const selected = page.items.find(item => item.appEnvironmentId === selectedId)
  const multi = page.items.length > 1
  if (!page.items.length) return null
  function move(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const n = page.items.length
    const next = new Map([['ArrowLeft', (index + n - 1) % n], ['ArrowRight', (index + 1) % n],
      ['Home', 0], ['End', n - 1]]).get(event.key)
    if (next === undefined) return
    event.preventDefault()
    // Navigation must not retarget an open form. Enter/Space activates the button.
    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
  }
  return <div className="min-w-0 space-y-2 text-[12px] text-ink-2">
    {multi ? (
      <div role="tablist" aria-label={t('apps.environmentPicker.label')}
        className="flex gap-4 overflow-x-auto border-b border-border-soft">
        {page.items.map(({ appEnvironmentId: id, name }, index) => (
          <button key={id} type="button" role="tab" aria-selected={selectedId === id}
            tabIndex={(selected ? selectedId === id : index === 0) ? 0 : -1}
            className="shrink-0 whitespace-nowrap border-b-2 border-transparent px-1 py-2 text-[13px] text-muted-foreground hover:text-foreground focus-visible:outline-offset-[-2px] aria-selected:border-foreground aria-selected:text-foreground"
            onKeyDown={event => move(event, index)}
            onClick={() => onSelect(id)}>
            {name}
          </button>
        ))}
      </div>
    ) : selected ? <strong className="break-all text-[13px]">{selected.name}</strong> : (
      <button type="button" className="break-all underline" onClick={() => onSelect(page.items[0].appEnvironmentId)}>
        {page.items[0]?.name}
      </button>
    )}
    {selected ? <>
      <EnvironmentUses page={page} id={selected.appEnvironmentId} />
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="mr-auto shrink-0">{t('apps.environmentPicker.gitBranch')}</span>
        {selected.branch ? <code className="break-all">{selected.branch}</code> : t('apps.environments.bindHint')}
      </div>
    </> : <p>{t('apps.environmentPicker.choose')}</p>}
  </div>
}

export interface EnvironmentOverview {
  request: number
  editOnOpen?: string
  selectForEdit?: (id: string) => void
  refreshing: boolean
  scope: EnvironmentScope
  page: EnvironmentPage | null
  detail: AppRow | null
}

interface BoundaryProps {
  beforePicker?: (detail: AppRow | null) => React.ReactNode
  tableSelection?: boolean
  overview?: (context: EnvironmentOverview) => React.ReactNode
  app: Pick<AppRow, 'id' | 'teamId' | 'environmentMode'>
  children: (detail: AppRow) => React.ReactNode
}

function subscribeToServer(change: () => void) {
  window.addEventListener('teamclu:cloud-api-url-changed', change)
  return () => window.removeEventListener('teamclu:cloud-api-url-changed', change)
}

/** The panel and all tabs in this window observe one choice per application. */
export function AppEnvironmentBoundary({ app, children, overview, tableSelection, beforePicker }: BoundaryProps) {
  const { t } = useTranslation()
  const { teamId, id: appId, environmentMode } = app
  const team = useAppsStore(s => s.teamId)
  const loadedKey = useAppsStore(s => s.loadedKey)
  const revision = useAppsStore(s => s.summaryRevision)
  useAuthStore(s => s.session?.user?.id)
  const accountKey = React.useSyncExternalStore(subscribeToServer, () => appsCacheKey(teamId))
  const scope = React.useMemo(() => ({ accountKey, teamId, appId }), [accountKey, teamId, appId])
  const key = environmentKey(scope)
  // A row shortcut belongs to this drawer and one verified selection only.
  const [edit, setEdit] = React.useState<{ key: string; id: string; request: number }>()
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
      {beforePicker?.(entry?.detail ?? null)}
      <div className="shrink-0 px-3.5 pb-2 pt-2 empty:hidden">
        {!tableSelection && entry?.page?.items.length ? (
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
            editOnOpen: edit?.key === key && edit.request === entry.request ? edit.id : undefined,
            selectForEdit: id => {
              void select(scope, id)
              const next = useAppEnvironmentStore.getState().entries[key]
              if (next?.selectedId === id) setEdit({ key, id, request: next.request })
            },
            request: entry.request, refreshing: entry.status === 'loading' })}
        </React.Fragment>
      ) : entry?.detail && (
        <div key={JSON.stringify([key, entry.selectedId])} className="flex min-h-0 flex-1 flex-col"
          role={entry.page && entry.page.items.length > 1 ? 'tabpanel' : undefined}
          aria-label={entry.page?.items.find(item => item.appEnvironmentId === entry.selectedId)?.name}>
          {children(entry.detail)}
        </div>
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
