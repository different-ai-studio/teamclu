import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import type { AppTarget } from '@/lib/apps/environment-target'

/** Nested tools (SQL, metrics, output) inherit the verified tab selection. */
export const PanelTarget = createContext<AppTarget | null>(null)

export function usePanelTarget(appId: string) {
  const target = useContext(PanelTarget)
  if (target && target.appId !== appId) throw new Error('Conflicting application target')
  return target ?? appId
}

/** Selection/account changes unmount the keyed panel. Suppress stale global
 * effects (toasts, signed links, refreshes) too, including A → B → A. */
export function usePanelActive() {
  const active = useRef(true)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  return active
}
