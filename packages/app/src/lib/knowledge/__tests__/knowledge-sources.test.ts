import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  exists: vi.fn(),
  readFile: vi.fn(),
  fetchDocuments: vi.fn(),
  openExternalRoot: vi.fn(async () => {}),
  selectFile: vi.fn(async () => {}),
}))
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: mocks.exists, readFile: mocks.readFile }))
vi.mock('@/lib/fs-scope', () => ({ allowFsScopeDirs: vi.fn(async () => {}) }))
vi.mock('@/lib/daemon/daemon-local-client', () => ({ fetchDocuments: mocks.fetchDocuments }))
vi.mock('@/lib/team/team-skill-paths', () => ({ resolveTeamSyncRoot: async () => '/sync' }))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: { getState: () => ({ team: { id: 'team-1' } }) },
}))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: {
    getState: () => ({ openExternalRoot: mocks.openExternalRoot, selectFile: mocks.selectFile }),
  },
}))

import { openKnowledgeSource, parseKnowledgeSources } from '@/lib/knowledge/knowledge-sources'

/** SHA-256 of `hello`. */
const HELLO = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
const page = {
  sourceRef: 'kb:v1:a',
  path: 'wiki/pages/请假.md',
  title: '请假',
  heading: '年假',
  contentHash: HELLO,
}

describe('parseKnowledgeSources', () => {
  it('reads what the daemon stamps and drops repeats', () => {
    expect(parseKnowledgeSources({ knowledge: { sources: [page, page] } })).toEqual([page])
  })
  it('drops rows that point outside the library', () => {
    const bad = ['../secret.md', '/etc/passwd', 'C:\\x.md', 'a/../../b.md', '']
    expect(
      parseKnowledgeSources({
        knowledge: { sources: bad.map((path, i) => ({ ...page, sourceRef: `kb:${i}`, path })) },
      }),
    ).toEqual([])
  })
  it('tolerates other metadata', () => {
    for (const metadata of [{}, { knowledge: null }, { knowledge: { requested: true } }]) {
      expect(parseKnowledgeSources(metadata)).toEqual([])
    }
  })
})

describe('openKnowledgeSource', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.exists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue(new TextEncoder().encode('hello'))
  })

  it('opens a vault page at its section', async () => {
    await expect(openKnowledgeSource(page)).resolves.toBe('opened')
    expect(mocks.openExternalRoot).toHaveBeenCalledWith('/sync/knowledge')
    expect(mocks.selectFile).toHaveBeenCalledWith(
      '/sync/knowledge/wiki/pages/请假.md',
      undefined,
      '年假',
    )
  })
  it('says when the file is no longer what was read', async () => {
    await expect(openKnowledgeSource({ ...page, contentHash: 'old' })).resolves.toBe('changed')
  })
  it('does not open a page that is not here', async () => {
    mocks.exists.mockResolvedValue(false)
    await expect(openKnowledgeSource(page)).resolves.toBe('missing')
    expect(mocks.selectFile).not.toHaveBeenCalled()
    expect(mocks.fetchDocuments).not.toHaveBeenCalled()
  })
  it('opens a partner read-only mount page at its cited heading', async () => {
    const partnerPage = {
      sourceRef: 'kb:v1:partner',
      path: '_partner/betly/guide/metrics.md',
      title: 'Betly 客流口径',
      heading: '同城瞬移',
      contentHash: HELLO,
    }
    await expect(openKnowledgeSource(partnerPage)).resolves.toBe('opened')
    expect(mocks.openExternalRoot).toHaveBeenCalledWith('/sync/knowledge')
    expect(mocks.selectFile).toHaveBeenCalledWith(
      '/sync/knowledge/_partner/betly/guide/metrics.md',
      undefined,
      '同城瞬移',
    )
  })

  it('downloads a document that is only listed', async () => {
    mocks.exists.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const doc = { ...page, sourceRef: 'doc:v1:a', path: 'documents/hr/合同.pdf', heading: null }
    await expect(openKnowledgeSource(doc)).resolves.toBe('opened')
    expect(mocks.fetchDocuments).toHaveBeenCalledWith('team-1', ['documents/hr/合同.pdf'])
    expect(mocks.selectFile).toHaveBeenCalledWith(
      '/sync/documents/hr/合同.pdf',
      undefined,
      undefined,
    )
  })
})
