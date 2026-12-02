import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { SidebarCollapseToggle } from '@/components/app-sidebar'
import { TrafficLights } from '@/components/ui/traffic-lights'
import { useSidebar } from '@/components/ui/sidebar'
import { useUIStore } from '@/stores/ui'
import { useAppsStore } from '@/stores/apps-store'
import { useSessionSelectionStore } from '@/stores/session-selection-store'
import { useSessionListStore } from '@/stores/session-list-store'
import { useCurrentTeamStore } from '@/stores/current-team'
import { getBackend } from '@/lib/backend'
import { createAppSessionShell, openAppSession } from '@/lib/apps/app-session'
import { upsertAppSessionsIntoList } from '@/lib/apps/app-session-list-rows'
import { appTypeIcon } from '@/lib/apps/app-type-icon'
import { formatRelativeTime } from '@/lib/ui/date-format'
import type { AppRow, AppSessionRow } from '@/lib/backend/types'

function SessionTitleInput({
  defaultValue,
  label,
  onConfirm,
  onCancel,
}: {
  defaultValue: string
  label: string
  onConfirm: (value: string) => void
  onCancel: () => void
}) {
  const ref = React.useRef<HTMLInputElement>(null)
  const settled = React.useRef(false)
  const settle = (next: string | null) => {
    if (settled.current) return
    settled.current = true
    const trimmed = next?.trim() ?? ''
    if (next != null && trimmed && trimmed !== defaultValue) onConfirm(trimmed)
    else onCancel()
  }
  React.useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  return (
    <input
      ref={ref}
      aria-label={label}
      defaultValue={defaultValue}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          settle(ref.current?.value ?? '')
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          settle(null)
        }
      }}
      onBlur={() => settle(ref.current?.value ?? '')}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="min-w-0 flex-1 rounded border border-foreground/20 bg-transparent px-1.5 py-0.5 text-[13px] font-semibold text-foreground outline-none focus:border-foreground/40"
    />
  )
}

