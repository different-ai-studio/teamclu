import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  info: vi.fn(),
  send: vi.fn(async (..._args: unknown[]) => 'sent'),
  focused: vi.fn(async () => true),
}))
vi.mock('sonner', () => ({ toast: { info: m.info } }))
vi.mock('@/lib/ui/notification-service', () => ({
  notificationService: { send: m.send, windowIsFocused: m.focused },
}))

import { announceNewApprovals, trackApprovalsListOpen } from '../announce'
import { useUIStore } from '@/stores/ui'
import type { ApprovalRequest } from '@/lib/backend/cloud-api/approvals'

const req = (id: string, actionName = '修改客户手机号') => ({ id, actionName }) as ApprovalRequest

beforeEach(() => {
  m.info.mockClear()
  m.send.mockClear()
  m.focused.mockResolvedValue(true)
  useUIStore.setState({ currentView: 'chat', sidebarFilter: { kind: 'all' } })
})

describe('announceNewApprovals', () => {
  it('shows a toast in the app, whose button opens the list even from settings', async () => {
    useUIStore.setState({ currentView: 'settings' })
    await announceNewApprovals([req('a')])
    expect(m.send).not.toHaveBeenCalled()
    const options = m.info.mock.calls[0][1]
    expect(options.description).toBe('修改客户手机号')
    options.action.onClick()
    expect(useUIStore.getState().sidebarFilter).toEqual({ kind: 'approvals' })
    expect(useUIStore.getState().currentView).toBe('chat')
  })

  it('sends one system notification for several requests when the window is not in front', async () => {
    m.focused.mockResolvedValue(false)
    await announceNewApprovals([req('a'), req('b')])
    expect(m.info).not.toHaveBeenCalled()
    expect(m.send).toHaveBeenCalledTimes(1)
    expect(String(m.send.mock.calls[0][2])).toContain('2')
    ;(m.send.mock.calls[0][4] as () => void)()
    expect(useUIStore.getState().sidebarFilter).toEqual({ kind: 'approvals' })
  })

  it('stays quiet only while the list is on screen in a focused window', async () => {
    const release = trackApprovalsListOpen()
    await announceNewApprovals([req('a')])
    expect(m.info).not.toHaveBeenCalled()
    m.focused.mockResolvedValue(false)
    await announceNewApprovals([req('b')])
    expect(m.send).toHaveBeenCalledTimes(1)
    release()
    m.focused.mockResolvedValue(true)
    await announceNewApprovals([req('c')])
    expect(m.info).toHaveBeenCalledTimes(1)
  })
})
