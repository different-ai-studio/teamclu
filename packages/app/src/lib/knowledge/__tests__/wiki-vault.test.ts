import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isLlmWikiSyncKey } from '../wiki-vault'

const exists = vi.fn()
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: (path: string) => exists(path),
}))

describe('isLlmWikiSyncKey', () => {
  it('matches the wiki folder and its pages', () => {
    expect(isLlmWikiSyncKey('knowledge/wiki')).toBe(true)
    expect(isLlmWikiSyncKey('knowledge/wiki/index.md')).toBe(true)
    expect(isLlmWikiSyncKey('knowledge/wiki/pages/请假.md')).toBe(true)
    expect(isLlmWikiSyncKey('wiki/index.md')).toBe(true)
  })

  it('does not match human-reviewed knowledge', () => {
    expect(isLlmWikiSyncKey('knowledge/30-decisions/adr.md')).toBe(false)
    expect(isLlmWikiSyncKey('knowledge/00-home.md')).toBe(false)
    expect(isLlmWikiSyncKey('documents/handbook/leave.md')).toBe(false)
    expect(isLlmWikiSyncKey('documents/wiki/notes.md')).toBe(false)
    expect(isLlmWikiSyncKey(null)).toBe(false)
  })
})

describe('isWikiPublished', () => {
  beforeEach(() => {
    exists.mockReset()
  })

  it('treats wiki/index.md as the published marker', async () => {
    exists.mockResolvedValue(true)
    const { isWikiPublished } = await import('../wiki-vault')
    await expect(isWikiPublished('/team/team-sync')).resolves.toBe(true)
    expect(exists).toHaveBeenCalledWith('/team/team-sync/knowledge/wiki/index.md')
  })

  it('is unpublished when the index page is missing', async () => {
    exists.mockResolvedValue(false)
    const { isWikiPublished } = await import('../wiki-vault')
    await expect(isWikiPublished('/team/team-sync')).resolves.toBe(false)
  })
})
