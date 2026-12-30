import { expect, it, vi } from 'vitest'
import { createAppsModule } from '../apps'
import type { CloudApiClient } from '../http'

const target = { appId: crypto.randomUUID(), appEnvironmentId: crypto.randomUUID() }
const base = '/v1/apps/' + target.appId + '/environments/' + target.appEnvironmentId + '/requests'
const id = crypto.randomUUID()
const policy = { mode: 'direct' as const, approverIds: [], sourceEnvironmentIds: [], revision: 0, protected: false }
const page = { viewerActorId: crypto.randomUUID(), policy, items: [], canEditPolicy: false }

it('uses only scoped request endpoints and the exact submitted evidence', async () => {
  const client = { get: vi.fn().mockResolvedValue(page), post: vi.fn(), put: vi.fn() }
  const apps = createAppsModule(client as unknown as CloudApiClient)
  const input = { kind: 'promotion' as const, sourceEnvironmentId: crypto.randomUUID(), releaseId: crypto.randomUUID(),
    markdown: 'approved candidate', idempotencyKey: crypto.randomUUID() }
  expect(await apps.listEnvironmentRequests(target)).toEqual(page)
  expect(client.get).toHaveBeenCalledWith(base)
  await apps.submitEnvironmentRequest(target, input)
  expect(client.post).toHaveBeenCalledWith(base, input)
  await apps.decideEnvironmentRequest(target, id, { decision: 'reject', reason: 'hold' })
  expect(client.post).toHaveBeenCalledWith(base + '/' + id + '/decision', { decision: 'reject', reason: 'hold' })
  const edit = { mode: policy.mode, approverIds: [], sourceEnvironmentIds: [], expectedRevision: 0 }
  await apps.setEnvironmentPolicy(target, edit)
  expect(client.put).toHaveBeenCalledWith(base + '/policy', edit)
  await expect(apps.decideEnvironmentRequest(target, '../', { decision: 'cancel', reason: '' })).rejects.toThrow()
  expect(client.post).toHaveBeenCalledTimes(2)
})

it('refuses cross-target rows', async () => {
  const get = vi.fn().mockResolvedValue({ ...page, items: [{ id, ...target, appEnvironmentId: crypto.randomUUID() }] })
  await expect(createAppsModule({ get } as unknown as CloudApiClient).listEnvironmentRequests(target)).rejects.toThrow()
})
