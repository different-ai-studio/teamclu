import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EngagedAgentOfflineBanner } from '@/components/chat/EngagedAgentOfflineBanner'
import type { EngagedAgentUiEntry } from '@/hooks/use-engaged-agent-ui-states'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultValue?: string | Record<string, unknown>) =>
      typeof defaultValue === 'string' ? defaultValue : key,
  }),
}))

function stale(id: string): EngagedAgentUiEntry {
  return { agent: { id, displayName: id }, uiState: 'stale', syncHint: null } as EngagedAgentUiEntry
}

describe('EngagedAgentOfflineBanner — stale agents (#2211)', () => {
  it('offers rebinding when this team has no local agent (daemon is bound to another team)', () => {
    const onRebind = vi.fn()
    render(
      <EngagedAgentOfflineBanner
        entries={[stale('agent-team-a')]}
        localDaemonAgent={null}
        onRemoveAgent={vi.fn()}
        onSwitchToLocalAgent={vi.fn()}
        onRebindToCurrentTeam={onRebind}
      />,
    )
    fireEvent.click(screen.getByText('Rebind to current team'))
    expect(onRebind).toHaveBeenCalledOnce()
    expect(screen.queryByText('chat.sessionAgent.switchToLocal')).toBeNull()
  })

  it('offers switching instead when the daemon was re-initialised in this team', () => {
    render(
      <EngagedAgentOfflineBanner
        entries={[stale('old-local-id')]}
        localDaemonAgent={{ id: 'new-local-id', displayName: 'Local' }}
        onRemoveAgent={vi.fn()}
        onSwitchToLocalAgent={vi.fn()}
        onRebindToCurrentTeam={vi.fn()}
      />,
    )
    expect(screen.getByText('chat.sessionAgent.switchToLocal')).toBeTruthy()
    expect(screen.queryByText('Rebind to current team')).toBeNull()
  })
})
