import { fetchDocuments } from '@/lib/daemon/daemon-local-client'
import { joinPathLike } from '@/lib/fs-path'
import { allowFsScopeDirs } from '@/lib/fs-scope'
import { resolveTeamSyncRoot } from '@/lib/team/team-skill-paths'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useWorkspaceStore } from '@/stores/workspace'

/** A team-library page an answer was built from (`metadata.knowledge.sources`). */
export interface KnowledgeSource {
  sourceRef: string
  /** Vault-relative, or `documents/…` for a file in the documents library. */
  path: string
  title: string
  heading: string | null
  /** SHA-256 of the file when the agent read it. */
  contentHash: string
}

export function parseKnowledgeSources(metadata: Record<string, unknown>): KnowledgeSource[] {
  const knowledge = metadata.knowledge
  if (!knowledge || typeof knowledge !== 'object') return []
  const raw = (knowledge as { sources?: unknown }).sources
  if (!Array.isArray(raw)) return []
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
  const seen = new Set<string>()
  const out: KnowledgeSource[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const sourceRef = text(row.sourceRef)
    const path = text(row.path).replace(/\\/g, '/')
    if (!sourceRef || !path || seen.has(sourceRef)) continue
    // Written by another member's machine: it must stay inside the library.
    if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.split('/').includes('..')) continue
    seen.add(sourceRef)
    out.push({
      sourceRef,
      path,
      title: text(row.title) || path,
      heading: text(row.heading) || null,
      contentHash: text(row.contentHash),
    })
  }
  return out
}

export function isDocumentSource(source: KnowledgeSource): boolean {
  return source.sourceRef.startsWith('doc:')
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Open a source at its section.
 *
 * `missing`: not on this machine (not synced yet, removed, or not shared with
 * this member). `changed`: opened, but the file is no longer what the agent
 * read.
 */
export async function openKnowledgeSource(
  source: KnowledgeSource,
): Promise<'opened' | 'changed' | 'missing'> {
  const syncRoot = await resolveTeamSyncRoot()
  if (!syncRoot) return 'missing'
  const isDocument = isDocumentSource(source)
  const root = joinPathLike(syncRoot, isDocument ? 'documents' : 'knowledge')
  const relative = isDocument
    ? source.path.replace(/^documents\//, '')
    : source.path.replace(/^knowledge\//, '')
  const path = joinPathLike(root, relative)

  await allowFsScopeDirs([root])
  const { exists, readFile } = await import('@tauri-apps/plugin-fs')
  if (!(await exists(path))) {
    const teamId = useCurrentTeamStore.getState().team?.id
    if (!isDocument || !teamId) return 'missing'
    // Documents are listed before they are downloaded.
    await fetchDocuments(teamId, [source.path])
    if (!(await exists(path))) return 'missing'
  }

  const workspace = useWorkspaceStore.getState()
  // The editor only reads under a root it knows.
  await workspace.openExternalRoot(root)
  await workspace.selectFile(path, undefined, source.heading ?? undefined)
  if (!source.contentHash) return 'opened'
  try {
    return (await sha256Hex(await readFile(path))) === source.contentHash ? 'opened' : 'changed'
  } catch {
    return 'opened'
  }
}
