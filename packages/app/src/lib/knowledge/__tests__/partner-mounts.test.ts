import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapabilityPack } from '@/lib/backend/cloud-api/capability-packs'

const fsMocks = vi.hoisted(() => ({
  exists: vi.fn(async (_path: string) => false),
  mkdir: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {}),
  readDir: vi.fn(async (_path: string): Promise<{ name: string; isDirectory: boolean }[]> => {
    throw new Error('not a directory')
  }),
  readFile: vi.fn(async () => new Uint8Array([35, 32, 66, 101, 116, 108, 121])),
  writeFile: vi.fn(async () => {}),
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => true,
}))

vi.mock('@/lib/fs-scope', () => ({
  allowFsScopeDirs: vi.fn(async () => {}),
}))

vi.mock('@tauri-apps/plugin-fs', () => fsMocks)

import {
  buildPartnerKnowledgeCatalog,
  copyPartnerKnowledgeToTeam,
  EMPTY_PARTNER_KNOWLEDGE_CATALOG,
  formatPartnerEditorDisplayPath,
  isPartnerKnowledgeSyncKey,
  isPartnerMountHeaderSyncKey,
  parsePartnerKnowledgeSyncKey,
  resolvePartnerMountMeta,
  resolvePartnerTreeLabel,
  sanitizeCopyFolderName,
} from '../partner-mounts'

const betlyPack: CapabilityPack = {
  id: 'pack-1',
  teamId: 'team-1',
  slug: 'betly-core',
  displayName: 'Betly',
  summary: 'Betly pack',
  skills: [],
  connectors: [],
  knowledgeMounts: [
    {
      mountKey: 'guide',
      title: 'Betly 官方手册',
      objectPath: 'partner-knowledge/betly/abc.zip',
      contentHash: 'a'.repeat(64),
      size: 1234,
      mountPath: 'knowledge/_partner/betly/guide',
    },
  ],
  installed: true,
  managedByPartner: 'betly',
  installPolicy: 'org_required',
  revision: 3,
  createdBy: null,
  updatedBy: null,
  createdAt: null,
  updatedAt: null,
}

describe('partner-mounts path parsing', () => {
  it('recognizes both team-sync and vault-relative _partner paths', () => {
    expect(parsePartnerKnowledgeSyncKey('knowledge/_partner')).toEqual({ kind: 'root' })
    expect(parsePartnerKnowledgeSyncKey('_partner')).toEqual({ kind: 'root' })
    expect(parsePartnerKnowledgeSyncKey('knowledge/_partner/betly')).toEqual({
      kind: 'provider',
      provider: 'betly',
    })
    expect(parsePartnerKnowledgeSyncKey('knowledge/_partner/betly/guide')).toEqual({
      kind: 'mount',
      provider: 'betly',
      mountKey: 'guide',
      mountSyncKey: 'knowledge/_partner/betly/guide',
      relativePath: '',
    })
    expect(parsePartnerKnowledgeSyncKey('_partner/betly/guide/metrics/kpi.md')).toEqual({
      kind: 'mount',
      provider: 'betly',
      mountKey: 'guide',
      mountSyncKey: 'knowledge/_partner/betly/guide',
      relativePath: 'metrics/kpi.md',
    })
    expect(isPartnerKnowledgeSyncKey('knowledge/_PARTNER/betly/guide/index.md')).toBe(true)
  })

  it('never matches documents/ or ordinary knowledge notes', () => {
    expect(isPartnerKnowledgeSyncKey('documents/_partner/betly/guide/index.md')).toBe(false)
    expect(isPartnerKnowledgeSyncKey('knowledge/wiki/index.md')).toBe(false)
    expect(isPartnerKnowledgeSyncKey('knowledge/30-decisions/adr.md')).toBe(false)
    expect(isPartnerKnowledgeSyncKey(null)).toBe(false)
  })

  it('marks only header directories with the partner badge', () => {
    expect(isPartnerMountHeaderSyncKey('knowledge/_partner')).toBe(true)
    expect(isPartnerMountHeaderSyncKey('knowledge/_partner/betly')).toBe(true)
    expect(isPartnerMountHeaderSyncKey('knowledge/_partner/betly/guide')).toBe(true)
    expect(isPartnerMountHeaderSyncKey('knowledge/_partner/betly/guide/metrics.md')).toBe(false)
    expect(isPartnerMountHeaderSyncKey('knowledge/_partner/betly/guide/sub')).toBe(false)
  })
})

