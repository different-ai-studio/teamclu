import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const load = vi.fn(async () => {})
const reset = vi.fn()
vi.mock('@/stores/pending-approvals-store', () => ({
  usePendingApprovalsStore: { getState: () => ({ load, reset }) },
}))

const { usePendingApprovalsRefresh, PENDING_APPROVALS_REFRESH_MS } = await import('../use-pending-approvals-refresh')

beforeEach(() => {
  vi.useFakeTimers()
  load.mockClear()
  reset.mockClear()
})
afterEach(() => vi.useRealTimers())

describe('usePendingApprovalsRefresh', () => {
  it('loads at once, on a timer, and when the window comes back', () => {
    const { unmount } = renderHook(() => usePendingApprovalsRefresh('t1', 'u1'))
    expect(load.mock.calls).toEqual([['t1']])
    window.dispatchEvent(new Event('focus'))
    expect(load).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(6_000)
    window.dispatchEvent(new Event('focus'))
    expect(load).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(PENDING_APPROVALS_REFRESH_MS)
    expect(load).toHaveBeenCalledTimes(3)

    unmount()
    vi.advanceTimersByTime(PENDING_APPROVALS_REFRESH_MS * 2)
    window.dispatchEvent(new Event('focus'))
    expect(load).toHaveBeenCalledTimes(3)
    expect(reset).toHaveBeenCalled()
  })

  it('starts over for another account in the same team', () => {
    const { rerender } = renderHook(({ user }) => usePendingApprovalsRefresh('t1', user), {
      initialProps: { user: 'u1' },
    })
    rerender({ user: 'u2' })
    expect(reset).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('does nothing without a team or an account', () => {
    renderHook(() => usePendingApprovalsRefresh(null, 'u1'))
    renderHook(() => usePendingApprovalsRefresh('t1', null))
    expect(load).not.toHaveBeenCalled()
  })
})
