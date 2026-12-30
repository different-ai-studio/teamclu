/**
 * Lightweight session-scoped bridge so interactive dynamic UI cards (#2814)
 * and the right-hand App side panel (#2816) can send structured follow-up
 * actions back into the active chat session without deep prop-drilling.
 */

export type DynamicUISessionSender = (text: string) => Promise<void> | void

const senders = new Map<string, DynamicUISessionSender>()
let activeFallbackSessionId: string | null = null

export function registerDynamicUISessionSender(
  sessionId: string,
  sender: DynamicUISessionSender,
): () => void {
  senders.set(sessionId, sender)
  activeFallbackSessionId = sessionId
  return () => {
    if (senders.get(sessionId) === sender) {
      senders.delete(sessionId)
    }
    if (activeFallbackSessionId === sessionId) {
      const remaining = [...senders.keys()]
      activeFallbackSessionId = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
  }
}

export async function dispatchDynamicUIActionToSession(
  sessionId: string | null | undefined,
  text: string,
): Promise<boolean> {
  const key = sessionId || activeFallbackSessionId
  if (!key) return false
  const sender = senders.get(key)
  if (!sender) return false
  await sender(text)
  return true
}

/**
 * Format a structured user action from a dynamic UI card or App Side Panel
 * into a concise, human-readable + machine-parseable message for the Agent.
 */
export function formatDynamicUIActionMessage(input: {
  source: "dynamic_ui" | "app_panel"
  action: string
  cardId?: string
  appSlug?: string
  viewId?: string
  payload?: Record<string, unknown>
}): string {
  const label =
    input.source === "app_panel"
      ? `[App操作:${input.appSlug ?? "app"}/${input.viewId ?? "view"}] ${input.action}`
      : `[组件操作] ${input.action}`
  const data = input.payload && Object.keys(input.payload).length > 0
    ? `\n\`\`\`json\n${JSON.stringify(
        {
          source: input.source,
          action: input.action,
          ...(input.cardId ? { cardId: input.cardId } : {}),
          ...(input.appSlug ? { appSlug: input.appSlug } : {}),
          ...(input.viewId ? { viewId: input.viewId } : {}),
          data: input.payload,
        },
        null,
        2,
      )}\n\`\`\``
    : ""
  return `${label}${data}`
}
