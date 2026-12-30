import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bindPromotionSession, revokePromotionSession } from '../promotion-session'

const id = (n: number) => '00000000-0000-4000-8000-00000000000' + n
const target = { userId: id(1), teamId: id(2), appId: id(3), appEnvironmentId: id(4), requestId: id(5) }
const selection = { ...target, agentId: id(6), sessionId: id(7) }
const identity = { agentId: id(6), sessionId: id(7), deviceId: 'device', hostGenerationId: 'host' }
const receipt = { executionId: id(8), expiresAt: Date.now() + 300000 }
const path = `https://cloud.test/v1/apps/${id(3)}/environments/${id(4)}/requests/${id(5)}/session`
const local = 'http://127.0.0.1:5010'
let endpoint: { base_url: string; root_token: string }
let team: string
let activeTeam: string
let user: string
const send = vi.fn()
vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ auth: {} }) }))
vi.mock('@/lib/admin/support-session', () => ({ isInSupportSession: () => false }))
vi.mock('@/lib/config/server-config', () => ({ getEffectiveServerConfigSync: () => ({ cloudApiUrl: 'https://cloud.test' }) }))
vi.mock('@/lib/auth/session-store', () => ({
  getFreshAccessToken: async () => 'cloud',
  getSession: () => ({ user: { id: user }, access_token: 'cloud' }),
}))
vi.mock('@/stores/current-team', () => ({ useCurrentTeamStore: { getState: () => ({ team: { id: activeTeam } }) } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async (cmd: string) => cmd === 'get_daemon_team_id' ? team : { ...endpoint } }))

beforeEach(() => {
  user = id(1)
  activeTeam = team = id(2)
  endpoint = { base_url: local, root_token: 'root' }
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

function respond(body: unknown) {
  send.mockResolvedValueOnce(Response.json(body))
}
function calls() {
  return send.mock.calls.map(([url, init]) => [url, init.headers.Authorization, JSON.parse(init.body)])
}

it('binds only the selected session and keeps the grant inside the install call', async () => {
  respond({ token: 'admin' })
  respond({ ...identity, extra: 'ignored' })
  respond({ ...receipt, grant: 'secret', extra: 'ignored' })
  respond({ ...receipt, installed: true })
  await expect(bindPromotionSession(selection)).resolves.toEqual(receipt)
  expect(calls()).toEqual([
    [local + '/v1/auth/exchange', 'Bearer root', { scopes: ['admin'], ttl_seconds: 60 }],
    [local + '/v1/promotion-session/resolve', 'Bearer admin', { sessionId: id(7) }],
    [path + '/issue', 'Bearer cloud', identity],
    [local + '/v1/promotion-session/install', 'Bearer admin', {
      appId: id(3), appEnvironmentId: id(4), requestId: id(5), ...identity, ...receipt, grant: 'secret',
    }],
  ])
  for (const [, init] of send.mock.calls) expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit' })
})

it('rejects foreign authorities, a different account and a different onboarded team before exchange', async () => {
  for (const base_url of ['http://127.0.0.1:5010@evil.test', 'http://evil.test:5010', local + '/other']) {
    endpoint.base_url = base_url
    await expect(bindPromotionSession(selection)).rejects.toThrow()
  }
  endpoint.base_url = local
  await expect(bindPromotionSession({ ...selection, userId: id(9) })).rejects.toThrow()
  team = id(9)
  await expect(bindPromotionSession(selection)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

it.each(['agentId', 'sessionId'])('stops before issue for mismatched %s', async field => {
  respond({ token: 'admin' })
  respond({ ...identity, [field]: id(9) })
  await expect(bindPromotionSession(selection)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})

it.each(['restart', 'expired', 'rejected', 'wrong receipt', 'team change'])('revokes on %s and redacts failure', async reason => {
  respond({ token: 'admin' })
  respond(identity)
  send.mockImplementationOnce(async () => {
    if (reason === 'team change') activeTeam = id(9)
    if (reason === 'restart') endpoint.root_token = 'new'
    return Response.json({ ...receipt, grant: 'secret', expiresAt: reason === 'expired' ? 1 : receipt.expiresAt })
  })
  if (reason === 'rejected') send.mockRejectedValueOnce(new Error('secret'))
  if (reason === 'wrong receipt') respond({ ...receipt, installed: true, executionId: id(9) })
  respond({ revoked: true })
  await expect(bindPromotionSession(selection)).rejects.toThrow(/^Promotion session binding failed$/)
  expect(calls().at(-1)).toEqual([path + '/revoke', 'Bearer cloud', { executionId: id(8) }])
  expect(send).toHaveBeenCalledTimes(['restart', 'expired', 'team change'].includes(reason) ? 4 : 5)
})

it('revokes by execution without requiring the original daemon', async () => {
  team = id(9)
  respond({ revoked: true })
  await revokePromotionSession({ ...target, executionId: id(8) })
  expect(calls()).toEqual([[path + '/revoke', 'Bearer cloud', { executionId: id(8) }]])
})

it('stops on an account change without using the new account for cleanup', async () => {
  respond({ token: 'admin' })
  respond(identity)
  send.mockImplementationOnce(async () => {
    user = id(9)
    return Response.json({ ...receipt, grant: 'secret' })
  })
  await expect(bindPromotionSession(selection)).rejects.toThrow(/^Promotion session binding failed$/)
  expect(send).toHaveBeenCalledTimes(3)
})

it('requires positive confirmation for explicit revocation', async () => {
  respond({ revoked: false })
  await expect(revokePromotionSession({ ...target, executionId: id(8) })).rejects.toThrow(
    /^Promotion session revocation failed$/,
  )
})

it('issues execution authority only on explicit dispatch', async () => {
  respond({ token: 'admin' })
  respond(identity)
  respond({ ...receipt, grant: 'secret' })
  respond({ ...receipt, installed: true })
  await bindPromotionSession({ ...selection, purpose: 'execute' })
  expect(calls()[2]).toEqual([path + '/issue', 'Bearer cloud', { ...identity, purpose: 'execute' }])
  expect(calls()[3][2]).not.toHaveProperty('purpose')
})
