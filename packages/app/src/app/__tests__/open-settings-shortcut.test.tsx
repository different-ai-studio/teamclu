import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const openSettings = vi.fn()
const platform = vi.hoisted(() => ({ mac: false }))

vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  isTauri: () => true,
}))
vi.mock('@/lib/platform', () => ({ isMacPlatform: () => platform.mac }))
vi.mock('@/stores/ui', () => ({ useUIStore: { getState: () => ({ openSettings }) } }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/mqtt/mqtt-bridge', () => ({ listenForDaemonLiveStatus: vi.fn(async () => () => {}) }))

import { isOpenSettingsShortcut, useAppMenuOpenSettings } from '../shell-hooks'

function press(init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { cancelable: true, ...init })
  window.dispatchEvent(event)
  return event
}

afterEach(() => {
  openSettings.mockClear()
  platform.mac = false
})

describe('isOpenSettingsShortcut', () => {
  it('matches Ctrl+, and nothing with another modifier', () => {
    const base = { key: ',', code: 'Comma', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }
    expect(isOpenSettingsShortcut(base)).toBe(true)
    expect(isOpenSettingsShortcut({ ...base, key: 'x' })).toBe(true) // layout maps Comma elsewhere
    expect(isOpenSettingsShortcut({ ...base, ctrlKey: false })).toBe(false)
    expect(isOpenSettingsShortcut({ ...base, shiftKey: true })).toBe(false)
    expect(isOpenSettingsShortcut({ ...base, altKey: true })).toBe(false)
    expect(isOpenSettingsShortcut({ ...base, metaKey: true })).toBe(false)
    expect(isOpenSettingsShortcut({ ...base, key: '.', code: 'Period' })).toBe(false)
  })
})

describe('useAppMenuOpenSettings', () => {
  // Windows has no menu bar, so no accelerator: the page catches Ctrl+, itself.
  it('opens Settings on Ctrl+, off macOS', () => {
    const { unmount } = renderHook(() => useAppMenuOpenSettings())
    const event = press({ key: ',', code: 'Comma', ctrlKey: true })
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)

    unmount()
    press({ key: ',', code: 'Comma', ctrlKey: true })
    expect(openSettings).toHaveBeenCalledTimes(1)
  })

  // macOS keeps ⌘, on the native menu; Ctrl+, there is left alone.
  it('leaves the key to the native menu on macOS', () => {
    platform.mac = true
    const { unmount } = renderHook(() => useAppMenuOpenSettings())
    const event = press({ key: ',', code: 'Comma', ctrlKey: true })
    expect(openSettings).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    unmount()
  })
})
