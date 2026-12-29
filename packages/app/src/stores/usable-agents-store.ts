import * as React from 'react'
import { create } from 'zustand'
import { getBackend } from '@/lib/backend'
import type { ConnectedAgentRow } from '@/lib/backend/types'
import { useActorDirectoryStore, type ActorRow } from '@/stores/actor-directory-store'

/**
 * Which team agents the signed-in member may use.
 *
 * The connected-agents list carries the caller's level on every agent and
 * leaves out restricted agents they cannot use. The actor directory and the
 * session rosters do not: everyone in the team still sees a restricted agent
 * there. Pickers built on those ask here before offering a team agent.
 *
 * Only a convenience. The Cloud API refuses the message or the seat either way,
 * so an answer that is missing or stale offers the agent rather than hiding it.
 */

const STALE_AFTER_MS = 60_000

interface TeamSlice {
  /** Agent ids the caller may prompt; null until the first answer. */
  usable: ReadonlySet<string> | null
  /** Agent ids whose access rules the caller may edit (`can_manage`). */
  manageable: ReadonlySet<string>
  fetchedAt: number
  loading: boolean
}

const NO_IDS: ReadonlySet<string> = new Set()

interface UsableAgentsState {
  byTeam: Record<string, TeamSlice>
  ensure: (teamId: string) => void
  refresh: (teamId: string) => Promise<void>
}

export function usableAgentIds(rows: ConnectedAgentRow[]): Set<string> {
  const ids = new Set<string>()
  for (const row of rows) {
    const id = row.agent_id || row.id
    if (row.permission_level === 'prompt' || row.permission_level === 'admin' || row.is_owner) ids.add(id)
  }
  return ids
}

export function manageableAgentIds(rows: ConnectedAgentRow[]): Set<string> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.can_manage || row.is_owner) ids.add(row.agent_id || row.id)
  }
  return ids
}

/**
 * Team agents in the directory that the caller may not use. A personal agent
 * is never in it: it stays its owner's, and nothing here changes that.
 */
export function unusableTeamAgentIds(
  actors: ReadonlyArray<Pick<ActorRow, 'id' | 'actor_type' | 'visibility'>>,
  usable: ReadonlySet<string> | null,
): Set<string> {
  const out = new Set<string>()
  if (!usable) return out
  for (const actor of actors) {
    if (actor.actor_type === 'agent' && actor.visibility === 'team' && !usable.has(actor.id)) {
      out.add(actor.id)
    }
  }
  return out
}

export const useUsableAgentsStore = create<UsableAgentsState>((set, get) => ({
  byTeam: {},
  ensure: (teamId) => {
    const slice = get().byTeam[teamId]
    if (slice?.loading) return
    if (slice?.usable && Date.now() - slice.fetchedAt < STALE_AFTER_MS) return
    void get().refresh(teamId)
  },
  refresh: async (teamId) => {
    const prev: TeamSlice = get().byTeam[teamId] ?? { usable: null, manageable: NO_IDS, fetchedAt: 0, loading: false }
    set((s) => ({ byTeam: { ...s.byTeam, [teamId]: { ...prev, loading: true } } }))
    try {
      const rows = await getBackend().actors.listConnectedAgents(teamId)
      const next: TeamSlice = {
        usable: usableAgentIds(rows),
        manageable: manageableAgentIds(rows),
        fetchedAt: Date.now(),
        loading: false,
      }
      set((s) => ({ byTeam: { ...s.byTeam, [teamId]: next } }))
    } catch (err) {
      console.warn('[usable-agents] connected agents read failed', err)
      set((s) => ({ byTeam: { ...s.byTeam, [teamId]: { ...prev, loading: false } } }))
    }
  },
}))

/** Ids of team agents the caller may not use, for filtering a picker. */
export function useUnusableTeamAgentIds(teamId: string | null, active = true): ReadonlySet<string> {
  const ensure = useUsableAgentsStore((s) => s.ensure)
  const ensureDirectory = useActorDirectoryStore((s) => s.ensure)
  const usable = useUsableAgentsStore((s) => (teamId ? s.byTeam[teamId]?.usable ?? null : null))
  const actors = useActorDirectoryStore((s) => (teamId ? s.byTeam[teamId]?.actors : undefined))
  React.useEffect(() => {
    if (!teamId || !active) return
    ensure(teamId)
    ensureDirectory(teamId)
  }, [teamId, active, ensure, ensureDirectory])
  return React.useMemo(() => unusableTeamAgentIds(actors ?? [], usable), [actors, usable])
}

/**
 * Whether to offer 「权限」 on an agent row. The connected list leaves out a
 * restricted agent its reader cannot use, and a team owner/admin who manages
 * it without using it is such a reader — so their role answers for team agents
 * the list did not return. The panel's own read has the final say.
 */
export function canOpenAgentAccess(
  agent: Pick<ActorRow, 'id' | 'visibility' | 'owner_member_id'>,
  manageable: ReadonlySet<string>,
  ctx: { currentMemberId: string | null; canManageTeam: boolean },
): boolean {
  if (manageable.has(agent.id)) return true
  if (agent.visibility === 'team') return ctx.canManageTeam
  if (agent.visibility === 'personal') return !!ctx.currentMemberId && agent.owner_member_id === ctx.currentMemberId
  return false
}

/** Ids of agents whose access rules the caller may edit, as the connected list reports them. */
export function useManageableAgentIds(teamId: string | null): ReadonlySet<string> {
  const ensure = useUsableAgentsStore((s) => s.ensure)
  const manageable = useUsableAgentsStore((s) => (teamId ? s.byTeam[teamId]?.manageable : undefined))
  React.useEffect(() => {
    if (teamId) ensure(teamId)
  }, [teamId, ensure])
  return manageable ?? NO_IDS
}
