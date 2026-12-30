import { create } from 'zustand'
import { getBackend } from '@/lib/backend/provider'
import type {
  CoreMemoryBudget,
  MemoryApproveInput,
  MemoryCategory,
  MemoryCandidate,
  MemoryItem,
  MemoryProposeInput,
  MemoryProposeResponse,
  MemoryStatus,
  TeamMemoriesBackend,
} from '@/lib/backend/cloud-api/team-memories'

function requireTeamMemoriesBackend(): TeamMemoriesBackend {
  const api = getBackend().teamMemories
  if (!api) throw new Error('Team Memories backend is not configured')
  return api
}

interface TeamMemoryState {
  teamId: string | null
  items: MemoryItem[]
  candidates: MemoryCandidate[]
  coreBudget: CoreMemoryBudget
  loading: boolean
  candidatesLoading: boolean
  error: string | null
  /** Consecutive candidate ignores per session for client-side backoff hint. */
  sessionIgnoreStreak: Record<string, number>

  reset(): void
  refresh(
    teamId: string,
    opts?: { status?: MemoryStatus | 'all'; scope?: 'team' | 'personal'; q?: string },
  ): Promise<void>
  refreshCandidates(teamId: string, sessionId?: string): Promise<void>
  propose(teamId: string, input: MemoryProposeInput): Promise<MemoryProposeResponse>
  approveCandidate(
    teamId: string,
    candidateId: string,
    input?: MemoryApproveInput,
  ): Promise<{ memory: MemoryItem; supersededMemory: MemoryItem | null }>
  rejectCandidate(teamId: string, candidateId: string, sessionId?: string | null): Promise<void>
  createMemory(
    teamId: string,
    input: { content: string; scope?: 'team' | 'personal'; category?: MemoryCategory; pinned?: boolean },
  ): Promise<MemoryItem>
  updateMemory(
    teamId: string,
    memoryId: string,
    patch: {
      content?: string
      scope?: 'team' | 'personal'
      category?: MemoryCategory
      pinned?: boolean
      status?: MemoryStatus
    },
  ): Promise<MemoryItem>
  archiveMemory(teamId: string, memoryId: string): Promise<MemoryItem>
  undoApproved(teamId: string, memoryId: string, restoredSupersededId?: string | null): Promise<void>
}

const EMPTY_BUDGET: CoreMemoryBudget = {
  pinnedTokenUsage: 0,
  tokenCount: 0,
  tokenBudget: 1500,
  etag: '',
}

export const useTeamMemoryStore = create<TeamMemoryState>((set, get) => ({
  teamId: null,
  items: [],
  candidates: [],
  coreBudget: EMPTY_BUDGET,
  loading: false,
  candidatesLoading: false,
  error: null,
  sessionIgnoreStreak: {},

  reset() {
    set({
      teamId: null,
      items: [],
      candidates: [],
      coreBudget: EMPTY_BUDGET,
      loading: false,
      candidatesLoading: false,
      error: null,
      sessionIgnoreStreak: {},
    })
  },

  async refresh(teamId, opts = {}) {
    if (!teamId) return
    set({ loading: true, error: null, teamId })
    try {
      const res = await requireTeamMemoriesBackend().list(teamId, {
        status: opts.status ?? 'active',
        scope: opts.scope,
        q: opts.q,
      })
      set({
        items: res.items ?? [],
        coreBudget: res.coreBudget ?? EMPTY_BUDGET,
        loading: false,
      })
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  async refreshCandidates(teamId, sessionId) {
    if (!teamId) return
    set({ candidatesLoading: true, teamId })
    try {
      const res = await requireTeamMemoriesBackend().listCandidates(teamId, {
        sessionId,
        status: 'pending',
      })
      const incoming = res.candidates ?? []
      if (sessionId) {
        // Merge session-scoped candidates without clobbering other pending candidates.
        const others = get().candidates.filter((c) => c.sessionId !== sessionId)
        set({ candidates: [...incoming, ...others], candidatesLoading: false })
      } else {
        set({ candidates: incoming, candidatesLoading: false })
      }
    } catch {
      set({ candidatesLoading: false })
    }
  },

  async propose(teamId, input) {
    const res = await requireTeamMemoriesBackend().propose(teamId, input)
    if (res.candidate) {
      set((s) => ({
        candidates: [res.candidate!, ...s.candidates.filter((c) => c.id !== res.candidate!.id)],
      }))
    }
    if (res.memory) {
      set((s) => ({
        items: [res.memory!, ...s.items.filter((m) => m.id !== res.memory!.id)],
      }))
    }
    return res
  },

  async approveCandidate(teamId, candidateId, input) {
    const res = await requireTeamMemoriesBackend().approveCandidate(teamId, candidateId, input)
    set((s) => {
      const nextItems = [
        res.memory,
        ...s.items
          .filter((m) => m.id !== res.memory.id)
          .filter((m) => m.id !== res.supersededMemory?.id),
      ]
      return {
        items: nextItems,
        candidates: s.candidates.filter((c) => c.id !== candidateId),
      }
    })
    void get().refresh(teamId)
    return res
  },

  async rejectCandidate(teamId, candidateId, sessionId) {
    await requireTeamMemoriesBackend().rejectCandidate(teamId, candidateId)
    set((s) => {
      const nextStreak = { ...s.sessionIgnoreStreak }
      if (sessionId) {
        nextStreak[sessionId] = (nextStreak[sessionId] ?? 0) + 1
      }
      return {
        candidates: s.candidates.filter((c) => c.id !== candidateId),
        sessionIgnoreStreak: nextStreak,
      }
    })
  },

  async createMemory(teamId, input) {
    const res = await requireTeamMemoriesBackend().create(teamId, input)
    set((s) => ({
      items: [res.memory, ...s.items.filter((m) => m.id !== res.memory.id)],
    }))
    void get().refresh(teamId)
    return res.memory
  },

  async updateMemory(teamId, memoryId, patch) {
    const res = await requireTeamMemoriesBackend().patch(teamId, memoryId, patch)
    set((s) => ({
      items: s.items.map((m) => (m.id === memoryId ? res.memory : m)),
    }))
    void get().refresh(teamId)
    return res.memory
  },

  async archiveMemory(teamId, memoryId) {
    const res = await requireTeamMemoriesBackend().archive(teamId, memoryId)
    set((s) => ({
      items: s.items.filter((m) => m.id !== memoryId),
    }))
    void get().refresh(teamId)
    return res.memory
  },

  async undoApproved(teamId, memoryId, restoredSupersededId) {
    await requireTeamMemoriesBackend().archive(teamId, memoryId)
    if (restoredSupersededId) {
      await requireTeamMemoriesBackend().patch(teamId, restoredSupersededId, { status: 'active' })
    }
    await get().refresh(teamId)
  },
}))
