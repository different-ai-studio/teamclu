import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { RuntimeInfoSchema } from '@/lib/proto/amux_pb'

const releaseDetachedTurn = vi.fn()

vi.mock('@/lib/teamclu/detached-attachment', () => ({
  releaseDetachedTurn: (...args: unknown[]) => releaseDetachedTurn(...args),
}))

import { DETACH_RECONCILE_DELAY_MS, useRuntimeStateStore } from '../runtime-state-store'

function presence(actorId: string, sessionIds: string[], online = true) {
  return {
    daemonActorId: actorId,
    defaultCatalog: null,
    online,
    updates: sessionIds.map((sessionId) => ({
      runtimeId: `${actorId}::${sessionId}`,
      daemonActorId: actorId,
      info: create(RuntimeInfoSchema, { runtimeId: sessionId }),
    })),
  }
}

async function settle() {
  await vi.advanceTimersByTimeAsync(DETACH_RECONCILE_DELAY_MS)
  // The release module is loaded lazily.
  await vi.dynamicImportSettled()
}

describe('runtime-state-store detach reconcile', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    releaseDetachedTurn.mockClear()
    useRuntimeStateStore.getState().clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('closes the turn of a session a later retain stopped listing', async () => {
    const store = useRuntimeStateStore.getState()
    store.syncActorPresenceBatch([presence('agent-a', ['s1', 's2'])])
    store.syncActorPresenceBatch([presence('agent-a', ['s2'])])

    await settle()

    expect(releaseDetachedTurn).toHaveBeenCalledTimes(1)
    expect(releaseDetachedTurn).toHaveBeenCalledWith('s1', 'agent-a', 'retain.detached')
  })

  it('leaves a session that re-attaches inside the delay alone', async () => {
    const store = useRuntimeStateStore.getState()
    store.syncActorPresenceBatch([presence('agent-a', ['s1'])])
    store.syncActorPresenceBatch([presence('agent-a', [])])
    store.syncActorPresenceBatch([presence('agent-a', ['s1'])])

    await settle()

    expect(releaseDetachedTurn).not.toHaveBeenCalled()
  })

  it('does not treat a pruned local seed as a detach', async () => {
    const store = useRuntimeStateStore.getState()
    store.upsert('agent-a::s1', 'agent-a', create(RuntimeInfoSchema, { runtimeId: 's1' }))
    store.syncActorPresenceBatch([presence('agent-a', [])])

    await settle()

    expect(releaseDetachedTurn).not.toHaveBeenCalled()
  })

  it('waits for the next online snapshot when the daemon goes offline', async () => {
    const store = useRuntimeStateStore.getState()
    store.syncActorPresenceBatch([presence('agent-a', ['s1'])])
    store.syncActorPresenceBatch([presence('agent-a', [], false)])

    await settle()
    expect(releaseDetachedTurn).not.toHaveBeenCalled()

    store.syncActorPresenceBatch([presence('agent-a', [])])
    await settle()
    expect(releaseDetachedTurn).toHaveBeenCalledWith('s1', 'agent-a', 'retain.detached')
  })

  it('waits out a fresh 5s when a session drops again after coming back', async () => {
    const store = useRuntimeStateStore.getState()
    store.syncActorPresenceBatch([presence('agent-a', ['s1'])])
    store.syncActorPresenceBatch([presence('agent-a', [])])
    await vi.advanceTimersByTimeAsync(DETACH_RECONCILE_DELAY_MS - 1_000)

    store.syncActorPresenceBatch([presence('agent-a', ['s1'])])
    store.syncActorPresenceBatch([presence('agent-a', [])])
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.dynamicImportSettled()
    expect(releaseDetachedTurn).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(DETACH_RECONCILE_DELAY_MS - 1_000)
    await vi.dynamicImportSettled()
    expect(releaseDetachedTurn).toHaveBeenCalledTimes(1)
    expect(releaseDetachedTurn).toHaveBeenCalledWith('s1', 'agent-a', 'retain.detached')
  })

  it('only looks at the actor whose retain changed', async () => {
    const store = useRuntimeStateStore.getState()
    store.syncActorPresenceBatch([presence('agent-a', ['s1']), presence('agent-b', ['s1'])])
    store.syncActorPresenceBatch([presence('agent-b', [])])

    await settle()

    expect(releaseDetachedTurn).toHaveBeenCalledTimes(1)
    expect(releaseDetachedTurn).toHaveBeenCalledWith('s1', 'agent-b', 'retain.detached')
  })
})
