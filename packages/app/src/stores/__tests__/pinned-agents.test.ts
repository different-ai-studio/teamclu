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

  it('reconcile drops missing agents so the cap frees up', () => {
    const store = usePinnedAgentsStore.getState()
    for (let i = 1; i <= MAX_PINNED_AGENTS; i++) {
      expect(store.pin('team-a', `a${i}`)).toEqual({ ok: true })
    }
    expect(usePinnedAgentsStore.getState().pin('team-a', 'fresh')).toEqual({
      ok: false,
      reason: 'full',
    })

    // Directory still has agents, but a1 was removed from the team.
    const stillPresent = Array.from({ length: MAX_PINNED_AGENTS - 1 }, (_, i) => `a${i + 2}`)
    usePinnedAgentsStore.getState().reconcile('team-a', stillPresent)
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(stillPresent)
    expect(loadPinnedAgentIds('team-a')).toEqual(stillPresent)
    expect(usePinnedAgentsStore.getState().pin('team-a', 'fresh')).toEqual({ ok: true })
  })

  it('reconcile no-ops on an empty known set (cold-start guard)', () => {
    usePinnedAgentsStore.getState().pin('team-a', 'a1')
    usePinnedAgentsStore.getState().reconcile('team-a', [])
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(['a1'])
    expect(loadPinnedAgentIds('team-a')).toEqual(['a1'])
  })
})
