import { describe, expect, it, vi } from 'vitest'
import { resolveSelection } from '@/lib/apps/environment-selection'
import type { EnvironmentPage } from '@/lib/apps/environment-target'
import type { AppRow } from '@/lib/backend/types'
import { createAppEnvironmentStore, environmentKey } from './app-environment-store'

const scope = { accountKey: 'cloud|u|team', teamId: 'team', appId: 'app' }
const page: EnvironmentPage = {
  items: ['test', 'prod'].map(id => ({
    appEnvironmentId: id, code: id, name: id, lifecycle: 'active', branch: null, bindingRevision: '17',
  })),
  defaultEnvironmentId: 'prod',
  defaultWorkEnvironmentId: 'test',
}
const detail = (appEnvironmentId: string) => ({ id: 'app', teamId: 'team', appEnvironmentId }) as AppRow

function setup() {
  const api = {
    listAppEnvironments: vi.fn(async () => page),
    getApp: vi.fn(async (_id: string, { appEnvironmentId }: { appEnvironmentId?: string }) => detail(appEnvironmentId!)),
  }
  const store = createAppEnvironmentStore(() => api)
  const entry = () => store.getState().entries[environmentKey(scope)]
  return { api, store, entry }
}

describe('window-local environment selection', () => {
  it('distinguishes open and work and never replaces an explicit choice', () => {
    expect(resolveSelection('open', null, page)).toBe('prod')
    expect(resolveSelection('work', null, page)).toBe('test')
    expect(resolveSelection('work', 'prod', page)).toBe('prod')
    expect(resolveSelection('open', 'removed', page)).toBeNull()
    expect(resolveSelection('open', null, { ...page, items: page.items.slice(0, 1) })).toBeNull()
  })

  it('keeps selection independent in two windows and always sends the selected ID', async () => {
    const left = setup()
    const right = setup()
    await Promise.all([left.store.getState().reload(scope), right.store.getState().reload(scope)])
    await left.store.getState().select(scope, 'test')
    expect(left.entry().detail?.appEnvironmentId).toBe('test')
    expect(right.entry().detail?.appEnvironmentId).toBe('prod')
    expect(left.api.getApp.mock.calls).toEqual([['app', { appEnvironmentId: 'prod' }], ['app', { appEnvironmentId: 'test' }]])
  })

  it('discards late list results after a team change and separates server, account and app', async () => {
    const { api, store, entry } = setup()
    let finish!: (value: EnvironmentPage) => void
    api.listAppEnvironments.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const first = store.getState().reload(scope)
    store.getState().clear()
    finish(page)
    await first
    expect(entry()).toBeUndefined()
    expect(api.getApp).not.toHaveBeenCalled()
    await store.getState().reload(scope)
    for (const change of [{ accountKey: 'other|u|team' }, { accountKey: 'cloud|other|team' }, { teamId: 'other' }, { appId: 'other' }]) {
      expect(store.getState().entries[environmentKey({ ...scope, ...change })]).toBeUndefined()
    }
  })

  it('ignores a stale error even after returning to the same target', async () => {
    const { api, store, entry } = setup()
    await store.getState().reload(scope)
    let reject!: (error: Error) => void
    api.getApp.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const first = store.getState().select(scope, 'test')
    expect(entry().detail).toBeNull()
    await store.getState().select(scope, 'prod')
    await store.getState().select(scope, 'test')
    reject(new Error('403'))
    await first
    expect(entry().detail?.appEnvironmentId).toBe('test')
  })

  it.each(['removed', 'frozen', 'recycled'])('purges %s choices without implicitly selecting another', async lifecycle => {
    const { api, store, entry } = setup()
    await store.getState().reload(scope)
    await store.getState().select(scope, 'test')
    api.listAppEnvironments.mockResolvedValue({
      ...page, items: lifecycle === 'removed' ? page.items.slice(1) : [{ ...page.items[0], ...(lifecycle === 'frozen' ? { frozen: true } : { lifecycle }) }, page.items[1]],
    })
    await store.getState().reload(scope)
    await store.getState().reload(scope)
    expect(entry().selectedId).toBeNull()
    expect(entry().detail).toBeNull()
    expect(entry().page?.items.map(i => i.name)).toEqual(['prod'])
    expect(api.getApp).toHaveBeenCalledTimes(2)
  })

  it('drops the list and details on denial or a mismatched reply, without unscoped retries', async () => {
    const { api, store, entry } = setup()
    await store.getState().reload(scope)
    api.getApp.mockRejectedValueOnce(new Error('403'))
    await store.getState().select(scope, 'test')
    expect(entry()).toMatchObject({ page: null, detail: null, selectedId: null })
    await store.getState().reload(scope)
    api.getApp.mockResolvedValueOnce(detail('prod'))
    await store.getState().select(scope, 'test')
    expect(entry()).toMatchObject({ page: null, detail: null, selectedId: null })
    expect(api.getApp).toHaveBeenCalledTimes(3)
  })
})

