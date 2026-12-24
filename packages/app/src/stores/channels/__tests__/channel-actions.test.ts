import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

vi.mock('@/lib/daemon/amuxd-channels', () => {
  class AmuxdUnreachableError extends Error {
    constructor() {
      super('amuxd unreachable')
      this.name = 'AmuxdUnreachableError'
    }
  }
  return {
    listChannels: vi.fn(),
    loadChannelConfig: vi.fn(),
    saveChannelConfig: vi.fn(),
    reloadChannels: vi.fn(),
    AmuxdUnreachableError,
  }
})

import {
  listChannels,
  loadChannelConfig,
  saveChannelConfig,
  reloadChannels,
} from '@/lib/daemon/amuxd-channels'

type StatusCase = {
  name: string
  platform: string
  load: (set: ReturnType<typeof vi.fn>) => Promise<void>
  statusKey: string
  connected: Record<string, unknown>
}

describe('channel store actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(loadChannelConfig).mockResolvedValue(null)
  })

  async function loadCases(): Promise<StatusCase[]> {
    const { createDiscordActions } = await import('../discord')
    const { createFeishuActions } = await import('../feishu')
    const { createEmailActions } = await import('../email')
    const { createKookActions } = await import('../kook')
    const { createWechatActions } = await import('../wechat')
    const { createWechatpadActions } = await import('../wechatpad')
    const { createSeaTalkActions } = await import('../seatalk')
    return [
      {
        name: 'discord',
        platform: 'discord',
        load: (set) => createDiscordActions(set).loadConfig(),
        statusKey: 'gatewayStatus',
        connected: { status: 'connected', discordConnected: true, connectedGuilds: [] },
      },
      {
        name: 'feishu',
        platform: 'feishu',
        load: (set) => createFeishuActions(set).loadFeishuConfig(),
        statusKey: 'feishuGatewayStatus',
        connected: { status: 'connected' },
      },
      {
        name: 'email',
        platform: 'email',
        load: (set) => createEmailActions(set).loadEmailConfig(),
        statusKey: 'emailGatewayStatus',
        connected: { status: 'connected' },
      },
      {
        name: 'kook',
        platform: 'kook',
        load: (set) => createKookActions(set).loadKookConfig(),
        statusKey: 'kookGatewayStatus',
        connected: { status: 'connected', connectedGuilds: [] },
      },
      {
        name: 'wechat',
        platform: 'wechat',
        load: (set) => createWechatActions(set).loadWechatConfig(),
        statusKey: 'wechatGatewayStatus',
        connected: { status: 'connected' },
      },
      {
        name: 'wechatpad',
        platform: 'wechatpad',
        load: (set) => createWechatpadActions(set).loadWechatpadConfig(),
        statusKey: 'wechatpadGatewayStatus',
        connected: { status: 'connected' },
      },
      {
        name: 'seatalk',
        platform: 'seatalk',
        load: (set) => createSeaTalkActions(set).loadSeaTalkConfig(),
        statusKey: 'seatalkGatewayStatus',
        connected: { status: 'connected' },
      },
    ]
  }

  it('maps a connected daemon row onto each channel status slot', async () => {
    const loaded = await loadCases()
    for (const c of loaded) {
      vi.mocked(listChannels).mockResolvedValueOnce([
        { platform: c.platform, enabled: true, connected: true, lastError: null },
      ])
      const set = vi.fn()
      await c.load(set)
      const final = set.mock.calls[set.mock.calls.length - 1][0]
      expect(final[c.statusKey], c.name).toEqual(c.connected)
    }
  })

  it('maps lastError onto the error status for each channel', async () => {
    const loaded = await loadCases()
    for (const c of loaded) {
      vi.mocked(listChannels).mockResolvedValueOnce([
        { platform: c.platform, enabled: true, connected: false, lastError: 'boom' },
      ])
      const set = vi.fn()
      await c.load(set)
      const final = set.mock.calls[set.mock.calls.length - 1][0]
      expect(final[c.statusKey].status, c.name).toBe('error')
      expect(final[c.statusKey].errorMessage, c.name).toBe('boom')
    }
  })

  it('treats a missing daemon row as disconnected', async () => {
    const loaded = await loadCases()
    for (const c of loaded) {
      vi.mocked(listChannels).mockResolvedValueOnce([])
      const set = vi.fn()
      await c.load(set)
      const final = set.mock.calls[set.mock.calls.length - 1][0]
      expect(final[c.statusKey].status, c.name).toBe('disconnected')
    }
  })

  it('save reloads the daemon after writing discord config', async () => {
    const { createDiscordActions } = await import('../discord')
    const set = vi.fn()
    const actions = createDiscordActions(set)
    const config = {
      enabled: true,
      token: 't',
      dm: { enabled: true, policy: 'allowlist', allowFrom: [], groupEnabled: false, groupChannels: [] },
      guilds: {},
    }
    await actions.saveDiscordConfig(config)
    expect(saveChannelConfig).toHaveBeenCalledWith('discord', config)
    expect(reloadChannels).toHaveBeenCalled()
  })
})
