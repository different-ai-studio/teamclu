import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AppWindow } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/stores/ui'
import { useAppsStore } from '@/stores/apps-store'
import { useCurrentTeamStore } from '@/stores/current-team'
import { navRowBox, navRowIcon, navRowLabel, useNavRailMode } from '@/components/sidebar/nav-rail-mode'

/**
 * One nav row, nothing more — the app list lives in column two now.
 *
 * It used to unfold a list of apps inside the rail, which put a scrolling list
 * inside a column that is otherwise fixed rows, and then made column two mean
 * two different things depending on whether a row in that list was selected.
 * Column two owns both levels now (list, then that app's sessions), so this row
 * only has to say "apps live here".
 */
export function AppsNavSection() {
  const { t } = useTranslation()
  const filter = useUIStore((s) => s.sidebarFilter)
  const setFilter = useUIStore((s) => s.setSidebarFilter)
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? '')
  const load = useAppsStore((s) => s.load)
  const refreshLocalApps = useAppsStore((s) => s.refreshLocalApps)
  const selectApp = useAppsStore((s) => s.selectApp)

  const active = filter.kind === 'apps'
  const mode = useNavRailMode()
  const label = t('sidebar.apps', '自建应用')

  // Prefetch so column two is warm when the row is clicked. AppListColumn also
  // loads on mount; this just starts earlier from the always-mounted rail.
  React.useEffect(() => {
    if (!teamId) return
    void load(teamId)
    void refreshLocalApps(teamId)
  }, [teamId, load, refreshLocalApps])

  const openApps = React.useCallback(() => {
    // Always lands on the list. The row is the entrance to the section, and
    // column two's own back button is what returns from an app to the list —
    // if this row kept the last selection there would be no way in to the list
    // from here at all.
    selectApp(null)
    setFilter({ kind: 'apps' })
    // Forced: the list is otherwise loaded once per team, and an app someone
    // shared with this user (or took away) would not show until a restart.
    // The inbox `app.access` hint covers the live case; this covers an older
    // server that sends none and a hint lost on the way (MQTT QoS0).
    if (teamId) {
      void load(teamId, { force: true })
      void refreshLocalApps(teamId)
    }
  }, [selectApp, setFilter, teamId, load, refreshLocalApps])

  return (
    <button
      type="button"
      onClick={openApps}
      title={mode === 'rail' ? label : undefined}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg text-left text-[13px] transition-[background-color,box-shadow,color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
        navRowBox(mode),
        active
          ? 'bg-paper font-semibold text-foreground shadow-[0_1px_2px_rgba(28,27,25,0.04)] ring-1 ring-black/[0.05]'
          : 'font-normal text-ink-2 hover:bg-black/[0.04]',
      )}
    >
      <AppWindow
        className={cn(navRowIcon(mode), active ? 'text-foreground' : 'text-muted-foreground')}
      />
      <span className={navRowLabel(mode)}>{label}</span>
    </button>
  )
}