it('releases pending details only after the last surface closes', async () => {
  const { api, store, entry } = setup()
  let finish!: (value: AppRow) => void
  api.getApp.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const closePanel = store.getState().observe(scope)
  const closeTab = store.getState().observe(scope)
  await Promise.resolve()
  closePanel()
  expect(entry().page).not.toBeNull()
  closeTab()
  finish(detail('prod'))
  await Promise.resolve()
  expect(entry()).toMatchObject({ page: null, detail: null, selectedId: 'prod' })
})

const apps = vi.hoisted(() => ({ listApps: vi.fn(), listAppEnvironments: vi.fn(), getApp: vi.fn() }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps }) }))

it('rejects late team lists and keeps scoped refreshes out of the app summary', async () => {
  const { useAppsStore, appsCacheKey } = await import('./apps-store')
  const { useAppEnvironmentStore } = await import('./app-environment-store')
  let finish!: (value: AppRow[]) => void
  apps.listApps.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const summary = { id: 'app', teamId: 'team', environmentMode: 'multi', name: 'Shared' }
  apps.listApps.mockResolvedValueOnce([summary])
  const old = useAppsStore.getState().load('old')
  await useAppsStore.getState().load('team')
  finish([])
  await old
  expect(useAppsStore.getState().items).toEqual([summary])
  expect(await useAppsStore.getState().refreshApp('app')).toBeNull()
  expect(apps.getApp).not.toHaveBeenCalled()
  apps.listAppEnvironments.mockResolvedValue(page)
  apps.getApp.mockResolvedValue(detail('prod'))
  await useAppEnvironmentStore.getState().reload({ ...scope, accountKey: appsCacheKey('team') })
  expect(await useAppsStore.getState().refreshApp('app')).toEqual(detail('prod'))
  expect(apps.getApp).toHaveBeenLastCalledWith('app', { appEnvironmentId: 'prod' })
  expect(useAppsStore.getState().items).toEqual([summary])
})

it('rejects late refreshes after list removal and confirms missing capabilities from the list', async () => {
  const { useAppsStore } = await import('./apps-store')
  apps.getApp.mockClear()
  useAppsStore.setState({ items: [], teamId: 'team' })
  expect(await useAppsStore.getState().refreshApp('app')).toBeNull()
  const row = { id: 'app', teamId: 'team' } as AppRow
  useAppsStore.setState({ items: [row] })
  apps.listApps.mockResolvedValueOnce([{ ...row, environmentMode: 'multi' }])
  expect(await useAppsStore.getState().refreshApp('app')).toBeNull()
  expect(apps.getApp).not.toHaveBeenCalled()
  expect(useAppsStore.getState().items[0].environmentMode).toBe('multi')
})

it('force refresh invalidates even the first pending list before a revoked choice returns', async () => {
  const { useAppsStore, appsCacheKey } = await import('./apps-store')
  const { useAppEnvironmentStore } = await import('./app-environment-store')
  const app = { id: 'race', teamId: 'team', environmentMode: 'multi' } as AppRow
  const race = { ...scope, appId: app.id, accountKey: appsCacheKey('team') }
  useAppsStore.setState({ items: [app], teamId: 'team' })
  apps.listApps.mockResolvedValueOnce([app])
  let finish!: (value: EnvironmentPage) => void
  apps.listAppEnvironments.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ ...page, items: page.items.slice(0, 1), defaultEnvironmentId: null })
  apps.getApp.mockClear()
  const close = useAppEnvironmentStore.getState().observe(race)
  try {
    await useAppsStore.getState().load('team', { force: true })
    finish(page)
    await Promise.resolve()
    const entry = useAppEnvironmentStore.getState().entries[environmentKey(race)]
    expect(entry.page?.items.map(i => i.name)).toEqual(['test'])
    expect(apps.getApp).not.toHaveBeenCalled()
  } finally { close() }
})

it('activating the visible access default explicitly overrides the work default without reloading', async () => {
  const { api, store, entry } = setup()
  await store.getState().reload(scope)
  const original = entry()
  expect(resolveSelection('work', original.explicitId, page)).toBe('test')
  await store.getState().select(scope, 'prod')
  expect(resolveSelection('work', entry().explicitId, page)).toBe('prod')
  expect(entry().request).toBe(original.request)
  expect(api.getApp).toHaveBeenCalledTimes(1)
})
