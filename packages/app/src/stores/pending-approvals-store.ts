import { create } from 'zustand'
import { getBackend } from '@/lib/backend'
import { announceNewApprovals } from '@/lib/approvals/announce'
import type { ApprovalRequest } from '@/lib/backend/cloud-api/approvals'

interface PendingApprovalsState {
  teamId: string | null
  /** Null until this team's first answer arrives. A failed refresh keeps the last answer. */
  items: ApprovalRequest[] | null
  error: string | null
  load: (teamId: string) => Promise<void>
  /** Forget everything, e.g. when the account or the team changes. */
  reset: () => void
}

// Only the newest request may write: a poll that started before a decision
// would otherwise bring the decided request back.
let latest = 0
// Ids already shown or announced. Null until a first answer sets the baseline:
// what was waiting before the app opened is counted, not announced.
let known: Set<string> | null = null

export const usePendingApprovalsStore = create<PendingApprovalsState>((set, get) => ({
  teamId: null,
  items: null,
  error: null,

  load: async (teamId) => {
    if (get().teamId !== teamId) {
      get().reset()
      set({ teamId })
    }
    const ticket = ++latest
    try {
      const items = await getBackend().approvals.listRequests(teamId, 'to_approve')
      if (ticket !== latest) return
      const seen = known
      const fresh = seen ? items.filter((item) => !seen.has(item.id)) : []
      known = new Set([...(seen ?? []), ...items.map((item) => item.id)])
      set({ items, error: null })
      if (fresh.length > 0) void announceNewApprovals(fresh)
    } catch (e) {
      if (ticket !== latest) return
      set({ error: e instanceof Error ? e.message : String(e) })
    }
  },

  reset: () => {
    latest += 1
    known = null
    set({ teamId: null, items: null, error: null })
  },
}))
