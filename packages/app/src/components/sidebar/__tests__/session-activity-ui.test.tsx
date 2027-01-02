import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  formatSessionActivitySummary,
  KindActiveDot,
  KindActivityBadge,
  SessionActivityBadge,
} from '../session-activity-ui'

const mockT = (
  _key: string,
  fallback: string,
  options?: Record<string, unknown>,
) =>
  fallback.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options?.[k] ?? ''))

describe('session-activity-ui', () => {
  it('formats every running and waiting summary variant', () => {
    expect(
      formatSessionActivitySummary(
        { state: 'running', kind: 'streaming', phase: 'starting' },
        mockT,
      ),
    ).toBe('Starting…')

    expect(
      formatSessionActivitySummary(
        { state: 'running', kind: 'streaming', phase: 'thinking' },
        mockT,
      ),
    ).toBe('Thinking…')

    expect(
      formatSessionActivitySummary(
        { state: 'running', kind: 'streaming', phase: 'tool', toolName: 'Bash' },
        mockT,
      ),
    ).toBe('Running Bash…')

    expect(
      formatSessionActivitySummary(
        { state: 'running', kind: 'streaming', phase: 'responding' },
        mockT,
      ),
    ).toBe('Responding…')

    expect(
      formatSessionActivitySummary(
        { state: 'running', kind: 'streaming', phase: 'working', actorIds: ['a1'] },
        mockT,
        [{ actorId: 'a1', displayName: 'Coder' }],
      ),
    ).toBe('Coder is working…')

    expect(
      formatSessionActivitySummary(
        { state: 'running', kind: 'streaming', phase: 'working', actorIds: ['a1', 'a2'] },
        mockT,
      ),
    ).toBe('2 agents working…')

    expect(
      formatSessionActivitySummary(
        { state: 'waiting', kind: 'question', count: 1 },
        mockT,
      ),
    ).toBe('Waiting for your answer')

    expect(
      formatSessionActivitySummary(
        { state: 'waiting', kind: 'question', count: 3 },
        mockT,
      ),
    ).toBe('3 questions waiting for your answer')

    expect(
      formatSessionActivitySummary(
        { state: 'waiting', kind: 'retry' },
        mockT,
      ),
    ).toBe('Waiting to retry…')
  })

  it('sets role=img on standalone badge and aria-hidden when decorative', () => {
    const { rerender } = render(
      <SessionActivityBadge
        activity={{ state: 'running', kind: 'streaming', phase: 'thinking' }}
      />,
    )
    const standalone = screen.getByTestId('v2-session-activity-badge')
    expect(standalone).toHaveAttribute('role', 'img')
    expect(standalone).toHaveAttribute('aria-label')

    rerender(
      <SessionActivityBadge
        activity={{ state: 'running', kind: 'streaming', phase: 'thinking' }}
        decorative
      />,
    )
    const decorative = screen.getByTestId('v2-session-activity-badge')
    expect(decorative).toHaveAttribute('aria-hidden', 'true')
    expect(decorative).not.toHaveAttribute('role')
  })

  it('renders KindActiveDot and KindActivityBadge variants for running, question, and retry', () => {
    const { rerender } = render(
      <>
        <KindActiveDot variant="question" data-testid="dot" />
        <KindActivityBadge
          counts={{ running: 0, question: 2, retry: 0 }}
          data-testid="badge"
        />
      </>,
    )
    expect(screen.getByTestId('dot')).toHaveAttribute('data-variant', 'question')
    expect(screen.getByTestId('badge')).toHaveAttribute('data-variant', 'question')
    expect(screen.getByTestId('badge')).toHaveTextContent('2')

    rerender(
      <>
        <KindActiveDot variant="retry" data-testid="dot" />
        <KindActivityBadge
          counts={{ running: 0, question: 0, retry: 1 }}
          data-testid="badge"
        />
      </>,
    )
    expect(screen.getByTestId('dot')).toHaveAttribute('data-variant', 'retry')
    expect(screen.getByTestId('badge')).toHaveAttribute('data-variant', 'retry')
    expect(screen.getByTestId('badge')).toHaveTextContent('1')
  })
})
