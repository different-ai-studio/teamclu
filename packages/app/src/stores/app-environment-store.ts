import { create } from 'zustand'
import { getBackend } from '@/lib/backend'
import type { AppRow } from '@/lib/backend/types'
import type { EnvironmentPage } from '@/lib/apps/environment-target'
import { isSelectable, resolveSelection } from '@/lib/apps/environment-selection'

export interface EnvironmentScope {
  /** Deployment, account and team from the app list's cache key. */
  accountKey: string
  teamId: string
  appId: string
}

export function environmentKey({ accountKey, teamId, appId }: EnvironmentScope) {
  return JSON.stringify([accountKey, teamId, appId])
}

interface Entry {
  request: number
  page: EnvironmentPage | null
  selectedId: string | null
  /** Only deliberate picker selections override the work default. */
  explicitId: string | null
  detail: AppRow | null
  status: 'loading' | 'ready' | 'unavailable'
  requireChoice: boolean
}

interface Navigation {
  entries: Record<string, Entry>
  reload: (scope: EnvironmentScope) => Promise<void>
  select: (scope: EnvironmentScope, id: string) => Promise<void>
  observe: (scope: EnvironmentScope) => () => void
  refreshObserved: (scope: EnvironmentScope) => void
  clear: (scope?: EnvironmentScope) => void
}

interface EnvironmentReader {
  listAppEnvironments(appId: string): Promise<EnvironmentPage>
  getApp(appId: string, options: { appEnvironmentId: string }): Promise<AppRow | null>
}

// Only the selected detail is retained. Changing IDs evicts the old row before
// the request starts. Even A → B → A must reject the first A's late response.
export function createAppEnvironmentStore(reader: () => EnvironmentReader = () => getBackend().apps) {
  let sequence = 0
  const observers = new Map<string, { count: number; refresh: () => void }>()
  return create<Navigation>((set, get) => {
    const put = (key: string, entry: Entry) =>
      set(state => ({ entries: { ...state.entries, [key]: entry } }))

    async function read(scope: EnvironmentScope, explicitId?: string) {
      const key = environmentKey(scope)
      const previous = get().entries[key]
      const cached = previous?.page
      if (explicitId !== undefined && (!cached || !resolveSelection('open', explicitId, cached))) return
      // An initially displayed access default is not a work choice until clicked.
      // Preserve the verified detail, draft and request generation on activation.
      if (explicitId && previous?.selectedId === explicitId && previous.status === 'ready' && previous.detail) {
        if (previous.explicitId !== explicitId) put(key, { ...previous, explicitId })
        return
      }
      const request = ++sequence
      const current = () => get().entries[key]?.request === request
      const selectedId = explicitId ?? previous?.selectedId ?? null
      const requireChoice = !explicitId && !!previous?.requireChoice
      const pending: Entry = {
        request, selectedId, requireChoice, status: 'loading', detail: null,
        explicitId: explicitId ?? previous?.explicitId ?? null,
        page: explicitId ? cached : null,
      }
      put(key, pending)
      try {
        const backend = reader()
        const result = pending.page ?? await backend.listAppEnvironments(scope.appId)
        if (!current()) return
        const page = { ...result, items: result.items.filter(isSelectable) }
        const id = requireChoice ? null : resolveSelection('open', selectedId, page)
        if (!id) {
          put(key, { ...pending, page, selectedId: null, requireChoice: true, status: 'ready' })
          return
        }
        put(key, { ...pending, page, selectedId: id })
        const detail = await backend.getApp(scope.appId, { appEnvironmentId: id })
        if (!current()) return
        if (!detail || detail.id !== scope.appId || detail.teamId !== scope.teamId ||
            detail.appEnvironmentId !== id || ('frozen' in detail && detail.frozen)) {
          throw new Error('Unavailable environment')
        }
        put(key, { ...pending, page, selectedId: id, detail, status: 'ready' })
      } catch {
        if (current()) put(key, {
          request, page: null, detail: null, selectedId: null, explicitId: pending.explicitId, requireChoice: true, status: 'unavailable',
        })
      }
    }

    return {
      entries: {},
      reload: scope => read(scope),
      select: read,
      observe(scope) {
        const key = environmentKey(scope)
        const observer = observers.get(key) ?? { count: 0, refresh: () => void read(scope) }
        observer.count++
        if (observer.count === 1) {
          observers.set(key, observer)
          window.addEventListener('focus', observer.refresh)
          observer.refresh()
        }
        return () => {
          if (--observer.count) return
          observers.delete(key)
          window.removeEventListener('focus', observer.refresh)
          const entry = get().entries[key]
          // Keep the window's choice, release data and invalidate in-flight reads.
          if (entry) put(key, { ...entry, request: ++sequence, page: null, detail: null, status: 'loading' })
        }
      },
      refreshObserved(scope) {
        observers.get(environmentKey(scope))?.refresh()
      },
      clear(scope) {
        if (!scope) return set({ entries: {} })
        const entries = { ...get().entries }
        delete entries[environmentKey(scope)]
        set({ entries })
      },
    }
  })
}

export const useAppEnvironmentStore = createAppEnvironmentStore()
