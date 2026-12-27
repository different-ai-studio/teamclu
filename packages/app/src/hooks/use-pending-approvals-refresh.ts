import { useEffect } from 'react'
import { usePendingApprovalsStore } from '@/stores/pending-approvals-store'

export const PENDING_APPROVALS_REFRESH_MS = 60_000
/** Switching windows back and forth should not send a request each time. */
const FOCUS_REFRESH_MIN_GAP_MS = 5_000

/**
 * Keep the approvals waiting for this person current while the app is open.
 * It also runs with the window in the background: that is when a reminder
 * matters most. `userId` is part of the key because another account in the same
 * team has a different list.
 */
export function usePendingApprovalsRefresh(teamId: string | null, userId: string | null): void {
  useEffect(() => {
    if (!teamId || !userId) return
    let lastAt = 0
    const refresh = () => {
      lastAt = Date.now()
      void usePendingApprovalsStore.getState().load(teamId)
    }
    const onReturn = () => {
      if (document.visibilityState === 'hidden') return
      if (Date.now() - lastAt < FOCUS_REFRESH_MIN_GAP_MS) return
      refresh()
    }

    refresh()
    const timer = setInterval(refresh, PENDING_APPROVALS_REFRESH_MS)
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
      usePendingApprovalsStore.getState().reset()
    }
  }, [teamId, userId])
}
