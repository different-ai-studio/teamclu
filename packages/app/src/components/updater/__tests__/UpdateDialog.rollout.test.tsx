import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, act } from '@testing-library/react'

const mockInvoke = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}))

vi.mock('@/lib/config/remote-features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/config/remote-features')>()
  return {
    ...actual,
    getFeatures: () => ({ ...actual.getFeatures(), updater: true }),
  }
})

describe('UpdateDialog team rollout recheck', () => {
  const originalTauri = (window as unknown as { __TAURI__?: unknown }).__TAURI__

  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('DEV', false)
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(undefined)
    ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = {}
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    if (originalTauri === undefined) {
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__
    } else {
      ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = originalTauri
    }
  })

  it('silently checks for updates when the local-cache team gate syncs a team', async () => {
    const { UpdateDialogContainer } = await import('../UpdateDialog')
    const { useUpdaterStore } = await import('@/stores/updater')
    const { useAutoUpdatePreferenceStore } = await import('@/stores/auto-update-preference-store')
    const { setLocalCacheTeamGate } = await import('@/stores/current-team')

    const checkForUpdates = vi.fn().mockResolvedValue(undefined)
    useAutoUpdatePreferenceStore.setState({ mode: 'auto-download' })
    useUpdaterStore.setState({
      update: { state: 'idle' },
      pendingUpdate: null,
      checkForUpdates,
    })

    // Ensure clean starting gate state.
    await setLocalCacheTeamGate(null)
    checkForUpdates.mockClear()

    render(<UpdateDialogContainer />)

    // Syncing team A triggers one silent check.
    await act(async () => {
      await setLocalCacheTeamGate('team-a')
    })
    expect(checkForUpdates).toHaveBeenCalledTimes(1)
    expect(checkForUpdates).toHaveBeenLastCalledWith(true)

    // Re-syncing the same team does not re-check.
    await act(async () => {
      await setLocalCacheTeamGate('team-a')
    })
    expect(checkForUpdates).toHaveBeenCalledTimes(1)

    // Switching to team B re-checks.
    await act(async () => {
      await setLocalCacheTeamGate('team-b')
    })
    expect(checkForUpdates).toHaveBeenCalledTimes(2)

    // Signing out does not trigger a check, and re-entering team B checks again.
    await act(async () => {
      await setLocalCacheTeamGate(null)
    })
    expect(checkForUpdates).toHaveBeenCalledTimes(2)

    await act(async () => {
      await setLocalCacheTeamGate('team-b')
    })
    expect(checkForUpdates).toHaveBeenCalledTimes(3)
  })

  it('does not re-check on team switch in manual update mode', async () => {
    const { UpdateDialogContainer } = await import('../UpdateDialog')
    const { useUpdaterStore } = await import('@/stores/updater')
    const { useAutoUpdatePreferenceStore } = await import('@/stores/auto-update-preference-store')
    const { setLocalCacheTeamGate } = await import('@/stores/current-team')

    const checkForUpdates = vi.fn().mockResolvedValue(undefined)
    useAutoUpdatePreferenceStore.setState({ mode: 'manual' })
    useUpdaterStore.setState({
      update: { state: 'idle' },
      pendingUpdate: null,
      checkForUpdates,
    })

    await setLocalCacheTeamGate(null)
    render(<UpdateDialogContainer />)

    await act(async () => {
      await setLocalCacheTeamGate('team-a')
    })
    expect(checkForUpdates).not.toHaveBeenCalled()
  })
})
