import { create } from "zustand"

/**
 * Per-card interactive state store (#2814).
 *
 * Inspired by Tambo's Interactable Components: a card identified by `cardId`
 * keeps its mutable state across re-renders and can be patched in-place by
 * follow-up agent updates or local action chains without duplicating cards
 * in the chat thread.
 */
interface DynamicUICardStateStore {
  byCardId: Record<string, Record<string, unknown>>
  setCardState: (cardId: string, state: Record<string, unknown>) => void
  patchCardState: (cardId: string, patch: Record<string, unknown>) => void
  setPath: (cardId: string, path: string, value: unknown) => void
  clearCardState: (cardId: string) => void
}

function normalizePath(path: string): string {
  return path.startsWith("/") ? path.slice(1) : path
}

export const useDynamicUICardStateStore = create<DynamicUICardStateStore>((set) => ({
  byCardId: {},
  setCardState: (cardId, nextState) =>
    set((s) => ({
      byCardId: { ...s.byCardId, [cardId]: { ...nextState } },
    })),
  patchCardState: (cardId, patch) =>
    set((s) => ({
      byCardId: {
        ...s.byCardId,
        [cardId]: { ...(s.byCardId[cardId] ?? {}), ...patch },
      },
    })),
  setPath: (cardId, path, value) =>
    set((s) => {
      const clean = normalizePath(path)
      return {
        byCardId: {
          ...s.byCardId,
          [cardId]: { ...(s.byCardId[cardId] ?? {}), [clean]: value },
        },
      }
    }),
  clearCardState: (cardId) =>
    set((s) => {
      if (!(cardId in s.byCardId)) return s
      const next = { ...s.byCardId }
      delete next[cardId]
      return { byCardId: next }
    }),
}))