describe('partner-mounts labels & editor display path', () => {
  const catalog = buildPartnerKnowledgeCatalog([betlyPack])
  const labels = { knowledgeRoot: '知识库', partnerRoot: '合作方文档' }

  it('resolves friendly titles for mount roots, compacted chains, and providers', () => {
    expect(resolvePartnerTreeLabel('knowledge/_partner', undefined, catalog, labels)).toBe(
      '合作方文档',
    )
    expect(resolvePartnerTreeLabel('knowledge/_partner/betly', '_partner/betly', catalog, labels)).toBe(
      'Betly',
    )
    expect(
      resolvePartnerTreeLabel('knowledge/_partner/betly/guide', '_partner/betly/guide', catalog, labels),
    ).toBe('Betly 官方手册')
    expect(
      resolvePartnerTreeLabel(
        'knowledge/_partner/betly/guide',
        'knowledge/_partner/betly/guide',
        catalog,
        labels,
      ),
    ).toBe('知识库 / Betly 官方手册')
    expect(
      resolvePartnerTreeLabel('knowledge/_partner/betly/guide/metrics', undefined, catalog, labels),
    ).toBeUndefined()
  })

  it('falls back cleanly when catalog has not loaded yet', () => {
    expect(
      resolvePartnerTreeLabel(
        'knowledge/_partner/betly/guide',
        '_partner/betly/guide',
        EMPTY_PARTNER_KNOWLEDGE_CATALOG,
        labels,
      ),
    ).toBe('guide')
  })

  it('formats editor display path with mount title', () => {
    expect(formatPartnerEditorDisplayPath('knowledge/_partner/betly/guide/metrics.md', catalog)).toBe(
      'Betly 官方手册 / metrics.md',
    )
    expect(formatPartnerEditorDisplayPath('_partner/betly/guide/api/auth.md', catalog)).toBe(
      'Betly 官方手册 / api/auth.md',
    )
  })

  it('sanitizes unsafe folder characters when copying mount roots', () => {
    expect(sanitizeCopyFolderName('Betly: 官方/手册?', 'guide')).toBe('Betly 官方 手册')
    expect(sanitizeCopyFolderName('...', 'guide')).toBe('guide')
  })
})

describe('copyPartnerKnowledgeToTeam', () => {
  const catalog = buildPartnerKnowledgeCatalog([betlyPack])
  const mountMeta = resolvePartnerMountMeta('knowledge/_partner/betly/guide/metrics.md', catalog)

  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.exists.mockResolvedValue(false)
    fsMocks.readDir.mockRejectedValue(new Error('not a directory'))
    fsMocks.readFile.mockResolvedValue(new Uint8Array([35, 32, 66, 101, 116, 108, 121]))
  })

  it('copies a read-only partner file into editable knowledge/ without overwriting collisions', async () => {
    fsMocks.exists.mockImplementation(async (p: string) => {
      if (p === '/sync/knowledge') return true
      if (p === '/sync/knowledge/metrics.md') return true
      return false
    })

    const res = await copyPartnerKnowledgeToTeam({
      sourcePath: '/sync/knowledge/_partner/betly/guide/metrics.md',
      isDirectory: false,
      syncRoot: '/sync',
      mountMeta,
    })

    expect(res).toEqual({ ok: true, destPath: '/sync/knowledge/metrics copy.md' })
    expect(fsMocks.writeFile).toHaveBeenCalledWith(
      '/sync/knowledge/metrics copy.md',
      expect.any(Uint8Array),
    )
  })

  it('copies a mount root directory using the friendly mount title as folder name', async () => {
    fsMocks.exists.mockImplementation(async (p: string) => p === '/sync/knowledge')
    fsMocks.readDir.mockImplementation(async (p: string) => {
      if (p === '/sync/knowledge/_partner/betly/guide') {
        return [{ name: 'index.md', isDirectory: false }]
      }
      throw new Error('not a directory')
    })

    const res = await copyPartnerKnowledgeToTeam({
      sourcePath: '/sync/knowledge/_partner/betly/guide',
      isDirectory: true,
      syncRoot: '/sync',
      mountMeta,
    })

    expect(res).toEqual({ ok: true, destPath: '/sync/knowledge/Betly 官方手册' })
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/sync/knowledge/Betly 官方手册')
    expect(fsMocks.writeFile).toHaveBeenCalledWith(
      '/sync/knowledge/Betly 官方手册/index.md',
      expect.any(Uint8Array),
    )
  })

  it('refuses copying the bare _partner container root', async () => {
    const res = await copyPartnerKnowledgeToTeam({
      sourcePath: '/sync/knowledge/_partner',
      isDirectory: true,
      syncRoot: '/sync',
    })
    expect(res).toEqual({ ok: false, reason: 'invalid-partner-source' })
  })
})
