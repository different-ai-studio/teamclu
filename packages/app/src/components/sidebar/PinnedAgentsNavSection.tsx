import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Pin } from 'lucide-react'
import { toast } from 'sonner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useRailPopover } from '@/components/sidebar/use-rail-popover'
import {
  isRailMode,
  navRowBox,
  navRowLabel,
  useNavRailMode,
} from '@/components/sidebar/nav-rail-mode'
import { actorAvatarColor } from '@/lib/actor/actor-color'
import { createQuickSession, describeQuickSessionFailure } from '@/lib/session/create-quick-session'
import { cn } from '@/lib/utils'
import { useActorDirectory, type ActorRow } from '@/stores/actor-directory-store'
import { useCurrentTeamStore } from '@/stores/current-team'
import { usePinnedAgentsStore } from '@/stores/pinned-agents-store'
import { SIDEBAR_INTERACTIVE_CURSOR } from '@/components/sidebar/sidebar-interactive-cursor'

/**
 * Sidebar shortcuts for pinned agents. Hidden when the team has no pins.
 * - List sidebar: rows under an 「智能体」 heading; click = new draft chat.
 * - Icon rail (方案 C): one tile that opens a flyout list to the right.
 */
export function PinnedAgentsNavSection() {
  const { t } = useTranslation()
  const mode = useNavRailMode()
  const rail = isRailMode(mode)
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? null)
  const hydrate = usePinnedAgentsStore((s) => s.hydrate)
  const reconcile = usePinnedAgentsStore((s) => s.reconcile)
  const pinnedIds = usePinnedAgentsStore((s) => s.pinnedIds)
  const unpin = usePinnedAgentsStore((s) => s.unpin)
  const { actors } = useActorDirectory()
  const [creatingId, setCreatingId] = React.useState<string | null>(null)
  const creatingRef = React.useRef(false)
  const { open, onOpenChange, contentProps } = useRailPopover()

  React.useEffect(() => {
    hydrate(teamId)
  }, [teamId, hydrate])

  // Free cap slots when pinned agents leave the directory. Skip empty snapshots
  // so a cold-start race does not wipe every pin before actors load.
  React.useEffect(() => {
    if (!teamId || actors.length === 0) return
    reconcile(
      teamId,
      actors.filter((a) => a.actor_type === 'agent').map((a) => a.id),
    )
  }, [teamId, actors, reconcile])

  const rows = React.useMemo(() => {
    if (pinnedIds.length === 0) return []
    const byId = new Map(actors.map((a) => [a.id, a]))
    return pinnedIds
      .map((id) => byId.get(id))
      .filter((a): a is ActorRow => !!a && a.actor_type === 'agent')
  }, [pinnedIds, actors])

  const openNewChat = React.useCallback(
    async (agentId: string, displayName: string) => {
      if (creatingRef.current) return
      creatingRef.current = true
      setCreatingId(agentId)
      onOpenChange(false)
      try {
        const result = await createQuickSession({
          agentId,
          displayName,
          source: 'member_default',
        })
        if (result.ok) return
        const { title, description } = describeQuickSessionFailure(result.reason, t)
        toast.error(title, { description })
      } catch (e) {
        console.error('[PinnedAgents] quick create failed', e)
        const { title, description } = describeQuickSessionFailure('server_error', t)
        toast.error(title, { description })
      } finally {
        creatingRef.current = false
        setCreatingId(null)
      }
    },
    [onOpenChange, t],
  )

  const handleUnpin = React.useCallback(
    (agentId: string) => {
      if (!teamId) return
      unpin(teamId, agentId)
    },
    [teamId, unpin],
  )

  if (rows.length === 0) return null

  const list = (
    <PinnedAgentList
      rows={rows}
      creatingId={creatingId}
      onOpen={openNewChat}
      onUnpin={handleUnpin}
    />
  )

  if (rail) {
    const label = t('actors.type.agent', 'Agent')
    const stack = rows.slice(0, 3)
    return (
      <div data-testid="pinned-agents-nav" data-mode="rail">
        <Popover open={open} onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              title={label}
              className={cn(
                'flex w-full shrink-0 cursor-pointer items-center rounded-lg text-[13px] transition-[background-color,box-shadow,color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                navRowBox(mode),
                open
                  ? 'bg-black/[0.04] font-normal text-ink-2'
                  : 'font-normal text-ink-2 hover:bg-black/[0.04]',
              )}
              data-testid="pinned-agents-rail-entry"
            >
              <span
                className="relative h-5 w-[26px] shrink-0"
                aria-hidden
              >
                {stack.map((actor, i) => {
                  const colors = actorAvatarColor(actor.id)
                  const initial = actor.display_name?.trim().slice(0, 1).toUpperCase() || '?'
                  return (
                    <span
                      key={actor.id}
                      className="absolute top-0 flex h-[18px] w-[18px] items-center justify-center rounded-[4px] text-[9px] font-bold text-white ring-[1.5px] ring-coral"
                      style={{
                        left: i * 6,
                        zIndex: stack.length - i,
                        backgroundColor: colors.bg,
                        color: colors.fg,
                      }}
                    >
                      {initial}
                    </span>
                  )
                })}
              </span>
              <span className={navRowLabel(mode)}>{label}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="right"
            align="start"
            sideOffset={12}
            {...contentProps}
            className={cn(
              'w-[220px] rounded-xl border-black/[0.06] bg-sidebar p-1.5 shadow-[0_8px_24px_-8px_rgba(28,27,25,0.22)]',
              // Portaled outside the sidebar tree, so inherit the same pointer rules.
              SIDEBAR_INTERACTIVE_CURSOR,
            )}
          >
            <div className="px-2 pb-1 pt-0.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
              {label}
            </div>
            {list}
          </PopoverContent>
        </Popover>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-col" data-testid="pinned-agents-nav" data-mode="list">
      <div className="flex items-center gap-1 px-[9px] pb-0.5 pt-1">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
          {t('actors.type.agent', 'Agent')}
        </span>
      </div>
      {list}
    </div>
  )
}

