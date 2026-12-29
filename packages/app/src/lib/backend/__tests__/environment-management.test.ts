import { expect, it, vi } from 'vitest'
import { createAppsModule } from '../cloud-api/apps'
import type { CloudApiClient } from '../cloud-api/http'

const appId = '00000000-0000-0000-0000-000000000001'
const appEnvironmentId = '00000000-0000-0000-0000-000000000002'
const target = { appId, appEnvironmentId }
const base = '/v1/apps/' + appId
const path = base + '/environments/' + appEnvironmentId

it('uses path-only management selectors and an explicit undeploy target', async () => {
  const http = { patch: vi.fn(), post: vi.fn(), delete: vi.fn() }
  const apps = createAppsModule(http as unknown as CloudApiClient)
  const input = { name: '开发', branch: 'main', idempotencyKey: 'key' }
  const binding = { branch: 'feature', expectedBindingRevision: '17' }
  await apps.createEnvironment(appId, input)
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
