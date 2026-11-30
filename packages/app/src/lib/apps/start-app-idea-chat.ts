import { createQuickSession, type QuickSessionFailureReason } from '@/lib/session/create-quick-session'
import { composerDraftKey, useComposerDraftStore } from '@/stores/composer-draft-store'
import { useUIStore } from '@/stores/ui'

type Outcome = { ok: true } | { ok: false; reason: QuickSessionFailureReason }

/**
 * Open a new chat with the default agent, its composer already holding a
 * request to build an app.
 *
 * Filled in, not sent: the example is a starting point the person will often
 * want to bend to their own case, and sending on one click would have the
 * agent create a real app from a sentence nobody chose to send.
 */
export async function startAppIdeaChat(prompt: string): Promise<Outcome> {
  const result = await createQuickSession()
  if (!result.ok) return { ok: false, reason: result.reason }
  // A draft has no session yet, so it types into the unbound key.
  useComposerDraftStore.getState().setText(composerDraftKey(null), prompt)
  useUIStore.getState().requestComposerFocus()
  return { ok: true }
}
