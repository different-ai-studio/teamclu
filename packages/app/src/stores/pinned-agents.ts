import { appStoragePrefix } from '@/lib/config/build-config'

/** Cap for sidebar quick-chat pins (per team, local only). */
export const MAX_PINNED_AGENTS = 5

const STORAGE_KEY = `${appStoragePrefix}-pinned-agents`

type PinnedAgentsStorage = Record<string, string[]>

function parseStorage(raw: string | null): PinnedAgentsStorage {
  try {
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: PinnedAgentsStorage = {}
    for (const [key, ids] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(ids)) continue
      out[key] = ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    }
    return out
  } catch {
    return {}
  }
}

function normalizeTeamId(teamId: string | null | undefined): string | null {
  const trimmed = teamId?.trim()
  return trimmed ? trimmed : null
}

/** Load pinned agent ids for a team. Order = pin order (earliest first). */
export function loadPinnedAgentIds(teamId?: string | null): string[] {
  const teamKey = normalizeTeamId(teamId)
  if (!teamKey) return []
  try {
    const storage = parseStorage(localStorage.getItem(STORAGE_KEY))
    return storage[teamKey] ?? []
  } catch {
    return []
  }
}

export function savePinnedAgentIds(teamId: string | null | undefined, ids: string[]): void {
  const teamKey = normalizeTeamId(teamId)
  if (!teamKey) return
  try {
    const storage = parseStorage(localStorage.getItem(STORAGE_KEY))
    const next = ids.slice(0, MAX_PINNED_AGENTS)
    if (next.length > 0) storage[teamKey] = next
    else delete storage[teamKey]
    localStorage.setItem(STORAGE_KEY, JSON.stringify(storage))
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}
