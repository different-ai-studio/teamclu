import { expect, it, vi } from 'vitest'
import { createAppsModule } from '../cloud-api/apps'
import { createCloudApiClient, type CloudApiClient } from '../cloud-api/http'

vi.mock('@/lib/auth/session-store', () => ({ getFreshAccessToken: async () => 'fixture' }))

const appId = '00000000-0000-0000-0000-000000000001'
const appEnvironmentId = '00000000-0000-0000-0000-000000000002'
const target = { appId, appEnvironmentId }
const base = '/v1/apps/' + appId
const path = base + '/environments/' + appEnvironmentId

const input = { name: '开发', branch: 'main', idempotencyKey: 'key' }
const created = {
  appEnvironmentId, code: 'env-test', name: input.name, branch: input.branch,
  bindingRevision: '1', lifecycle: 'active', frozen: false,
}

// FC returns 200 with a bare AppEnvironmentRecord. Also accept a 201 with the same body.
it.each([200, 201])('transports the registration and extracts the committed target on %i', async status => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(created), { status }))
  const apps = createAppsModule(createCloudApiClient({
    baseUrl: 'https://fc.invalid', auth: { getSession: async () => null }, fetchImpl,
  }))
  await expect(apps.createEnvironment(appId, input)).resolves.toEqual(target)
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://fc.invalid' + base + '/environments',
    expect.objectContaining({ method: 'POST', body: JSON.stringify(input) }))
})

it('uses path-only management selectors and an explicit undeploy target', async () => {
  const http = { patch: vi.fn(), post: vi.fn(), delete: vi.fn() }
  const apps = createAppsModule(http as unknown as CloudApiClient)
  http.post.mockResolvedValueOnce(created)
  const binding = { branch: 'feature', expectedBindingRevision: '17' }
  await expect(apps.createEnvironment(appId, input)).resolves.toEqual(target)
  await apps.patchEnvironment(target, binding)
  await apps.setEnvironmentDefaults(appId, { defaultWorkEnvironmentId: appEnvironmentId })
  await apps.recycleEnvironment(target)
  await apps.restoreEnvironment(target)
  await apps.undeployEnvironment(target)
  expect(http.patch.mock.calls).toEqual([[path, binding], [base + '/environment-defaults', { defaultWorkEnvironmentId: appEnvironmentId }]])
  expect(http.post.mock.calls).toEqual([[base + '/environments', input], [path + '/restore', {}],
    [base + '/undeploy?appEnvironmentId=' + appEnvironmentId, {}]])
  expect(http.delete.mock.calls).toEqual([[path]])
  await expect(apps.recycleEnvironment({ appId, appEnvironmentId: '' })).rejects.toThrow()
  expect(http.delete).toHaveBeenCalledTimes(1)
})

it('rejects mixed application bins and loads paginated branch heads', async () => {
  const get = vi.fn().mockResolvedValueOnce({ appId: appEnvironmentId, items: [], atCapacity: false })
    .mockResolvedValueOnce({ items: [], nextCursor: null })
  const apps = createAppsModule({ get } as unknown as CloudApiClient)
  await expect(apps.listEnvironmentRecycleBin(appId)).rejects.toThrow()
  await apps.listEnvironmentBranches(appId, '2')
  expect(get.mock.calls).toEqual([[base + '/environment-recycle-bin'], [base + '/environment-branches?cursor=2']])
})
