import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, d?: string) => d ?? k,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}))

const { storeState } = vi.hoisted(() => ({
  storeState: {
    seatalk: { enabled: false, bots: [] as Array<{ appId: string; appSecret: string }> },
    seatalkIsLoading: false,
    seatalkGatewayStatus: { status: 'disconnected' as const, errorMessage: '' },
    seatalkHasChanges: false,
    seatalkIsTesting: false,
    seatalkTestResult: null,
    saveSeaTalkConfig: vi.fn(),
    startSeaTalkGateway: vi.fn(),
    stopSeaTalkGateway: vi.fn(),
    refreshSeaTalkStatus: vi.fn(),
    testSeaTalkCredentials: vi.fn(),
    clearSeaTalkTestResult: vi.fn(),
    setSeaTalkHasChanges: vi.fn(),
    toggleSeaTalkEnabled: vi.fn(),
  },
}))

vi.mock('@/stores/channels-store', () => ({
  useChannelsStore: vi.fn((selector?: (s: typeof storeState) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
  ),
}))
vi.mock('@/hooks/use-channel-config', () => ({
  useChannelConfig: () => ({
    localConfig: storeState.seatalk,
    updateLocalConfig: vi.fn(),
    isConnecting: false,
    isRunning: false,
    isSaving: false,
    handleSave: vi.fn(),
    handleRestart: vi.fn(),
  }),
}))
vi.mock('../use-channel-runtime-defaults', () => ({
  useChannelRuntimeDefaults: () => ({
    ready: true,
    workspaces: [],
    models: [],
    inheritedWorkspaceId: null,
    inheritedModel: null,
  }),
}))
vi.mock('@/lib/team/channel-secret-presence', () => ({
  loadChannelSecretKeys: vi.fn(async () => new Set()),
  botSecretPath: (platform: string, botId: string, field: string) =>
    `channels.${platform}.bots[${botId}].${field}`,
  channelSecretPath: (platform: string, field: string) => `channels.${platform}.${field}`,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@/lib/utils', () => ({
  cn: (...args: string[]) => args.join(' '),
  openExternalUrl: vi.fn(),
}))

import { SeaTalkChannel } from '../Seatalk'

describe('SeaTalkChannel', () => {
  it('renders the SeaTalk Gateway header', () => {
    render(<SeaTalkChannel />)
    expect(screen.getByText('SeaTalk Gateway')).toBeTruthy()
  })

  it('returns null when seatalk config is missing', async () => {
    const mod = (await import('@/stores/channels-store')) as {
      useChannelsStore: ReturnType<typeof vi.fn>
    }
    mod.useChannelsStore.mockReturnValueOnce({
      ...storeState,
      seatalk: null,
    })
    const { container } = render(<SeaTalkChannel />)
    expect(container.innerHTML).toBe('')
  })

  it('shows the setup prompt until a bot is configured', () => {
    render(<SeaTalkChannel />)
    fireEvent.click(screen.getByText('SeaTalk Gateway'))
    expect(screen.getByText('Set up SeaTalk Bot')).toBeTruthy()
  })
})
