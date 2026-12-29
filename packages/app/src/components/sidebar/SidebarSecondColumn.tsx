import { Suspense } from 'react'
import { useUIStore } from '@/stores/ui'
import { SessionListColumn } from './SessionListColumn'
import { capabilityPacksVisible } from '@/lib/config/capability-packs-visibility'
import { useFeatures } from '@/lib/config/remote-features'
import { lazyNamed } from '@/lib/lazy-component'
import { PaneLoading } from '@/components/ui/pane-loading'

// The session list is the default column and stays in the startup chunk. The
// other columns are opened deliberately and each drags a sizeable subtree
// (team share alone is ~1,400 lines plus its detail components), so they load
// on first switch.
const ShortcutsListColumn = lazyNamed(() => import('./ShortcutsListColumn'), 'ShortcutsListColumn')
const TeamShareListColumn = lazyNamed(() => import('./TeamShareListColumn'), 'TeamShareListColumn')
const AppsColumn = lazyNamed(() => import('./AppsColumn'), 'AppsColumn')
const ActorsView = lazyNamed(() => import('@/components/panel/ActorsView'), 'ActorsView')
const IdeasView = lazyNamed(() => import('@/components/panel/IdeasView'), 'IdeasView')
const ApprovalsColumn = lazyNamed(() => import('./ApprovalsColumn'), 'ApprovalsColumn')

export function SidebarSecondColumn({
  showNewSessionActions,
  onDismiss,
}: {
  showNewSessionActions?: boolean
  /** Forwarded to the session list, which calls it once a session is opened
   * (the narrow layout's sheet closes itself). */
  onDismiss?: () => void
} = {}) {
  const embedMode = useUIStore((s) => s.embedMode)
  const filter = useUIStore((s) => s.sidebarFilter)
  const features = useFeatures()
  const column = resolveLazyColumn({
    embedMode,
    filter,
    appsEnabled: features.apps,
    capabilityPacksEnabled: capabilityPacksVisible(features),
  })
  if (column) return <Suspense fallback={<PaneLoading />}>{column}</Suspense>
  return <SessionListColumn showNewSessionActions={showNewSessionActions} onDismiss={onDismiss} />
}

function resolveLazyColumn({
  embedMode,
  filter,
  appsEnabled,
  capabilityPacksEnabled,
}: {
  embedMode: boolean
  filter: ReturnType<typeof useUIStore.getState>['sidebarFilter']
  appsEnabled: boolean
  capabilityPacksEnabled: boolean
}) {
  if (!embedMode && filter.kind === 'shortcuts') return <ShortcutsListColumn />
  if (!embedMode && filter.kind === 'ideas') return <IdeasView />
  if (!embedMode && filter.kind === 'approvals') return <ApprovalsColumn />
  // A filter left over from a build that had the surface on must not render
  // the column once it is off.
  if (filter.kind === 'apps' && appsEnabled) return <AppsColumn />
  if (filter.kind === 'actors') return <ActorsView />
  if (filter.kind === 'teamShare') {
    if (filter.section === 'packs' && !capabilityPacksEnabled) return null
    return <TeamShareListColumn section={filter.section} />
  }
  return null
}
