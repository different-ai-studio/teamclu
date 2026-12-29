import { create } from 'zustand'

/**
 * The last send in each session that the Cloud API refused because a
 * mentioned team agent is not one the sender may use. Shown above that
 * session's composer until the next send there, or until dismissed.
 */
export interface AgentNotPermittedNotice {
  messageId: string
  agentIds: string[]
  agentNames: string[]
}

interface AgentNotPermittedState {
  bySession: Record<string, AgentNotPermittedNotice>
  show: (sessionId: string, notice: AgentNotPermittedNotice) => void
  clear: (sessionId: string) => void
}

// What the composer held when each recent message was sent. The outbox entry
// keeps only the expanded outgoing text (mention instructions, skill chips),
// which is not what the user typed and not what they should get back.
const sentDrafts = new Map<string, string>()
const MAX_SENT_DRAFTS = 50

export function rememberSentDraft(messageId: string, text: string): void {
  if (!text.trim()) return
  sentDrafts.delete(messageId)
  sentDrafts.set(messageId, text)
  while (sentDrafts.size > MAX_SENT_DRAFTS) {
    const oldest = sentDrafts.keys().next().value
    if (oldest === undefined) break
    sentDrafts.delete(oldest)
  }
}

export function takeSentDraft(messageId: string): string | null {
  const text = sentDrafts.get(messageId) ?? null
  sentDrafts.delete(messageId)
  return text
}

export const useAgentNotPermittedStore = create<AgentNotPermittedState>((set, get) => ({
  bySession: {},
  show: (sessionId, notice) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: notice } })),
  clear: (sessionId) => {
    if (!get().bySession[sessionId]) return
    set((s) => {
      const next = { ...s.bySession }
      delete next[sessionId]
      return { bySession: next }
    })
  },
}))
