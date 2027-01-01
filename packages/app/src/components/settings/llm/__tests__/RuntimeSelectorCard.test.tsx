import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { RuntimeSelectorCard } from '../RuntimeSelectorCard'
import { FALLBACK_ACP_PRESETS, type AcpRuntimeStatus } from '@/lib/daemon/daemon-acp-runtime'

const saveMock = vi.fn().mockResolvedValue(undefined)
const restartMock = vi.fn().mockResolvedValue(undefined)

vi.mock('@/lib/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils')>()
  return {
    ...actual,
    isTauri: () => true,
  }
})

vi.mock('@/lib/daemon/daemon-acp-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/daemon/daemon-acp-runtime')>()
  return {
    ...actual,
    saveLocalRuntimeConfig: (...args: unknown[]) => saveMock(...args),
    restartLocalDaemon: (...args: unknown[]) => restartMock(...args),
  }
})

const piStatus: AcpRuntimeStatus = {
  activeRuntime: 'pi',
  configuredRuntime: 'pi',
  acp: {
    provider: 'antigravity',
    providerName: 'Antigravity (agy)',
    command: 'agy',
    args: ['acp', '--stdio', '--dangerously-skip-permissions=false'],
    binaryFound: true,
    resolvedPath: 'C:\\Program Files\\agy\\agy.exe',
    loginHint: 'agy login',
  },
  presets: FALLBACK_ACP_PRESETS,
}

describe('RuntimeSelectorCard', () => {
  beforeEach(() => {
    saveMock.mockClear()
    restartMock.mockClear()
  })

  it('reveals level-2 ACP presets when ACP mode is selected and saves on apply', async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined)
    render(<RuntimeSelectorCard status={piStatus} loading={false} onApplied={onApplied} />)

    // Level-2 presets are hidden while Pi is selected.
    expect(screen.queryByText('Antigravity (agy)')).toBeNull()

    // Switch Level 1 to ACP.
    fireEvent.click(screen.getByRole('radio', { name: /ACP/ }))
    expect(screen.getByText('Antigravity (agy)')).toBeInTheDocument()
    expect(screen.getByText('Claude Code (ACP)')).toBeInTheDocument()
    expect(screen.getByText('Codex (ACP)')).toBeInTheDocument()
    expect(screen.getByText('Cursor (ACP)')).toBeInTheDocument()

    // Switch Level 2 preset to Claude Code and verify command preview updates.
    fireEvent.click(screen.getByText('Claude Code (ACP)'))
    // Appears on the preset card and in the command preview.
    expect(screen.getAllByText('claude-agent-acp').length).toBeGreaterThanOrEqual(2)

    // Switch back to Antigravity and click apply + restart.
    fireEvent.click(screen.getByText('Antigravity (agy)'))
    fireEvent.click(screen.getByRole('button', { name: /保存并重启服务/ }))

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledWith({
        runtime: 'acp',
        provider: 'antigravity',
        command: null,
        args: null,
      })
      expect(restartMock).toHaveBeenCalledTimes(1)
      expect(onApplied).toHaveBeenCalledTimes(1)
    })
  })
})
