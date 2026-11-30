import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  createQuickSession,
  describeQuickSessionFailure,
  type QuickSessionFailureReason,
} from '@/lib/session/create-quick-session'
import { composerDraftKey, useComposerDraftStore } from '@/stores/composer-draft-store'
import { useUIStore } from '@/stores/ui'

type Outcome = { ok: true } | { ok: false; reason: QuickSessionFailureReason }

/**
 * Open a new chat with the default agent, its composer already holding a
 * request.
 *
 * Filled in, not sent: the empty states that call this offer examples, which
 * people usually want to bend to their own case — and sending on one click
 * would have the agent go and build something from a sentence nobody chose
 * to send.
 */
export async function startPrefilledChat(prompt: string): Promise<Outcome> {
  const result = await createQuickSession()
  if (!result.ok) return { ok: false, reason: result.reason }
  // A draft has no session yet, so it types into the unbound key.
  useComposerDraftStore.getState().setText(composerDraftKey(null), prompt)
  useUIStore.getState().requestComposerFocus()
  return { ok: true }
}

/**
 * [[startPrefilledChat]] for a button: one at a time, and a failure shown as
 * the same toast the rail's 新聊天 shows — including the way to set a default
 * agent when there is none.
 */
export function usePrefilledChatStarter(): {
  starting: boolean
  start: (prompt: string) => Promise<void>
} {
  const { t } = useTranslation()
  const [starting, setStarting] = React.useState(false)
  const busyRef = React.useRef(false)
  const start = React.useCallback(
    async (prompt: string) => {
      if (busyRef.current) return
      busyRef.current = true
      setStarting(true)
      try {
        const result = await startPrefilledChat(prompt)
        if (result.ok) return
        const { title, description } = describeQuickSessionFailure(result.reason, t)
        const { toast } = await import('sonner')
        toast.error(title, {
          description,
          ...(result.reason === 'no_agent'
            ? {
                action: {
                  label: t('chat.quickSessionSetDefaultAgent', 'Set default agent'),
                  onClick: () => useUIStore.getState().openSettings('daemonGeneral'),
                },
              }
            : {}),
        })
      } finally {
        busyRef.current = false
        setStarting(false)
      }
    },
    [t],
  )
  return { starting, start }
}
