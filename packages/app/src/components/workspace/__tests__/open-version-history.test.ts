import { describe, test, expect, vi, beforeEach } from 'vitest'

const { openTab } = vi.hoisted(() => ({ openTab: vi.fn() }))

vi.mock('@/stores/tabs', () => ({ useTabsStore: { getState: () => ({ openTab }) } }))
// The helper is a leaf inside a component file; the rest of that file drags in
// the whole tree UI, which this has nothing to do with.
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_k: string, d?: string) => d }) }))
vi.mock('@/lib/team/team-permissions', () => ({ useTeamPermissions: () => ({}) }))

import { openVersionHistory } from '../FileTreeNode'

describe('openVersionHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('the file is part of the tab address', () => {
    // Not shared store state: two files' histories can be open at once, and
    // neither depends on what happens to be selected elsewhere.
    openVersionHistory('/team/knowledge/spec.md', 'Version history')

    expect(openTab).toHaveBeenCalledWith({
      type: 'native',
      target: 'version-history//team/knowledge/spec.md',
      label: 'Version history',
    })
  })
})
