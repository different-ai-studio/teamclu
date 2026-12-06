import { beforeEach, describe, expect, it } from 'vitest'
import {
  loadPinnedAgentIds,
  savePinnedAgentIds,
  MAX_PINNED_AGENTS,
} from '../pinned-agents'
import { usePinnedAgentsStore } from '../pinned-agents-store'

describe('pinned-agents storage', () => {
  beforeEach(() => {
    localStorage.clear()
    usePinnedAgentsStore.setState({ teamId: null, pinnedIds: [] })
  })

  it('loads and saves pins under team id in pin order', () => {
    savePinnedAgentIds('team-a', ['a1', 'a2'])
    expect(loadPinnedAgentIds('team-a')).toEqual(['a1', 'a2'])
    expect(loadPinnedAgentIds('team-b')).toEqual([])
  })

  it('caps persisted ids at MAX_PINNED_AGENTS', () => {
    const ids = Array.from({ length: MAX_PINNED_AGENTS + 3 }, (_, i) => `a${i}`)
    savePinnedAgentIds('team-a', ids)
    expect(loadPinnedAgentIds('team-a')).toHaveLength(MAX_PINNED_AGENTS)
  })
})

describe('pinned-agents-store', () => {
  beforeEach(() => {
    localStorage.clear()
    usePinnedAgentsStore.setState({ teamId: null, pinnedIds: [] })
  })

  it('appends pins in order and rejects past the cap', () => {
    const store = usePinnedAgentsStore.getState()
    expect(store.pin('team-a', 'a1')).toEqual({ ok: true })
    expect(store.pin('team-a', 'a2')).toEqual({ ok: true })
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(['a1', 'a2'])

    for (let i = 3; i <= MAX_PINNED_AGENTS; i++) {
      expect(usePinnedAgentsStore.getState().pin('team-a', `a${i}`)).toEqual({ ok: true })
    }
    expect(usePinnedAgentsStore.getState().pin('team-a', 'overflow')).toEqual({
      ok: false,
      reason: 'full',
    })
    expect(usePinnedAgentsStore.getState().pinnedIds).toHaveLength(MAX_PINNED_AGENTS)
  })

  it('unpin removes and persists', () => {
    const store = usePinnedAgentsStore.getState()
    store.pin('team-a', 'a1')
    store.pin('team-a', 'a2')
    store.unpin('team-a', 'a1')
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(['a2'])
    expect(loadPinnedAgentIds('team-a')).toEqual(['a2'])
  })

  it('hydrate switches team scope', () => {
    usePinnedAgentsStore.getState().pin('team-a', 'a1')
    usePinnedAgentsStore.getState().pin('team-b', 'b1')
    usePinnedAgentsStore.getState().hydrate('team-a')
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(['a1'])
    usePinnedAgentsStore.getState().hydrate('team-b')
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(['b1'])
  })
})
