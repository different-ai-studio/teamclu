import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  Archive,
  Info,
  Loader2,
  MessageSquare,
  Pencil,
  Pin,
  Plus,
  Table2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { NATIVE_SCROLLBAR_CLASS } from '@/lib/ui/native-scrollbar'
import { SidebarCollapseToggle } from '@/components/app-sidebar'
import { TrafficLights } from '@/components/ui/traffic-lights'
import { useSidebar } from '@/components/ui/sidebar'
import { useUIStore } from '@/stores/ui'
import { useAppsStore } from '@/stores/apps-store'
import { useSessionSelectionStore } from '@/stores/session-selection-store'
import { useSessionListStore } from '@/stores/session-list-store'
import { useSessionStore } from '@/stores/session-store'
import { useCurrentTeamStore } from '@/stores/current-team'
import { getBackend } from '@/lib/backend'
import { createAppSessionShell, openAppSession } from '@/lib/apps/app-session'
import { appSessionIsArchived, readAppSessionRow, upsertAppSessionsIntoList } from '@/lib/apps/app-session-list-rows'
import { AppSessionError } from '@/lib/apps/app-session-error'
import { hasAppEnvironments, notifyAppSessionFailure } from '@/lib/apps/app-session-notice'
import { openAppSettings } from '@/lib/tabs/app-tabs'
import { appTypeIcon } from '@/lib/apps/app-type-icon'
import { formatRelativeTime } from '@/lib/ui/date-format'
import { SessionDetailDialog, type SessionDetailListHints } from '@/components/sidebar/SessionDetailDialog'
import {
  adaptActivityTranslator,
  formatSessionActivitySummary,
  SessionActivityBadge,
  sessionActivityRowTintClass,
  sessionActivitySummaryClass,
} from '@/components/sidebar/session-activity-ui'
import { useSessionListActivityMap } from '@/hooks/use-session-list-activity-map'
import type { SessionListActivity } from '@/lib/session/session-list-activity'
import type { SessionApp } from '@/lib/apps/app-session'
import type { AppSessionRow } from '@/lib/backend/types'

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

const rowActionClass =
  'inline-grid h-[22px] w-[22px] shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-black/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