function PinnedAgentList({
  rows,
  creatingId,
  onOpen,
  onUnpin,
}: {
  rows: ActorRow[]
  creatingId: string | null
  onOpen: (agentId: string, displayName: string) => void
  onUnpin: (agentId: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-0.5">
      {rows.map((actor) => {
        const colors = actorAvatarColor(actor.id)
        const initial = actor.display_name?.trim().slice(0, 1).toUpperCase() || '?'
        const busy = creatingId === actor.id
        return (
          <div
            key={actor.id}
            className="group/pinned-agent relative flex w-full items-center gap-2 rounded-lg px-[9px] py-[6px] hover:bg-black/[0.04]"
          >
            <button
              type="button"
              disabled={creatingId !== null}
              title={t('sidebar.pinnedAgentNewChat', 'New chat')}
              onClick={() => onOpen(actor.id, actor.display_name)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left disabled:cursor-not-allowed disabled:opacity-50"
              data-testid={`pinned-agent-${actor.id}`}
            >
              <span
                className="relative flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] text-[11px] font-bold text-white ring-[1.5px] ring-coral"
                style={{ backgroundColor: colors.bg, color: colors.fg }}
                aria-hidden
              >
                {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : initial}
              </span>
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-foreground">
                {actor.display_name}
              </span>
            </button>
            <button
              type="button"
              title={t('sidebar.unpinAgent', 'Unpin')}
              aria-label={t('sidebar.unpinAgent', 'Unpin')}
              onClick={() => onUnpin(actor.id)}
              className={cn(
                'inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground',
                'opacity-0 transition-opacity group-hover/pinned-agent:opacity-100 group-focus-within/pinned-agent:opacity-100',
                'hover:bg-paper hover:text-foreground hover:shadow-[0_0_0_1px_rgba(26,26,20,0.08)]',
              )}
            >
              <Pin className="h-3.5 w-3.5 fill-current" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
