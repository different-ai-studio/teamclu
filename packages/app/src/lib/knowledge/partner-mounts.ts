import { useEffect, useState } from 'react'
import { getBackend } from '@/lib/backend'
import type { CapabilityPack } from '@/lib/backend/cloud-api/capability-packs'
import { joinPathLike } from '@/lib/fs-path'
import { allowFsScopeDirs } from '@/lib/fs-scope'
import { teamSyncKeyForPath } from '@/lib/team/team-skill-paths'
import { isTauri } from '@/lib/utils'
import {
  copyItemToDestination,
  type CopyItemDestinationResult,
} from '@/components/workspace/file-tree-operations'

/** Fixed top-level directory inside `knowledge/` for read-only partner mounts. */
export const PARTNER_MOUNT_DIR = '_partner'

export type ParsedPartnerKnowledgeKey =
  | { kind: 'root' }
  | { kind: 'provider'; provider: string }
  | {
      kind: 'mount'
      provider: string
      mountKey: string
      /** Canonical sync key of the mount root (`knowledge/_partner/<provider>/<mountKey>`). */
      mountSyncKey: string
      /** Path beneath the mount root (`""` for the mount root directory itself). */
      relativePath: string
    }

export interface PartnerKnowledgeMountMeta {
  provider: string
  mountKey: string
  title: string
  packSlug: string
  packDisplayName: string
  /** Canonical sync key (`knowledge/_partner/<provider>/<mountKey>`). */
  mountSyncKey: string
}

export interface PartnerKnowledgeCatalog {
  /** Keyed by lowercased `knowledge/_partner/<provider>/<mountKey>`. */
  mountsByKey: Map<string, PartnerKnowledgeMountMeta>
  /** Keyed by lowercased `<provider>` → pack displayName when unambiguous. */
  providerNames: Map<string, string>
}

export const EMPTY_PARTNER_KNOWLEDGE_CATALOG: PartnerKnowledgeCatalog = {
  mountsByKey: new Map(),
  providerNames: new Map(),
}

