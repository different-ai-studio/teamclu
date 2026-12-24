import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { AgentNotPermittedNotice } from '../AgentNotPermittedNotice'
import { useAgentNotPermittedStore } from '@/stores/agent-not-permitted-store'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === 'string') return fallback
      const opts = (fallback ?? {}) as Record<string, unknown>
      const template = (opts.defaultValue as string | undefined) ?? key
      return template.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(opts[name] ?? ''))
    },
  }),
}))

describe('AgentNotPermittedNotice', () => {
  beforeEach(() => {
    useAgentNotPermittedStore.setState({ bySession: {} })
  })

  it('names the refused agents above that session’s composer, in muted ink', () => {
    useAgentNotPermittedStore.getState().show('s-1', {
      messageId: 'm-1',
      agentIds: ['a', 'b'],
      agentNames: ['销售助手', '财务助手'],
    })
    render(<AgentNotPermittedNotice sessionId="s-1" />)
    const notice = screen.getByTestId('agent-not-permitted-notice')
    expect(notice).toHaveTextContent('你没有使用 销售助手、财务助手 的权限')
    expect(notice.className).toContain('text-muted-foreground')
    expect(notice.className).not.toContain('coral')
  })

  it('shows nothing for another session, and goes away when dismissed', () => {
    useAgentNotPermittedStore.getState().show('s-1', { messageId: 'm-1', agentIds: ['a'], agentNames: ['销售助手'] })
    const { rerender } = render(<AgentNotPermittedNotice sessionId="s-2" />)
    expect(screen.queryByTestId('agent-not-permitted-notice')).toBeNull()

    rerender(<AgentNotPermittedNotice sessionId="s-1" />)
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    })
    expect(screen.queryByTestId('agent-not-permitted-notice')).toBeNull()
    expect(useAgentNotPermittedStore.getState().bySession['s-1']).toBeUndefined()
  })
})