function SessionRow({
  session,
  active,
  pinned,
  activity,
  renaming,
  busy,
  pinLabel,
  renameLabel,
  detailLabel,
  archiveLabel,
  onOpen,
  onStartRename,
  onConfirmRename,
  onCancelRename,
  onTogglePin,
  onViewDetail,
  onArchive,
}: {
  session: AppSessionRow
  active: boolean
  pinned: boolean
  activity?: SessionListActivity
  renaming: boolean
  busy: boolean
  pinLabel: string
  renameLabel: string
  detailLabel: string
  archiveLabel: string
  onOpen: () => void
  onStartRename: () => void
  onConfirmRename: (title: string) => void
  onCancelRename: () => void
  onTogglePin: () => void
  onViewDetail: () => void
  onArchive: () => void
}) {
  const { t } = useTranslation()
  const when = session.lastMessageAt ?? session.createdAt
  const rel = when ? formatRelativeTime(new Date(when)) : ''
  const activitySummary = activity
    ? formatSessionActivitySummary(activity, adaptActivityTranslator(t))
    : null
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
          <span className="flex min-w-0 items-center gap-1">
            {pinned && <Pin className="h-3 w-3 shrink-0 fill-amber-500/20 text-amber-500" />}
            <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">{session.title}</span>
            {activity ? <SessionActivityBadge activity={activity} decorative className="mr-0" /> : null}
          </span>
        )}
        {!renaming && activitySummary ? (
          <span className="min-w-0">
            <span
              className={cn(
                'inline-block max-w-full truncate align-top text-[11.5px] font-medium',
                sessionActivitySummaryClass(activity),
              )}
              data-testid="app-session-row-activity-summary"
              title={activitySummary}
            >
              {activitySummary}
            </span>
          </span>
        ) : rel ? (
          <span className="font-mono text-[11px] text-faint">{rel}</span>
        ) : null}
      </span>
    </>
  )

  return (
    <div
      data-activity-state={activity?.state ?? 'idle'}
      className={cn(
        'group flex w-full items-start border-l-2 border-transparent transition-colors',
        !active && !activity && 'hover:bg-selected/40',
        active && 'border-coral bg-paper',
        !active && sessionActivityRowTintClass(activity),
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
        <div
          className={cn(
            'mt-2.5 mr-2 flex w-0 shrink-0 items-center gap-0.5 overflow-hidden opacity-0',
            'transition-[width,opacity] duration-150',
            // Pin, rename, detail, archive — the same four actions as a chat row.
            'group-hover:w-[94px] group-hover:opacity-100',
            'focus-within:w-[94px] focus-within:opacity-100',
            '[@media(hover:none)]:w-[94px] [@media(hover:none)]:opacity-100',
          )}
        >
          <button
            type="button"
            title={pinLabel}
            aria-label={pinLabel}
            data-testid="app-session-pin"
            onClick={(e) => {
              e.stopPropagation()
              onTogglePin()
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={rowActionClass}
          >
            <Pin className={cn('h-3.5 w-3.5', pinned && 'fill-amber-500/20 text-amber-500')} />
          </button>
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
            className={rowActionClass}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={detailLabel}
            aria-label={detailLabel}
            data-testid="app-session-detail"
            onClick={(e) => {
              e.stopPropagation()
              onViewDetail()
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={rowActionClass}
          >
            <Info className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={archiveLabel}
            aria-label={archiveLabel}
            data-testid="app-session-archive"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation()
              onArchive()
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={cn(rowActionClass, 'hover:bg-coral-soft hover:text-coral disabled:opacity-40')}
          >
            <Archive className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  )
}

function ArchivedSessionRow({
  session,
  busy,
  restoreLabel,
  onRestore,
}: {
  session: AppSessionRow
  busy: boolean
  restoreLabel: string
  onRestore: () => void
}) {
  return (
    <div className="flex w-full items-center gap-3 py-2 pl-4 pr-3">
      <MessageSquare className="h-4 w-4 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">{session.title}</span>
      <button
        type="button"
        disabled={busy}
        title={restoreLabel}
        aria-label={restoreLabel}
        data-testid="app-session-restore"
        onClick={onRestore}
        className="shrink-0 rounded-[7px] px-2 py-1 text-[12px] font-medium text-ink-2 hover:bg-selected/60 disabled:opacity-40"
      >
        {restoreLabel}
      </button>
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
export function AppSessionsColumn({ app }: { app: SessionApp }) {
  const { t } = useTranslation()
  const { state: sidebarState } = useSidebar()
  const sidebarCollapsed = sidebarState === 'collapsed'
  const selectApp = useAppsStore((s) => s.selectApp)
  // The same glyph this app carries in the list one level up.
  const TypeIcon = appTypeIcon(app.type)

  const activeSessionId = useSessionSelectionStore((s) => s.activeSessionId)
  const sessionActivityMap = useSessionListActivityMap(activeSessionId)
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? '')
  const pinnedSessionIds = useSessionListStore((s) => s.pinnedSessionIds)
  const initPinnedSessionIds = useSessionListStore((s) => s.initPinnedSessionIds)
  const toggleSessionPinned = useSessionListStore((s) => s.toggleSessionPinned)
  const [sessions, setSessions] = React.useState<AppSessionRow[]>([])
  const [loading, setLoading] = React.useState(false)
  const [creatingAppId, setCreatingAppId] = React.useState<string | null>(null)
  const creatingAppIdRef = React.useRef<string | null>(null)
  const creating = creatingAppId === app.id
  const [renamingSessionId, setRenamingSessionId] = React.useState<string | null>(null)
  const [busySessionId, setBusySessionId] = React.useState<string | null>(null)
  const [detailSessionId, setDetailSessionId] = React.useState<string | null>(null)
  const [detailHints, setDetailHints] = React.useState<SessionDetailListHints | null>(null)
  const renameLabel = t('sidebar.rename', '重命名')
  const archiveLabel = t('sidebar.archive', 'Archive')
  const restoreLabel = t('apps.restoreSession', 'Restore')
  const detailLabel = t('sidebar.viewDetail', 'View detail')
  const manageLabel = t('apps.environments.manage', '管理环境')
  const openEnvironments = () => openAppSettings(app, manageLabel)
  const { live: liveSessions, archived: archivedSessions } = partitionAppSessions(sessions)
  const pinnedSet = React.useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds])
  const pinnedSessions = liveSessions.filter((session) => pinnedSet.has(session.id))
  const unpinnedSessions = liveSessions.filter((session) => !pinnedSet.has(session.id))

  React.useEffect(() => {
    initPinnedSessionIds(teamId || null)
  }, [initPinnedSessionIds, teamId])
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
    setBusySessionId(null)
    setDetailSessionId(null)
    setDetailHints(null)
    setLoading(true)
    const backend = getBackend()
    void Promise.all([
      backend.apps.listAppSessions(app.id),
      backend.apps.getAppMainSession(app.id).catch(() => null),
    ])
      .then(async ([rows, main]) => {
        if (cancelled) return
        const mainId = main?.sessionId
        if (mainId && !rows.some(row => row.id === mainId)) {
          const readable = await readAppSessionRow(mainId, app.teamId).catch(() => null)
          if (cancelled) return
          if (readable) rows = [...rows, readable]
        }
        const sorted = sortAppSessionsForDisplay(rows)
        setSessions(sorted)
        upsertAppSessionsIntoList(app.id, rows)
        // Keep the user's current choice. On a fresh entry, prefer the
        // readable main session so a newer shell cannot hide its history.
        const live = sorted.filter(row => !appSessionIsArchived(row))
        const first = live.find(row => row.id === mainId) ?? live[0]
        if (!first || userPickedRef.current) return
        const active = useSessionSelectionStore.getState().activeSessionId
        if (active && live.some((row) => row.id === active)) return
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
  }, [app.id, app.teamId])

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
    async (targetApp: SessionApp, sessionId: string) => {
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
    const targetApp = app
    if (creatingAppIdRef.current === targetApp.id) return
    creatingAppIdRef.current = targetApp.id
    userPickedRef.current = true
    setCreatingAppId(targetApp.id)
    let sessionId: string | null = null
    try {
      sessionId = await createAppSessionShell(targetApp)
      if (!sessionId) throw new AppSessionError('noActor', 'No current actor')
      useAppsStore.getState().recordAppSession(targetApp.id, sessionId)
      const row: AppSessionRow = {
        id: sessionId,
        teamId: targetApp.teamId,
        title: targetApp.name,
        mode: 'collab',
        lastMessageAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      // createAppSessionShell has already put it into the session-list cache.
      if (appRef.current.id === targetApp.id) {
        setSessions((prev) => [row, ...prev])
        await useUIStore.getState().switchToSession(sessionId, { keepSidebarFilter: true })
      }
    } catch (e) {
      console.error('[AppSessionsColumn] failed to create session', e)
      if (!sessionId) notifyAppSessionFailure(targetApp, e)
    } finally {
      if (creatingAppIdRef.current === targetApp.id) {
        creatingAppIdRef.current = null
      }
      setCreatingAppId((cur) => (cur === targetApp.id ? null : cur))
    }
  }, [app])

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

  const handleTogglePin = React.useCallback((sessionId: string) => {
    // Same team-scoped pin list as the chat session list.
    toggleSessionPinned(sessionId, teamId || null)
  }, [teamId, toggleSessionPinned])

  const handleViewDetail = React.useCallback((session: AppSessionRow) => {
    setRenamingSessionId(null)
    setDetailHints({
      title: session.title,
      isPinned: pinnedSet.has(session.id),
      lastMessageAt: session.lastMessageAt,
    })
    setDetailSessionId(session.id)
  }, [pinnedSet])

  const handleArchive = React.useCallback(async (sessionId: string) => {
    if (busySessionId) return
    setRenamingSessionId((current) => (current === sessionId ? null : current))
    setBusySessionId(sessionId)
    try {
      // Same call the chat list uses: stamp archived_at, drop the row from
      // the chat cache, and clear the open thread when it was this one.
      const ok = await useSessionStore.getState().archiveSession(sessionId)
      if (!ok) {
        toast.error(t('apps.archiveSessionFailed', 'Could not archive this session'))
        return
      }
      setSessions((prev) => prev.map((session) => (
        session.id === sessionId
          ? { ...session, archivedAt: new Date().toISOString() }
          : session
      )))
    } finally {
      setBusySessionId(null)
    }
  }, [busySessionId, t])

  const handleRestore = React.useCallback(async (sessionId: string) => {
    if (busySessionId) return
    setBusySessionId(sessionId)
    try {
      const ok = await useSessionListStore.getState().unarchiveSession(sessionId)
      if (!ok) {
        toast.error(t('apps.restoreSessionFailed', 'Could not restore this session'))
        return
      }
      const next = sessions.map((session) => (
        session.id === sessionId ? { ...session, archivedAt: null } : session
      ))
      setSessions(next)
      // Putting the live row back is what makes the chat Apps list show it
      // again without waiting for the next page load.
      upsertAppSessionsIntoList(app.id, next.filter((session) => session.id === sessionId))
    } finally {
      setBusySessionId(null)
    }
  }, [app.id, busySessionId, sessions, t])

  const renderLiveRow = (session: AppSessionRow) => (
    <SessionRow
      key={session.id}
      session={session}
      active={session.id === activeSessionId}
      pinned={pinnedSet.has(session.id)}
      activity={sessionActivityMap.get(session.id)}
      renaming={renamingSessionId === session.id}
      busy={busySessionId === session.id}
      pinLabel={pinnedSet.has(session.id) ? t('sidebar.unpin', 'Unpin') : t('sidebar.pinToTop', 'Pin to top')}
      renameLabel={renameLabel}
      detailLabel={detailLabel}
      archiveLabel={archiveLabel}
      onOpen={() => void openSession(app, session.id)}
      onStartRename={() => setRenamingSessionId(session.id)}
      onConfirmRename={(title) => void handleRenameConfirm(session.id, title)}
      onCancelRename={() => setRenamingSessionId(null)}
      onTogglePin={() => handleTogglePin(session.id)}
      onViewDetail={() => handleViewDetail(session)}
      onArchive={() => void handleArchive(session.id)}
    />
  )

  return (
    <div className="flex h-full min-w-0 flex-col border-r border-border bg-background">
      <SessionDetailDialog
        sessionId={detailSessionId}
        teamId={teamId || null}
        hints={detailHints}
        activity={detailSessionId ? sessionActivityMap.get(detailSessionId) : undefined}
        activeSessionId={activeSessionId}
        onOpenChange={(open) => {
          if (!open) {
            setDetailSessionId(null)
            setDetailHints(null)
          }
        }}
        onOpenSession={(sessionId) => {
          setDetailSessionId(null)
          void openSession(app, sessionId)
        }}
      />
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
            <span className="font-mono text-[11px] font-normal text-faint"> · {liveSessions.length}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {/* Reachable without a session: creating one may need a branch bound here first. */}
          {hasAppEnvironments(app) && (
            <button
              type="button"
              onClick={openEnvironments}
              title={manageLabel}
              aria-label={manageLabel}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors hover:bg-selected/40 hover:text-foreground"
            >
              <Table2 className="h-4 w-4" />
            </button>
          )}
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

      <div className={cn('min-h-0 flex-1 overflow-y-auto overflow-x-hidden', NATIVE_SCROLLBAR_CLASS)}>
        {loading && sessions.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('common.loading', 'Loading…')}
          </div>
        ) : liveSessions.length === 0 && archivedSessions.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <p className="text-[13px] text-muted-foreground">
              {t('apps.noSessions', '此应用还没有会话')}
            </p>
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={creating}
              className="inline-flex items-center gap-1.5 rounded-[8px] bg-coral px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-coral/90 disabled:opacity-40"
            >
              {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t('apps.newSession', '新建会话')}
            </button>
            {hasAppEnvironments(app) && (
              <button
                type="button"
                onClick={openEnvironments}
                className="inline-flex items-center gap-1.5 rounded-[7px] px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-selected/40 hover:text-foreground"
              >
                <Table2 aria-hidden="true" className="h-3.5 w-3.5" />
                {manageLabel}
              </button>
            )}
          </div>
        ) : (
          <>
            {pinnedSessions.length > 0 && (
              <div data-testid="app-session-pinned">
                <div className="px-4 pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
                  {t('sidebar.pinned', 'Pinned')}
                  <span className="font-mono font-normal"> · {pinnedSessions.length}</span>
                </div>
                {pinnedSessions.map(renderLiveRow)}
                {unpinnedSessions.length > 0 && (
                  <div className="mx-4 my-2 border-t border-border-soft" role="separator" />
                )}
              </div>
            )}
            {unpinnedSessions.map(renderLiveRow)}
            {archivedSessions.length > 0 && (
              <div data-testid="app-session-archived">
                <div className="px-4 pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
                  {t('apps.archived', 'Archived')}
                  <span className="font-mono font-normal"> · {archivedSessions.length}</span>
                </div>
                {archivedSessions.map((session) => (
                  <ArchivedSessionRow
                    key={session.id}
                    session={session}
                    busy={busySessionId === session.id}
                    restoreLabel={restoreLabel}
                    onRestore={() => void handleRestore(session.id)}
                  />
                ))}
              </div>
            )}
          </>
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

/** Live rows first in display order, then archived. Same rule as the chat list. */
export function partitionAppSessions(rows: AppSessionRow[]): {
  live: AppSessionRow[]
  archived: AppSessionRow[]
} {
  const live: AppSessionRow[] = []
  const archived: AppSessionRow[] = []
  for (const row of sortAppSessionsForDisplay(rows)) {
    if (appSessionIsArchived(row)) archived.push(row)
    else live.push(row)
  }
  return { live, archived }
}
