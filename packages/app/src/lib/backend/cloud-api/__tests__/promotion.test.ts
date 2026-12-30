import { expect, it, vi } from 'vitest'
import { createAppsModule } from '../apps'
import type { CloudApiClient } from '../http'

const target = { appId: crypto.randomUUID(), appEnvironmentId: crypto.randomUUID() }
const base = '/v1/apps/' + target.appId + '/environments/' + target.appEnvironmentId + '/requests'
const id = crypto.randomUUID()
const policy = { mode: 'direct' as const, sourceEnvironmentIds: [], revision: 0, protected: false }
const page = { viewerActorId: crypto.randomUUID(), policy, items: [], canApprove: true, canExecute: false, submitSourceEnvironmentIds: [crypto.randomUUID()], canEditPolicy: false }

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
  const edit = { mode: policy.mode, sourceEnvironmentIds: [], expectedRevision: 0 }
  await apps.setEnvironmentPolicy(target, edit)
  expect(client.put).toHaveBeenCalledWith(base + '/policy', edit)
  await expect(apps.decideEnvironmentRequest(target, '../', { decision: 'cancel', reason: '' })).rejects.toThrow()
  expect(client.post).toHaveBeenCalledTimes(2)
})

it('refuses cross-target rows', async () => {
  const get = vi.fn().mockResolvedValue({ ...page, items: [{ id, ...target, appEnvironmentId: crypto.randomUUID() }] })
  await expect(createAppsModule({ get } as unknown as CloudApiClient).listEnvironmentRequests(target)).rejects.toThrow()
})

it('discovers application-level request targets and returns the PR cleanup outcome', async () => {
  const items = [{ appEnvironmentId: target.appEnvironmentId, name: 'Prod', bindingRevision: '1' }]
  const get = vi.fn().mockResolvedValueOnce({ items }).mockResolvedValue({ items: [...items, ...items] })
  const post = vi.fn().mockResolvedValue({ prCleanupPending: true })
  const apps = createAppsModule({ get, post } as unknown as CloudApiClient)
  expect(await apps.listRequestTargets(target.appId)).toEqual(items)
  expect(get).toHaveBeenCalledWith('/v1/apps/' + target.appId + '/request-targets')
  await expect(apps.listRequestTargets(target.appId)).rejects.toThrow()
  expect(await apps.decideEnvironmentRequest(target, id, { decision: 'cancel', reason: '' })).toEqual({ prCleanupPending: true })
})

it.each([{ canApprove: 'yes' }, { canExecute: 1 }, { submitSourceEnvironmentIds: ['bad'] }])(
  'rejects malformed viewer rights %o', async rights => {
    const get = vi.fn().mockResolvedValue({ ...page, ...rights })
    await expect(createAppsModule({ get } as unknown as CloudApiClient).listEnvironmentRequests(target)).rejects.toThrow()
  },
)