function normalizeSyncKey(syncKey: string | null | undefined): string {
  if (!syncKey) return ''
  return syncKey.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/**
 * Parse a team-sync key (or vault-relative path) under `knowledge/_partner/`.
 *
 * Accepts both team-sync keys (`knowledge/_partner/betly/guide/metrics.md`) and
 * vault-relative paths (`_partner/betly/guide/metrics.md`). Never matches
 * `documents/...`.
 */
export function parsePartnerKnowledgeSyncKey(
  syncKey: string | null | undefined,
): ParsedPartnerKnowledgeKey | null {
  const normalized = normalizeSyncKey(syncKey)
  if (!normalized || normalized.toLowerCase().startsWith('documents/')) return null
  const parts = normalized.split('/').filter(Boolean)
  let offset = 0
  if (parts[0]?.toLowerCase() === 'knowledge') {
    offset = 1
  }
  if (parts[offset]?.toLowerCase() !== PARTNER_MOUNT_DIR) {
    return null
  }
  const rest = parts.slice(offset + 1)
  if (rest.length === 0) return { kind: 'root' }
  if (rest.length === 1) return { kind: 'provider', provider: rest[0] }
  const provider = rest[0]
  const mountKey = rest[1]
  return {
    kind: 'mount',
    provider,
    mountKey,
    mountSyncKey: `knowledge/${PARTNER_MOUNT_DIR}/${provider}/${mountKey}`,
    relativePath: rest.slice(2).join('/'),
  }
}

/**
 * True for `knowledge/_partner`, `knowledge/_partner/...`, `_partner`, or
 * `_partner/...` (read-only partner-managed knowledge).
 */
export function isPartnerKnowledgeSyncKey(syncKey: string | null | undefined): boolean {
  return parsePartnerKnowledgeSyncKey(syncKey) !== null
}

/**
 * True when the node represents the `_partner` root, a partner provider folder,
 * or a partner mount root — where the read-only managed badge should be shown
 * in the file tree without cluttering every leaf document row.
 */
export function isPartnerMountHeaderSyncKey(syncKey: string | null | undefined): boolean {
  const parsed = parsePartnerKnowledgeSyncKey(syncKey)
  if (!parsed) return false
  if (parsed.kind === 'root' || parsed.kind === 'provider') return true
  return parsed.relativePath === ''
}

export function buildPartnerKnowledgeCatalog(
  packs: readonly CapabilityPack[],
): PartnerKnowledgeCatalog {
  const mountsByKey = new Map<string, PartnerKnowledgeMountMeta>()
  const providerNames = new Map<string, string>()

  for (const pack of packs) {
    const provider = pack.managedByPartner?.trim()
    if (!provider) continue
    const providerKey = provider.toLowerCase()
    if (pack.displayName?.trim() && !providerNames.has(providerKey)) {
      providerNames.set(providerKey, pack.displayName.trim())
    }
    for (const mount of pack.knowledgeMounts ?? []) {
      const mountKey = mount.mountKey?.trim()
      if (!mountKey) continue
      const mountSyncKey = `knowledge/${PARTNER_MOUNT_DIR}/${provider}/${mountKey}`
      const title = mount.title?.trim() || mountKey
      mountsByKey.set(mountSyncKey.toLowerCase(), {
        provider,
        mountKey,
        title,
        packSlug: pack.slug,
        packDisplayName: pack.displayName?.trim() || provider,
        mountSyncKey,
      })
    }
  }

  return { mountsByKey, providerNames }
}

export function resolvePartnerMountMeta(
  syncKey: string | null | undefined,
  catalog: PartnerKnowledgeCatalog,
): PartnerKnowledgeMountMeta | null {
  const parsed = parsePartnerKnowledgeSyncKey(syncKey)
  if (!parsed || parsed.kind !== 'mount') return null
  return catalog.mountsByKey.get(parsed.mountSyncKey.toLowerCase()) ?? null
}

/**
 * Friendly display name for partner-managed directories in the knowledge tree.
 *
 * Returns `undefined` for files and nested subdirectories inside a mount so
 * they keep their real filenames.
 */
export function resolvePartnerTreeLabel(
  syncKey: string | null | undefined,
  compactName: string | undefined,
  catalog: PartnerKnowledgeCatalog,
  labels: { knowledgeRoot: string; partnerRoot: string },
): string | undefined {
  const parsed = parsePartnerKnowledgeSyncKey(syncKey)
  if (!parsed) return undefined

  const startsAtKnowledgeRoot = Boolean(
    compactName && compactName.split('/')[0]?.toLowerCase() === 'knowledge',
  )
  const prefixKnowledge = (label: string) =>
    startsAtKnowledgeRoot ? `${labels.knowledgeRoot} / ${label}` : label

  if (parsed.kind === 'root') {
    return prefixKnowledge(labels.partnerRoot)
  }
  if (parsed.kind === 'provider') {
    const providerLabel =
      catalog.providerNames.get(parsed.provider.toLowerCase()) ?? parsed.provider
    return prefixKnowledge(providerLabel)
  }
  if (parsed.relativePath === '') {
    const meta = catalog.mountsByKey.get(parsed.mountSyncKey.toLowerCase())
    const mountLabel = meta?.title ?? parsed.mountKey
    return prefixKnowledge(mountLabel)
  }
  return undefined
}

/**
 * Friendly breadcrumb path for the editor header when viewing a partner
 * read-only file, e.g. `Betly 官方手册 / metrics.md`.
 */
export function formatPartnerEditorDisplayPath(
  syncKey: string | null | undefined,
  catalog: PartnerKnowledgeCatalog,
): string | null {
  const parsed = parsePartnerKnowledgeSyncKey(syncKey)
  if (!parsed || parsed.kind !== 'mount') return null
  const meta = catalog.mountsByKey.get(parsed.mountSyncKey.toLowerCase())
  const mountLabel = meta?.title ?? parsed.mountKey
  return parsed.relativePath ? `${mountLabel} / ${parsed.relativePath}` : mountLabel
}

/** Sanitize a partner mount display title so it is safe as a folder name on all OSes. */
export function sanitizeCopyFolderName(raw: string, fallback: string): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

/**
 * Copy a partner-managed file or folder into the team's editable `knowledge/`
 * root (with collision-safe disambiguation) so the team owns the copy and
 * future upstream partner updates never overwrite it.
 */
export async function copyPartnerKnowledgeToTeam(opts: {
  sourcePath: string
  isDirectory: boolean
  syncRoot: string
  workspacePath?: string | null
  mountMeta?: PartnerKnowledgeMountMeta | null
}): Promise<CopyItemDestinationResult> {
  if (!isTauri()) return { ok: false, reason: 'not-desktop' }
  const knowledgeRoot = joinPathLike(opts.syncRoot, 'knowledge')
  const syncKey = teamSyncKeyForPath(opts.sourcePath, {
    syncRoot: opts.syncRoot,
    workspacePath: opts.workspacePath,
  })
  const parsed = parsePartnerKnowledgeSyncKey(syncKey)
  if (!parsed || parsed.kind === 'root' || parsed.kind === 'provider') {
    return { ok: false, reason: 'invalid-partner-source' }
  }

  await allowFsScopeDirs([knowledgeRoot])
  const { exists, mkdir } = await import('@tauri-apps/plugin-fs')
  if (!(await exists(knowledgeRoot))) {
    await mkdir(knowledgeRoot, { recursive: true })
  }

  const destName =
    opts.isDirectory && parsed.relativePath === '' && opts.mountMeta?.title
      ? sanitizeCopyFolderName(opts.mountMeta.title, parsed.mountKey)
      : undefined

  return copyItemToDestination(opts.sourcePath, knowledgeRoot, { destName })
}

const CATALOG_TTL_MS = 60_000
const catalogCache = new Map<string, { catalog: PartnerKnowledgeCatalog; fetchedAt: number }>()
const inflightCatalog = new Map<string, Promise<PartnerKnowledgeCatalog>>()

export function clearPartnerKnowledgeCatalogCache(): void {
  catalogCache.clear()
  inflightCatalog.clear()
}

export async function fetchPartnerKnowledgeCatalog(
  teamId: string,
): Promise<PartnerKnowledgeCatalog> {
  const cached = catalogCache.get(teamId)
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
    return cached.catalog
  }
  const existing = inflightCatalog.get(teamId)
  if (existing) return existing

  const run = (async () => {
    try {
      const packs = await getBackend().capabilityPacks.listCapabilityPacks(teamId)
      const catalog = buildPartnerKnowledgeCatalog(packs)
      catalogCache.set(teamId, { catalog, fetchedAt: Date.now() })
      return catalog
    } catch {
      return cached?.catalog ?? EMPTY_PARTNER_KNOWLEDGE_CATALOG
    } finally {
      inflightCatalog.delete(teamId)
    }
  })()

  inflightCatalog.set(teamId, run)
  return run
}

/**
 * Load partner knowledge mount metadata (`title`, `provider`, `mountKey`) for
 * the active team so the knowledge tree and editor can render friendly names.
 */
export function usePartnerKnowledgeCatalog(
  teamId: string | null | undefined,
): PartnerKnowledgeCatalog {
  const [catalog, setCatalog] = useState<PartnerKnowledgeCatalog>(() => {
    if (!teamId) return EMPTY_PARTNER_KNOWLEDGE_CATALOG
    return catalogCache.get(teamId)?.catalog ?? EMPTY_PARTNER_KNOWLEDGE_CATALOG
  })

  useEffect(() => {
    if (!teamId) {
      setCatalog(EMPTY_PARTNER_KNOWLEDGE_CATALOG)
      return
    }
    const cached = catalogCache.get(teamId)
    if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
      setCatalog(cached.catalog)
      return
    }
    let cancelled = false
    void fetchPartnerKnowledgeCatalog(teamId).then((next) => {
      if (!cancelled) setCatalog(next)
    })
    return () => {
      cancelled = true
    }
  }, [teamId])

  return catalog
}
