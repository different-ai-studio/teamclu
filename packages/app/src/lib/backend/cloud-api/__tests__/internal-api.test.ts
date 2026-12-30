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
  it('scopes origin reads, fixed rechecks and revision-bound resets to the provider', async () => {
    const client = { get: vi.fn(), post: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    const origin = grants.replace(/grants$/, 'origin')
    await api.originStatus(target)
    expect(client.get).toHaveBeenCalledExactlyOnceWith(origin)
    await api.recheckOrigin({ ...target, ...{ url: 'https://invalid.example' } })
    expect(client.post).toHaveBeenCalledExactlyOnceWith(origin + '/recheck', {}, { idempotencyKey: expect.any(String) })
    await api.resetOrigin(target, 7)
    expect(client.post).toHaveBeenLastCalledWith(origin + '/reset', { expectedRevision: 7 }, { idempotencyKey: expect.any(String) })
    for (const n of [0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(async () => api.resetOrigin(target, n)).rejects.toThrow()
    }
    await expect(async () => api.recheckOrigin({ ...target, targetAppEnvironmentId: '' })).rejects.toThrow()
    expect(client.post).toHaveBeenCalledTimes(2)
  })
  it('carries the same explicit environment through registration and publication', async () => {
    const client = { get: vi.fn(), post: vi.fn() }
    const api = createAppsModule(client as unknown as CloudApiClient).internalApi
    const { targetAppId: app, targetAppEnvironmentId: appEnvironmentId } = target
    const url = '/v1/apps/' + app + '/internal-api/documents'
    const content = 'openapi: 3.1.0'
    await api.validate(app, content, appEnvironmentId)
    await api.draft(app, content, 0, appEnvironmentId)
    await api.diff(app, 'doc', appEnvironmentId)
    await api.publish(app, 'doc', { appEnvironmentId, expectedVersion: 1, digest: 'abc', confirmTeamVisibility: true,
      compatibilityPolicy: 'additive', migrationNotes: 'none' })
    expect(client.post.mock.calls[0]).toEqual([url + '/validate', { content, appEnvironmentId }])
    expect(client.post.mock.calls[1][1]).toEqual({ content, expectedVersion: 0, appEnvironmentId })
    expect(client.get).toHaveBeenCalledWith(url + '/doc/diff?appEnvironmentId=' + appEnvironmentId)
    expect(client.post.mock.calls[2][1].appEnvironmentId).toBe(appEnvironmentId)
    await expect(async () => api.draft(app, content, 0, '')).rejects.toThrow()
    expect(client.post).toHaveBeenCalledTimes(3)
  })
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

it('disambiguates published operations by provider environment', async () => {
  const client = { get: vi.fn() }
  const api = createAppsModule(client as unknown as CloudApiClient).internalApi
  const env = '10000000-0000-4000-8000-000000000001'
  await api.catalog('team', '', '', env)
  await api.detail('team', 'op', env)
  expect(client.get.mock.calls).toEqual([
    ['/v1/teams/team/api-catalog?appEnvironmentId=' + env],
    ['/v1/teams/team/api-catalog/op?appEnvironmentId=' + env],
  ])
})
