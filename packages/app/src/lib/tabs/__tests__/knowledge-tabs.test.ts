import { beforeEach, describe, expect, it } from 'vitest'
import { useTabsStore } from '@/stores/tabs'
import {
  openCloudVersion,
  openKnowledgeConflict,
  openKnowledgeReview,
} from '@/lib/tabs/knowledge-tabs'
import {
  decodeCloudVersionTarget,
  decodeKnowledgeConflictTarget,
  decodeKnowledgeReviewTarget,
} from '@/lib/tabs/teamshare-target'

beforeEach(() => {
  useTabsStore.setState({ tabs: [], activeTabId: null, _lastActiveTabId: null })
})

describe('knowledge tab openers', () => {
  it('opens a conflict decision as a native tab keyed by the document path', () => {
    openKnowledgeConflict('/vault/knowledge/note.md', 'Conflict')
    const tab = useTabsStore.getState().tabs[0]
    expect(tab.type).toBe('native')
    expect(tab.label).toBe('Conflict')
    expect(decodeKnowledgeConflictTarget(tab.target)).toBe('/vault/knowledge/note.md')
  })

  it('opens the cloud copy as its own view, not as a conflict', () => {
    openCloudVersion('/vault/knowledge/note.md', 'Cloud version')
    const tab = useTabsStore.getState().tabs[0]
    expect(decodeCloudVersionTarget(tab.target)).toBe('/vault/knowledge/note.md')
    expect(decodeKnowledgeConflictTarget(tab.target)).toBeUndefined()
  })

  it('opens a review tab for one inbox candidate', () => {
    openKnowledgeReview('cand-1', '对账口径')
    const tab = useTabsStore.getState().tabs[0]
    expect(tab.label).toBe('对账口径')
    expect(decodeKnowledgeReviewTarget(tab.target)).toBe('cand-1')
  })

  it('reuses the existing tab when the same document is opened twice', () => {
    openKnowledgeConflict('/vault/knowledge/note.md', 'Conflict')
    openKnowledgeConflict('/vault/knowledge/note.md', 'Conflict')
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })
})
