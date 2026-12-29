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
    wechat: { enabled: false, botToken: '', accountId: '', baseUrl: 'https://ilinkai.weixin.qq.com' },
    wechatIsLoading: false,
    wechatGatewayStatus: { status: 'disconnected' as const, errorMessage: '', accountId: '' },
    wechatHasChanges: false,
    loadWechatConfig: vi.fn(),
    saveWechatConfig: vi.fn(),
    startWechatGateway: vi.fn(),
    stopWechatGateway: vi.fn(),
    refreshWechatStatus: vi.fn(),
    setWechatHasChanges: vi.fn(),
    toggleWechatEnabled: vi.fn(),
  },
}))

vi.mock('@/stores/channels-store', () => ({
  useChannelsStore: vi.fn((selector?: (s: typeof storeState) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
  ),
  defaultWeChatConfig: {
    enabled: false,
    botToken: '',
    accountId: '',
    baseUrl: 'https://ilinkai.weixin.qq.com',
  },
}))
vi.mock('@/hooks/use-channel-config', () => ({
  useChannelConfig: () => ({
    localConfig: storeState.wechat,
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
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/lib/utils', () => ({
  cn: (...args: string[]) => args.join(' '),
  openExternalUrl: vi.fn(),
}))
vi.mock('@/lib/config/build-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/config/build-config')>()
  return {
    ...actual,
    appDisplayName: 'TeamClu',
  }
})
vi.mock('qrcode.react', () => ({
  QRCodeSVG: () => <div data-testid="qr" />,
}))

import { WeChatChannel } from '../Wechat'

describe('WeChatChannel', () => {
  it('renders the WeChat Gateway header', () => {
    render(<WeChatChannel />)
    expect(screen.getByText('WeChat Gateway')).toBeTruthy()
  })

  it('prompts for QR setup when no bot token is stored', () => {
    render(<WeChatChannel />)
    fireEvent.click(screen.getByText('WeChat Gateway'))
    expect(screen.getByText('Set up WeChat Integration')).toBeTruthy()
    expect(screen.getByText('Start Setup')).toBeTruthy()
  })

  it('loads config on mount', () => {
    render(<WeChatChannel />)
    expect(storeState.loadWechatConfig).toHaveBeenCalled()
  })
})
