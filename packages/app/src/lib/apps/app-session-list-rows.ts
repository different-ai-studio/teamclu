import { getBackend } from '@/lib/backend'
import type { AppSessionRow } from '@/lib/backend/types'
import { useSessionListStore, type SessionListEntry } from '@/stores/session-list-store'

/**
 * Read a known app-session link through session RLS. A cached link or the
 * main-session metadata identifies the session but does not grant access.
 */
export async function readAppSessionRow(sessionId: string, teamId: string): Promise<AppSessionRow | null> {
  const row = await getBackend().sessions.getSession(sessionId, teamId)
  if (!row || row.team_id !== teamId) return null
  return {
    id: row.id,
    teamId: row.team_id,
    title: row.title,
    mode: row.mode,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at ?? '',
    updatedAt: row.updated_at ?? '',
    archivedAt: row.archived_at,
  }
}

/**
 * Put an app's sessions into the session-list cache.
 *
 * The 应用 column lists an app's sessions from its own endpoint, but the rest
 * of the app looks a session up in the session-list cache: its team (to load
 * message history from the local cache and the Cloud API), its title (the chat
 * header), its attention state. Cron sessions opened from run history are
 * upserted the same way. The 会话 list filters by kind, so these rows do not
 * show there.
 *
 * A row already in the cache keeps what only it knows (last-message preview,
 * unread and mention flags kept live by MQTT); the app's list supplies the
 * fields it is the authority for.
 */
/**
 * Archived app sessions stay out of the chat list. A timestamp from the
 * server wins. `null` means a restore (including one from another device).
 * A server that does not send the field yet is not evidence either way, so
 * a hide this client already recorded stays in force — otherwise opening
 * the app would put an archived chat back on the list.
 */
export function appSessionIsArchived(row: AppSessionRow): boolean {
  if (typeof row.archivedAt === 'string' && row.archivedAt.length > 0) return true
  if (row.archivedAt === null) return false
  return useSessionListStore.getState().isSessionLocallyArchived(row.id)
}

export function upsertAppSessionsIntoList(appId: string, rows: AppSessionRow[]): void {
  if (rows.length === 0) return
  const store = useSessionListStore.getState()
  const live: AppSessionRow[] = []
  for (const row of rows) {
    if (appSessionIsArchived(row)) {
      store.concealArchivedSession(row.id, row.archivedAt || new Date().toISOString())
      continue
    }
    store.releaseArchivedSession(row.id)
    live.push(row)
  }
  if (live.length === 0) return
  // Re-read: conceal/release replace `rows`, and the snapshot above is stale.
  const current = useSessionListStore.getState()
  const existing = new Map(current.rows.map((row) => [row.id, row] as const))
  current.upsertRows(live.map((row) => appSessionListEntry(appId, row, existing.get(row.id))))
}

export function appSessionListEntry(
  appId: string,
  row: AppSessionRow,
  existing?: SessionListEntry,
): SessionListEntry {
  const lastMessageAt = latest(existing?.last_message_at ?? null, row.lastMessageAt)
  return {
    last_message_preview: null,
    idea_id: null,
    has_unread: false,
    has_mention: false,
    cron_job_id: null,
    ...existing,
    id: row.id,
    team_id: row.teamId,
    title: row.title || existing?.title || '',
    mode: (row.mode as SessionListEntry['mode']) || existing?.mode || 'collab',
    app_id: appId,
    source: 'user',
    last_message_at: lastMessageAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function latest(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  return Date.parse(a) >= Date.parse(b) ? a : b
}
