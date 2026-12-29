import { afterEach, expect, it, vi } from 'vitest'

vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) =>
    cmd === 'get_daemon_http_info' ? { base_url: 'http://127.0.0.1:1111', root_token: 'root' } : null,
  ),
}))

import { daemonAppOps, invalidateDaemonConnection } from '@/lib/daemon/daemon-local-client'

afterEach(() => {
  invalidateDaemonConnection()
  vi.unstubAllGlobals()
})

it('an older daemon sees only an unknown action and never receives a legacy write', async () => {
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/auth/exchange')) return Response.json({ token: 't', expires_in: 3600 })
    calls.push(JSON.parse(String(init.body)))
    return Response.json({ v: 1, ok: false, error: { code: 'unknown_action' } })
  })
  const body = {
    action: 'agent_enable',
    appId: '11111111-2222-4333-8444-555555555555',
    appEnvironmentId: '21111111-2222-4333-8444-555555555555',
    args: { session: 's1' },
  }
  expect(await daemonAppOps(body)).toMatchObject({ ok: false, code: 'daemon_too_old' })
  expect(calls).toEqual([{ ...body, action: 'b2_agent_enable' }])
})
