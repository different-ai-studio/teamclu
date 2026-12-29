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
