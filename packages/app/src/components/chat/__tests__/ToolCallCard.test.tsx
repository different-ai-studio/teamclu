import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ToolCallCard } from '../ToolCallCard'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key,
  }),
}))

describe('ToolCallCard', () => {
  it('shows the ACP command intent stored in _description', () => {
    render(
      <ToolCallCard
        toolCall={{
          id: 'bash-1',
          name: 'Bash',
          toolKind: 'execute',
          status: 'completed',
          arguments: {
            _description: 'List workspace files',
            command: 'ls -la',
          },
          duration: 120,
          startTime: new Date(),
        }}
      />,
    )

    expect(screen.getByText('List workspace files')).toBeInTheDocument()
    expect(screen.queryByText('Execute command')).not.toBeInTheDocument()
  })

  it('recovers the completed command title from raw output', () => {
    render(
      <ToolCallCard
        toolCall={{
          id: 'bash-2',
          name: 'bash',
          toolKind: 'execute',
          status: 'completed',
          arguments: { command: 'pnpm typecheck' },
          rawOutput: {
            status: 'completed',
            title: 'Validate TypeScript types',
          },
          startTime: new Date(),
        }}
      />,
    )

    expect(screen.getByText('Validate TypeScript types')).toBeInTheDocument()
  })

  it('shows the command while an intent description is unavailable', () => {
    render(
      <ToolCallCard
        toolCall={{
          id: 'bash-3',
          name: 'bash',
          toolKind: 'execute',
          status: 'calling',
          arguments: { command: 'ps' },
          startTime: new Date(),
        }}
      />,
    )

    expect(screen.getByText('ps')).toBeInTheDocument()
    expect(screen.queryByText('Execute command')).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Running' })).toHaveAttribute('data-revealed', 'false')
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()
  })

  it('keeps the breathing light for the first five seconds of a timed command', () => {
    render(
      <ToolCallCard
        toolCall={{
          id: 'bash-4',
          name: 'bash',
          toolKind: 'execute',
          status: 'calling',
          arguments: { command: 'ps', timeout: 10 },
          startTime: new Date(),
        }}
      />,
    )

    expect(screen.getByRole('status', { name: 'Running' })).toHaveAttribute('data-revealed', 'false')
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()
  })

  it('turns the light into a countdown bar once the command has run for five seconds', () => {
    render(
      <ToolCallCard
        toolCall={{
          id: 'bash-4b',
          name: 'bash',
          toolKind: 'execute',
          status: 'calling',
          arguments: { command: 'ps', timeout: 60 },
          startTime: new Date(Date.now() - 6_000),
        }}
      />,
    )

    expect(screen.getByRole('meter', { name: 'Command timeout' })).toHaveAttribute('data-revealed', 'true')
  })

  it('drops the countdown once the bash call finishes', () => {
    render(
      <ToolCallCard
        toolCall={{
          id: 'bash-5',
          name: 'bash',
          toolKind: 'execute',
          status: 'completed',
          arguments: { command: 'ps', timeout: 10 },
          duration: 400,
          startTime: new Date(),
        }}
      />,
    )

    expect(screen.queryByTestId('bash-countdown')).not.toBeInTheDocument()
    expect(screen.getByText('400ms')).toBeInTheDocument()
  })
})
