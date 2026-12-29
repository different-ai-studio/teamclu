import type { AppEnvVar, AppsBackend } from '@/lib/backend/types'
import type { AppTarget } from './environment-target'

const reserved = /^(?:TEAMCLU_|PORT$|NODE_ENV$|DATABASE_URL$|APP_PUBLIC_URL$|API_BASE$|SUPABASE_)/i
const sensitive = /secret|password|passwd|token|key|credential|private|cookie|signature|session|authorization|dsn|connection_string/i
const sensitiveValue = /bearer\s|basic\s|-----BEGIN|:\/\/[^/\s]*@|(?:password|token|secret|signature|key)\s*[:=]|(?:sk-|ghp_|AKIA)|[a-z0-9_-]{32,}/i

export function isOrdinaryVariable(item: AppEnvVar): item is AppEnvVar & { value: string } {
  return item.isSecret === false && typeof item.value === 'string' &&
    /^[a-z_][a-z0-9_]{0,127}$/i.test(item.key) && !reserved.test(item.key) &&
    !sensitive.test(item.key) && !sensitiveValue.test(item.value)
}

export interface VariableCopy {
  source: AppTarget
  destination: AppTarget
  keys: string[]
}

/** Retain names only. Re-read both permissions and current classification
 * for each write, including retries. Never replace a target's existing key. */
export async function copyVariables(apps: AppsBackend, { source, destination, keys }: VariableCopy, current: () => boolean) {
  const failed: string[] = []
  for (const key of keys) {
    if (!current()) break
    try {
      if (source.appId !== destination.appId || source.appEnvironmentId === destination.appEnvironmentId) continue
      const [from, to] = await Promise.all([apps.listAppEnv(source), apps.listAppEnv(destination)])
      const item = from?.items.find(entry => entry.key === key)
      if (!current() || !item || !isOrdinaryVariable(item) || !to?.canWrite || to.items.some(entry => entry.key === key)) continue
      if (!await apps.putAppEnv(destination, key, { value: item.value, isSecret: false })) failed.push(key)
    } catch { failed.push(key) }
  }
  return failed
}
