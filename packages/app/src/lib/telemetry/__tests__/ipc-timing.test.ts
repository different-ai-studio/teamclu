import { beforeEach, describe, expect, it } from 'vitest'
import { ipcTimingSnapshot, resetIpcTiming, trackInvoke } from '../ipc-timing'

describe('ipc timing', () => {
  let clock = 0
  const now = () => clock

  beforeEach(() => {
    resetIpcTiming()
    clock = 1_000_000
  })

  it('lists calls still pending past a second, oldest first', async () => {
    let release!: () => void
    const blocked = trackInvoke('plugin:fs|exists', () => new Promise<void>((r) => (release = r)), now)
    clock += 500
    void trackInvoke('plugin:fs|stat', () => new Promise(() => {}), now)
    clock += 4_800
    expect(ipcTimingSnapshot(clock).pendingInvokes).toEqual([
      'plugin:fs|exists 5300ms',
      'plugin:fs|stat 4800ms',
    ])
    release()
    await blocked
    expect(ipcTimingSnapshot(clock).pendingInvokes).toEqual(['plugin:fs|stat 4800ms'])
  })

  it('keeps slow calls for a minute, including ones that reject', async () => {
    const failing = trackInvoke(
      'team_skill_list_draft_recoveries',
      () => {
        clock += 9_700
        return Promise.reject(new Error('nope'))
      },
      now,
    )
    await expect(failing).rejects.toThrow('nope')
    await trackInvoke('get_daemon_http_info', async () => 'fast', now)
    clock += 300
    expect(ipcTimingSnapshot(clock).slowInvokes).toEqual(['team_skill_list_draft_recoveries 9700ms -300ms'])
    expect(ipcTimingSnapshot(clock + 61_000).slowInvokes).toEqual([])
  })

  it('passes results and sync throws through untouched, and ignores the heartbeat', async () => {
    await expect(trackInvoke('x', async () => 42, now)).resolves.toBe(42)
    expect(() =>
      trackInvoke('y', () => {
        throw new Error('sync')
      }, now),
    ).toThrow('sync')
    void trackInvoke('ui_heartbeat', () => new Promise(() => {}), now)
    clock += 5_000
    expect(ipcTimingSnapshot(clock).pendingInvokes).toEqual([])
  })
})
