import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, d?: string) => d ?? k,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}))

const { gate, features, storeState } = vi.hoisted(() => ({
  gate: { value: 'show' as 'show' | 'card' | 'wait' },
  features: {
    channels: {
      discord: true,
      feishu: true,
      email: true,
      kook: true,
      wecom: true,
      wechat: true,
      wechatpad: true,
      seatalk: true,
    },
  },
  storeState: {
    discord: { enabled: false },
    isLoading: false,
    error: null as string | null,
    loadConfig: vi.fn(),
    clearError: vi.fn(),
  },
}))

vi.mock('@/hooks/use-local-agent-install', () => ({
  useLocalAgentSectionGate: () => gate.value,
}))
vi.mock('@/lib/config/remote-features', () => ({
  useFeatures: () => features,
}))
vi.mock('@/stores/channels-store', () => ({
  useChannelsStore: vi.fn((selector?: (s: typeof storeState) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
  ),
}))
vi.mock('@/components/daemon/LocalAgentRequiredCard', () => ({
  LocalAgentRequiredCard: () => <div>local agent required</div>,
}))
vi.mock('../channels/Discord', () => ({ DiscordChannel: () => <div>Discord Gateway</div> }))
vi.mock('../channels/Feishu', () => ({ FeishuChannel: () => <div>Feishu Gateway</div> }))
vi.mock('../channels/Email', () => ({ EmailChannel: () => <div>Email Gateway</div> }))
vi.mock('../channels/Kook', () => ({ KookChannel: () => <div>KOOK Gateway</div> }))
vi.mock('../channels/Wecom', () => ({ WeComChannel: () => <div>WeCom Gateway</div> }))
vi.mock('../channels/Wechat', () => ({ WeChatChannel: () => <div>WeChat Gateway</div> }))
vi.mock('../channels/Wechatpad', () => ({
  WeChatPadChannel: () => <div>WeChat (iPad protocol)</div>,
}))
vi.mock('../channels/Seatalk', () => ({ SeaTalkChannel: () => <div>SeaTalk Gateway</div> }))
vi.mock('../channels/shared', () => ({
  SectionHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
  SettingCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import { ChannelsSection } from '../ChannelsSection'

describe('ChannelsSection', () => {
  beforeEach(() => {
    gate.value = 'show'
    storeState.error = null
    storeState.isLoading = false
    storeState.discord = { enabled: false }
    features.channels = {
      discord: true,
      feishu: true,
      email: true,
      kook: true,
      wecom: true,
      wechat: true,
      wechatpad: true,
      seatalk: true,
    }
    storeState.loadConfig.mockClear()
  })

  it('renders every flagged channel and loads config on mount', () => {
    render(<ChannelsSection />)
    expect(screen.getByText('Channels')).toBeTruthy()
    expect(screen.getByText('Discord Gateway')).toBeTruthy()
    expect(screen.getByText('Feishu Gateway')).toBeTruthy()
    expect(screen.getByText('Email Gateway')).toBeTruthy()
    expect(screen.getByText('KOOK Gateway')).toBeTruthy()
    expect(screen.getByText('WeCom Gateway')).toBeTruthy()
    expect(screen.getByText('WeChat Gateway')).toBeTruthy()
    expect(screen.getByText('WeChat (iPad protocol)')).toBeTruthy()
    expect(screen.getByText('SeaTalk Gateway')).toBeTruthy()
    expect(storeState.loadConfig).toHaveBeenCalled()
  })

  it('hides a channel whose remote flag is off', () => {
    features.channels.seatalk = false
    features.channels.wechatpad = false
    render(<ChannelsSection />)
    expect(screen.queryByText('SeaTalk Gateway')).toBeNull()
    expect(screen.queryByText('WeChat (iPad protocol)')).toBeNull()
    expect(screen.getByText('WeCom Gateway')).toBeTruthy()
  })

  it('asks for a local agent when the daemon is absent', () => {
    gate.value = 'card'
    render(<ChannelsSection />)
    expect(screen.getByText('local agent required')).toBeTruthy()
    expect(screen.queryByText('Channels')).toBeNull()
  })

  it('renders nothing while local-agent classification is in flight', () => {
    gate.value = 'wait'
    const { container } = render(<ChannelsSection />)
    expect(container.innerHTML).toBe('')
  })

  it('surfaces a store error', () => {
    storeState.error = 'amuxd unreachable'
    render(<ChannelsSection />)
    expect(screen.getByText('amuxd unreachable')).toBeTruthy()
  })
})
