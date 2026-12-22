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
    wechatpad: {
      enabled: false,
      serverUrl: 'http://127.0.0.1:3010',
      callbackPort: 9101,
      accountWxid: '',
      dmPolicy: 'allowlist' as const,
      allowFrom: [] as string[],
      groupPolicy: 'allowlist' as const,
      groupAllowFrom: [] as string[],
    },
    wechatpadIsLoading: false,
    wechatpadGatewayStatus: { status: 'disconnected' as const, errorMessage: '' },
    wechatpadHasChanges: false,
    loadWechatpadConfig: vi.fn(),
    saveWechatpadConfig: vi.fn(),
    startWechatpadGateway: vi.fn(),
    stopWechatpadGateway: vi.fn(),
    refreshWechatpadStatus: vi.fn(),
    setWechatpadHasChanges: vi.fn(),
    toggleWechatpadEnabled: vi.fn(),
  },
}))

vi.mock('@/stores/channels-store', () => ({
  useChannelsStore: vi.fn((selector?: (s: typeof storeState) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
  ),
  defaultWeChatPadConfig: storeState.wechatpad,
}))
vi.mock('@/hooks/use-channel-config', () => ({
  useChannelConfig: () => ({
    localConfig: storeState.wechatpad,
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
vi.mock('@/lib/utils', () => ({
  cn: (...args: string[]) => args.join(' '),
}))

import { WeChatPadChannel } from '../Wechatpad'

describe('WeChatPadChannel', () => {
  it('renders the iPad-protocol WeChat header', () => {
    render(<WeChatPadChannel />)
    expect(screen.getByText('WeChat (iPad protocol)')).toBeTruthy()
  })

  it('warns that an empty allowlist admits nobody', () => {
    render(<WeChatPadChannel />)
    fireEvent.click(screen.getByText('WeChat (iPad protocol)'))
    expect(screen.getByText('Who can talk to the agent')).toBeTruthy()
    expect(
      screen.getByText('Nobody is on the list yet, so the agent will not answer anyone.'),
    ).toBeTruthy()
  })
})
