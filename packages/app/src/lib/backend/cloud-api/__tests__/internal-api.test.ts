import { describe, expect, it, vi } from 'vitest'
import { createAppsModule } from '../apps'
import type { CloudApiClient } from '../http'

describe('internal API transport', () => {
  it('uses team resources for docs and digest-bound human review', async () => {
    const client = { get: vi.fn(), post: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    await api.catalog('team/one', 'a+b', 'more&')
    await api.review('team/one', 'id', 'reject', 'snapshot')
    expect(client.get).toHaveBeenCalledWith('/v1/teams/team%2Fone/api-catalog?q=a%2Bb&cursor=more%26')
    expect(client.post).toHaveBeenCalledWith(
      '/v1/teams/team%2Fone/api-confirmations/id/reject',
      { digest: 'snapshot' },
      { idempotencyKey: expect.any(String) },
    )
  })
  it('pins delete versions without a body and only reads diagnosis', async () => {
    const client = { get: vi.fn(), delete: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    const binding = { operationId: 'op', routeVersion: 4, bindingVersion: 2, state: 'active' }
    await api.revoke('provider', binding, 'caller')
    await api.withdraw('caller', binding)
    await api.diagnose('caller', 'op')
    const query = '?expectedBindingVersion=2&expectedRouteVersion=4'
    expect(client.delete).toHaveBeenCalledWith(
      '/v1/apps/provider/internal-api/operations/op/grants/caller' + query,
      { idempotencyKey: expect.any(String) },
    )
    expect(client.delete).toHaveBeenCalledWith('/v1/apps/caller/internal-api/access/op' + query, {
      idempotencyKey: expect.any(String),
    })
    expect(client.get).toHaveBeenCalledExactlyOnceWith('/v1/apps/caller/internal-api/access/op/diagnose')
  })
})

it('reads provider entry evidence by explicit encoded app id', async () => {
  const client = { get: vi.fn() }
  const api = createAppsModule(client as unknown as CloudApiClient).internalApi
  await api.entryEvidence('a/b')
  expect(client.get).toHaveBeenCalledExactlyOnceWith('/v1/apps/a%2Fb/internal-api/entry-evidence')
})

describe('environment API transport', () => {
  const target = {
    targetAppId: '10000000-0000-4000-8000-000000000001',
    targetAppEnvironmentId: '10000000-0000-4000-8000-000000000002',
  }
  const caller = {
    callerAppId: '20000000-0000-4000-8000-000000000001',
    callerAppEnvironmentId: '20000000-0000-4000-8000-000000000002',
  }
  const input = { ...caller, ...target, operationId: 'op', method: 'GET', path: '/internal/api/v1/Case' }
  const grants = `/v1/apps/${target.targetAppId}/environments/${target.targetAppEnvironmentId}/internal-api/grants`
  const key = `/v1/apps/${caller.callerAppId}/environments/${caller.callerAppEnvironmentId}/internal-api/reauthorize`
  it('checks metadata only and scopes every grant operation to explicit environments', async () => {
    const client = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    await api.checkEnvironmentGrant(input)
    expect(client.get).toHaveBeenCalledExactlyOnceWith(
      grants + `?callerAppId=${caller.callerAppId}&callerAppEnvironmentId=${caller.callerAppEnvironmentId}&operationId=op`,
    )
    expect(client.post).not.toHaveBeenCalled()
    await api.grantEnvironment({ ...input, ...{ gatewayEnvironmentId: 'forbidden' } })
    expect(client.post).toHaveBeenCalledExactlyOnceWith(grants, {
      ...caller, operationId: 'op', method: 'GET', path: '/internal/api/v1/Case', requestId: expect.any(String),
    }, { idempotencyKey: expect.any(String) })
    await api.environmentGrant(target, 'edge/1')
    expect(client.get).toHaveBeenLastCalledWith(grants + '/edge%2F1')
    await api.revokeEnvironment(target, 'edge/1')
    expect(client.delete).toHaveBeenCalledExactlyOnceWith(grants + '/edge%2F1', { idempotencyKey: expect.any(String) })
  })
  it('binds reauthorization to the caller reservation without taking a route or a secret', async () => {
    const client = { get: vi.fn(), post: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    await api.environmentKeyStatus(caller)
    expect(client.get).toHaveBeenCalledExactlyOnceWith(key)
    await api.reauthorizeEnvironment(input, 'reservation')
    expect(client.post).toHaveBeenCalledExactlyOnceWith(key, {
      reservationId: 'reservation', requestId: expect.any(String),
    }, { idempotencyKey: expect.any(String) })
  })
  it.each(['callerAppEnvironmentId', 'targetAppEnvironmentId'])('rejects missing %s before sending', async field => {
    const client = { post: vi.fn(), get: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    const invalid = { ...input, [field]: undefined }
    await expect(async () => api.grantEnvironment(invalid)).rejects.toThrow(/Invalid or conflicting app environment target/)
    await expect(async () => api.checkEnvironmentGrant(invalid)).rejects.toThrow(/Invalid or conflicting app environment target/)
    expect(client.post).not.toHaveBeenCalled()
    expect(client.get).not.toHaveBeenCalled()
  })
})
