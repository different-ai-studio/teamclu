import { create } from 'zustand'
import {
  loadPinnedAgentIds,
  savePinnedAgentIds,
  MAX_PINNED_AGENTS,
} from '@/stores/pinned-agents'

export type PinAgentResult =
  | { ok: true }
  | { ok: false; reason: 'full' | 'already' | 'no_team' }

interface PinnedAgentsState {
  teamId: string | null
  /** Agent ids in pin order (earliest pin first). */
  pinnedIds: string[]
  /** Reload from localStorage for the active team. */
  hydrate: (teamId: string | null) => void
  /**
   * Drop pins that are no longer in the known agent set (removed / left the
   * team). Call only against a populated directory snapshot — never an empty
   * cold-start list — so we do not wipe pins before actors load.
   */
  reconcile: (teamId: string, knownAgentIds: Iterable<string>) => void
  /** Append agent to the end when under the cap. */
  pin: (teamId: string, agentId: string) => PinAgentResult
  unpin: (teamId: string, agentId: string) => void
  isPinned: (agentId: string) => boolean
}

export const usePinnedAgentsStore = create<PinnedAgentsState>((set, get) => ({
  teamId: null,
  pinnedIds: [],

  hydrate: (teamId) => {
    const next = teamId?.trim() || null
    set({
      teamId: next,
      pinnedIds: next ? loadPinnedAgentIds(next) : [],
    })
  },

  reconcile: (teamId, knownAgentIds) => {
    const key = teamId.trim()
    if (!key) return

    const known = knownAgentIds instanceof Set
      ? knownAgentIds
      : new Set(Array.from(knownAgentIds, (id) => id.trim()).filter(Boolean))
    // Empty known set is indistinguishable from "directory not loaded yet".
    if (known.size === 0) return

    const state = get()
    const current =
      state.teamId === key ? state.pinnedIds : loadPinnedAgentIds(key)
    if (current.length === 0) return

    const next = current.filter((id) => known.has(id))
    if (next.length === current.length) return

    savePinnedAgentIds(key, next)
    set({ teamId: key, pinnedIds: next })
  },

  pin: (teamId, agentId) => {
    const key = teamId.trim()
    const id = agentId.trim()
    if (!key || !id) return { ok: false, reason: 'no_team' }

    const state = get()
    const current =
      state.teamId === key ? state.pinnedIds : loadPinnedAgentIds(key)

    if (current.includes(id)) return { ok: false, reason: 'already' }
    if (current.length >= MAX_PINNED_AGENTS) return { ok: false, reason: 'full' }

    const next = [...current, id]
    savePinnedAgentIds(key, next)
    set({ teamId: key, pinnedIds: next })
    return { ok: true }
  },

  unpin: (teamId, agentId) => {
    const key = teamId.trim()
    const id = agentId.trim()
    if (!key || !id) return

    const state = get()
    const current =
      state.teamId === key ? state.pinnedIds : loadPinnedAgentIds(key)
    if (!current.includes(id)) return

    const next = current.filter((x) => x !== id)
    savePinnedAgentIds(key, next)
    set({ teamId: key, pinnedIds: next })
  },

  isPinned: (agentId) => get().pinnedIds.includes(agentId),
}))
