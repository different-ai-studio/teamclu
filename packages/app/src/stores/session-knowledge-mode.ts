import { create } from 'zustand'

import { getBackend } from '@/lib/backend/provider'

/** Whether agents in a session look things up in the team library. */
export type SessionKnowledgeMode = 'auto' | 'off'

interface SessionKnowledgeModeState {
  /** Absent until loaded, and for servers that do not have the setting. */
  bySession: Record<string, SessionKnowledgeMode>
  load: (sessionId: string) => Promise<void>
  /** Shared by everyone in the session. Rejects, and restores, on failure. */
  setMode: (sessionId: string, mode: SessionKnowledgeMode) => Promise<void>
}

/** Bumped by every change, so a slow load cannot undo a newer choice. */
const revisions = new Map<string, number>()

export const useSessionKnowledgeModeStore = create<SessionKnowledgeModeState>((set, get) => ({
  bySession: {},
  load: async (sessionId) => {
    const revision = revisions.get(sessionId) ?? 0
    const session = await getBackend().sessions.getSession(sessionId)
    const mode = session?.knowledge_mode
    if (!mode || (revisions.get(sessionId) ?? 0) !== revision) return
    set({ bySession: { ...get().bySession, [sessionId]: mode } })
  },
  setMode: async (sessionId, mode) => {
    const previous = get().bySession[sessionId]
    // Sent even when it looks unchanged: someone else may have switched it since
    // this was loaded.
    const revision = (revisions.get(sessionId) ?? 0) + 1
    revisions.set(sessionId, revision)
    set({ bySession: { ...get().bySession, [sessionId]: mode } })
    try {
      await getBackend().sessions.setSessionKnowledgeMode(sessionId, mode)
    } catch (error) {
      if (previous && revisions.get(sessionId) === revision) {
        set({ bySession: { ...get().bySession, [sessionId]: previous } })
      }
      throw error
    }
  },
}))
