import type { AppsBackend } from '@/lib/backend/types'
import type { AppTarget } from './environment-target'

export interface VariableCopy {
  source: AppTarget
  destination: AppTarget
  keys: string[]
  versions: ReadonlyMap<string, string>
}

/** Reuse the exact reviewed version on retry. Only the server reads values. */
export async function copyVariables(apps: AppsBackend, plan: VariableCopy, current: () => boolean) {
  const { source, destination, keys, versions } = plan
  const failed: string[] = []
  for (const key of keys) {
    if (!current()) break
    const version = versions.get(key)
    if (!version || source.appId !== destination.appId || source.appEnvironmentId === destination.appEnvironmentId) continue
    try {
      await apps.copyEnvironmentVariable(destination, { sourceAppEnvironmentId: source.appEnvironmentId, key, version })
    } catch { failed.push(key) }
  }
  return failed
}
