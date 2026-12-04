import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ catalogCalls: 0 }))

vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === 'get_daemon_http_info') {
      return { base_url: 'http://127.0.0.1:1111', root_token: 'root-xyz' }
    }
    return null
  }),
}))

import {
  MODEL_CATALOG_REUSE_MS,
  getDaemonModelCatalog,
  invalidateDaemonConnection,
  putDaemonDeviceProviderAuth,
  resetDaemonModelCatalogCacheForTests,
} from '@/lib/daemon/daemon-local-client'

const CATALOG = { backends: [{ backend: 'pi', models: [{ ref: 'team/max', display_name: 'Max' }] }] }

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response
}

beforeEach(() => {
  h.catalogCalls = 0
  invalidateDaemonConnection()
  resetDaemonModelCatalogCacheForTests()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url)
      if (u.endsWith('/v1/auth/exchange')) return json({ token: 'sess', expires_in: 3600 })
      if (u.endsWith('/model-catalog')) {
        h.catalogCalls += 1
        return json(CATALOG)
      }
      if (u.endsWith('/v1/providers/openai/auth')) return json({ outcome: 'applied_live' })
      throw new Error(`unexpected fetch ${url}`)
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('getDaemonModelCatalog reuse', () => {
  it('shares one request between concurrent callers', async () => {
    const results = await Promise.all([
      getDaemonModelCatalog('ws'),
      getDaemonModelCatalog('ws'),
      getDaemonModelCatalog('ws'),
    ])
    expect(h.catalogCalls).toBe(1)
    expect(results.every((r) => r?.backends[0].models[0].ref === 'team/max')).toBe(true)
  })

  it('reuses a fresh answer, then asks again once it is stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await getDaemonModelCatalog('ws')
    await getDaemonModelCatalog('ws')
    expect(h.catalogCalls).toBe(1)
    vi.setSystemTime(Date.now() + MODEL_CATALOG_REUSE_MS + 1)
    await getDaemonModelCatalog('ws')
    expect(h.catalogCalls).toBe(2)
  })

  it('a provider change drops the reused answer', async () => {
    await getDaemonModelCatalog('ws')
    await putDaemonDeviceProviderAuth('openai', { api_key: 'k' })
    await getDaemonModelCatalog('ws')
    expect(h.catalogCalls).toBe(2)
  })
})