function SessionRow({
  session,
  active,
  renaming,
  renameLabel,
  onOpen,
  onStartRename,
  onConfirmRename,
  onCancelRename,
}: {
  session: AppSessionRow
  active: boolean
  renaming: boolean
  renameLabel: string
  onOpen: () => void
  onStartRename: () => void
  onConfirmRename: (title: string) => void
  onCancelRename: () => void
}) {
  const when = session.lastMessageAt ?? session.createdAt
  const rel = when ? formatRelativeTime(new Date(when)) : ''
  const body = (
    <>
      <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {renaming ? (
          <SessionTitleInput
            defaultValue={session.title}
            label={renameLabel}
            onConfirm={onConfirmRename}
            onCancel={onCancelRename}
          />
        ) : (
          <span className="truncate text-[13px] font-semibold text-foreground">{session.title}</span>
        )}
        {rel && (
          <span className="font-mono text-[11px] text-faint">{rel}</span>
        )}
      </span>
    </>
  )

  return (
    <div
      className={cn(
        'group flex w-full items-start border-l-2 border-transparent transition-colors hover:bg-selected/40',
        active && 'border-coral bg-paper',
      )}
    >
      {renaming ? (
        <div className="flex min-w-0 flex-1 items-start gap-3 py-2.5 pl-4 pr-4 text-left">
          {body}
        </div>
      ) : (
        <button
          type="button"
          onClick={onOpen}
          onDoubleClick={(e) => {
            e.preventDefault()
            onStartRename()
          }}
          className="flex min-w-0 flex-1 items-start gap-3 py-2.5 pl-4 pr-1 text-left"
        >
          {body}
        </button>
      )}
      {!renaming && (
        <button
          type="button"
          title={renameLabel}
          aria-label={renameLabel}
          data-testid="app-session-rename"
          onClick={(e) => {
            e.stopPropagation()
            onStartRename()
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className={cn(
            'mt-2.5 inline-grid h-[22px] w-0 shrink-0 place-items-center overflow-hidden rounded-md text-muted-foreground opacity-0',
            'transition-[width,opacity,margin] duration-150',
            'hover:bg-black/[0.08] hover:text-foreground',
            'group-hover:mr-2 group-hover:w-[22px] group-hover:opacity-100',
            'focus-visible:mr-2 focus-visible:w-[22px] focus-visible:opacity-100',
            '[@media(hover:none)]:mr-2 [@media(hover:none)]:w-[22px] [@media(hover:none)]:opacity-100',
          )}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}

/**
 * Level two of column two's Apps section: one app's sessions.
 *
 * The app is a prop, not a store read — `AppsColumn` already had to resolve it
 * to decide between this and the list, and passing it down is what makes "no
 * app" unrepresentable here instead of a second empty state to keep in sync.
 */
export function AppSessionsColumn({ app }: { app: AppRow }) {
  const { t } = useTranslation()
  const { state: sidebarState } = useSidebar()
  const sidebarCollapsed = sidebarState === 'collapsed'
  const selectApp = useAppsStore((s) => s.selectApp)
  // The same glyph this app carries in the list one level up.
  const TypeIcon = appTypeIcon(app.type)

  const activeSessionId = useSessionSelectionStore((s) => s.activeSessionId)
  const [sessions, setSessions] = React.useState<AppSessionRow[]>([])
  const [loading, setLoading] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [renamingSessionId, setRenamingSessionId] = React.useState<string | null>(null)
  const renameLabel = t('sidebar.rename', '重命名')
  // Set once the user opens or creates a session here, so the first load
  // landing late never pulls them off the one they picked.
  const userPickedRef = React.useRef(false)
  // The row, not the id: it changes on every deploy or rename, which must not
  // refetch the list.
  const appRef = React.useRef(app)
  appRef.current = app

  React.useEffect(() => {
    let cancelled = false
    userPickedRef.current = false
    setRenamingSessionId(null)
    setLoading(true)
    void getBackend()
      .apps.listAppSessions(app.id)
      .then((rows) => {
        if (cancelled) return
        const sorted = sortAppSessionsForDisplay(rows)
        setSessions(sorted)
        upsertAppSessionsIntoList(app.id, rows)
        // Drilling into an app opens its top session, as picking a chat does.
        // Not when there is none, not when the user already picked one while
        // this loaded, and not when the open session is already this app's —
        // coming back to the app you were in should not move you.
        const first = sorted[0]
        if (!first || userPickedRef.current) return
        const active = useSessionSelectionStore.getState().activeSessionId
        if (active && sorted.some((row) => row.id === active)) return
        void openSessionRef.current(appRef.current, first.id)
      })
      .catch((e) => {
        console.error('[AppSessionsColumn] failed to load sessions', e)
        if (!cancelled) setSessions([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [app.id])

  // This column keeps its own copy of the list. A rename from the main session
  // list, or from another window, lands on the session-list store; mirror it
  // so the two titles do not drift.
  React.useEffect(() => {
    return useSessionListStore.subscribe((state, prev) => {
      if (state.rows === prev.rows) return
      const titles = new Map(state.rows.map((row) => [row.id, row.title]))
      setSessions((current) => {
        let changed = false
        const next = current.map((session) => {
          const title = titles.get(session.id)
          if (title == null || title === session.title) return session
          changed = true
          return { ...session, title }
        })
        return changed ? next : current
      })
    })
  }, [])

  const openSession = React.useCallback(
    async (targetApp: AppRow, sessionId: string) => {
      // Started first, awaited last. The setup seats the daemon and binds the
      // checkout — daemon calls and Cloud API round trips on a first open — and
      // awaiting it before the switch left every click in this list sitting
      // still until they came back. It registers before its first await, so a
      // runtime start triggered by the switch waits for it (app-session-setup);
      // after a first open it costs nothing.
      userPickedRef.current = true
      const setup = openAppSession(targetApp, sessionId).then(
        () => true,
        (e: unknown) => {
          console.error('[AppSessionsColumn] failed to open session', e)
          return false
        },
      )
      useAppsStore.getState().recordAppSession(targetApp.id, sessionId)
      try {
        await useUIStore.getState().switchToSession(sessionId, { keepSidebarFilter: true })
      } catch (e) {
        console.error('[AppSessionsColumn] failed to switch session', e)
      }
      if (!(await setup)) return

      // The switch resolved the session's workspace before the binding landed,
      // so a session opened for the first time on this machine found none.
      // Resolve it again — unless the user has already moved on.
      const teamId = useCurrentTeamStore.getState().team?.id
      if (!teamId || useSessionSelectionStore.getState().activeSessionId !== sessionId) return
      try {
        const { switchToSessionWorkspaceIfNeeded } = await import('@/lib/session/session-by-workspace')
        await switchToSessionWorkspaceIfNeeded(teamId, sessionId)
      } catch (e) {
        console.warn('[AppSessionsColumn] could not switch to the session workspace', e)
      }
    },
    [],
  )

  // The load effect reads it through a ref, so it does not re-run (and
  // re-fetch) whenever this is recreated.
  const openSessionRef = React.useRef(openSession)
  openSessionRef.current = openSession

  const handleCreateSession = React.useCallback(async () => {
    if (creating) return
    userPickedRef.current = true
    setCreating(true)
    try {
      const sessionId = await createAppSessionShell(app)
      if (!sessionId) return
      useAppsStore.getState().recordAppSession(app.id, sessionId)
      const row: AppSessionRow = {
        id: sessionId,
        teamId: app.teamId,
        title: app.name,
        mode: 'collab',
        lastMessageAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      // createAppSessionShell has already put it into the session-list cache.
      setSessions((prev) => [row, ...prev])
      await useUIStore.getState().switchToSession(sessionId, { keepSidebarFilter: true })
    } catch (e) {
      console.error('[AppSessionsColumn] failed to create session', e)
    } finally {
      setCreating(false)
    }
  }, [app, creating])

  const handleRenameConfirm = React.useCallback(async (sessionId: string, title: string) => {
    setRenamingSessionId(null)
    const trimmed = title.trim()
    const current = sessions.find((session) => session.id === sessionId)?.title
    if (!trimmed || trimmed === current) return
    const applied = await useSessionListStore.getState().updateSessionTitle(sessionId, trimmed, { lock: true })
    if (!applied) {
      toast.error(t('apps.renameSessionFailed', '会话改名失败'))
      return
    }
    setSessions((prev) => prev.map((session) => (
      session.id === sessionId ? { ...session, title: trimmed } : session
    )))
  }, [sessions, t])

  return (
    <div className="flex h-full min-w-0 flex-col border-r border-border bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3" data-tauri-drag-region="deep">
        {sidebarCollapsed && (
          <div className="flex shrink-0 items-center gap-1">
            <TrafficLights />
            <SidebarCollapseToggle />
          </div>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <TypeIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="truncate text-[15px] font-bold tracking-tight text-foreground">
            {app.name}
            <span className="font-mono text-[11px] font-normal text-faint"> · {sessions.length}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => void handleCreateSession()}
            disabled={creating}
            title={t('apps.newSession', '新建会话')}
            aria-label={t('apps.newSession', '新建会话')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors hover:bg-selected/40 hover:text-foreground disabled:opacity-40"
          >
            {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
          </button>
          {/* Clearing the selection is the whole of "back": this column renders
              the list again the moment there is no app. It leaves the open
              session alone — the chat in column three keeps running, and the
              app's control panel still resolves through that session. */}
          <button
            type="button"
            onClick={() => selectApp(null)}
            title={t('apps.backToList', '返回应用列表')}
            aria-label={t('apps.backToList', '返回应用列表')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors hover:bg-selected/40 hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {loading && sessions.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('common.loading', 'Loading…')}
          </div>
        ) : sessions.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <p className="text-[13px] text-muted-foreground">
              {t('apps.noSessions', '此应用还没有会话')}
            </p>
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={creating}
              className="rounded-[8px] bg-coral px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-coral/90 disabled:opacity-40"
            >
              {t('apps.newSession', '新建会话')}
            </button>
          </div>
        ) : (
          sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              active={session.id === activeSessionId}
              renaming={renamingSessionId === session.id}
              renameLabel={renameLabel}
              onOpen={() => void openSession(app, session.id)}
              onStartRename={() => setRenamingSessionId(session.id)}
              onConfirmRename={(title) => void handleRenameConfirm(session.id, title)}
              onCancelRename={() => setRenamingSessionId(null)}
            />
          ))
        )}
      </div>
    </div>
  )
}

/** Exported for tests — sorts like the column. */
export function sortAppSessionsForDisplay(rows: AppSessionRow[]): AppSessionRow[] {
  return [...rows].sort((a, b) => {
    const ta = Date.parse(a.lastMessageAt ?? a.createdAt) || 0
    const tb = Date.parse(b.lastMessageAt ?? b.createdAt) || 0
    return tb - ta
  })
}
