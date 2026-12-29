import { create } from 'zustand'

interface AppDeployRequestState {
  pendingByAppId: Record<string, true>
  begin: (appId: string) => boolean
  finish: (appId: string) => void
}

export const useAppDeployRequestStore = create<AppDeployRequestState>((set, get) => ({
  pendingByAppId: {},
  begin: (appId) => {
    const { pendingByAppId } = get()
    if (pendingByAppId[appId]) return false
    set({ pendingByAppId: { ...pendingByAppId, [appId]: true } })
    return true
  },
  finish: (appId) => set(({ pendingByAppId }) => {
    const remaining = { ...pendingByAppId }
    delete remaining[appId]
    return { pendingByAppId: remaining }
  }),
}))

export function deployRequestKey(appId: string, appEnvironmentId?: string, sessionId?: string | null) {
  return appEnvironmentId ? JSON.stringify([appId, appEnvironmentId, sessionId]) : appId
}

export function useAppDeployRequestPending(appId: string, appEnvironmentId?: string, sessionId?: string | null): boolean {
  const key = deployRequestKey(appId, appEnvironmentId, sessionId)
  return useAppDeployRequestStore(state => state.pendingByAppId[key] === true)
}
