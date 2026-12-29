import { expect, it, vi } from 'vitest'
import { createAppsModule } from '../apps'
import type { CloudApiClient } from '../http'

const target = { appId: '00000000-0000-0000-0000-000000000001', appEnvironmentId: '00000000-0000-0000-0000-000000000002' }
const send = vi.fn(async (_url: string) => ({ items: [], source: target, row: {}, id: target.appId, ...target, environmentMode: 'multi' }))
const apps = createAppsModule({ get: send, put: send, post: send, patch: send, delete: send } as unknown as CloudApiClient)

const matrix: [keyof typeof apps, ...unknown[]][] = [
  ['listAppEnv'], ['putAppEnv', 'COLOR', { value: 'blue' }], ['deleteAppEnv', 'COLOR'],
  ['listAppDataTables'], ['getAppDataTableDetails', 't'], ['readAppDataRows', 't', { after: 'a/b' }],
  ['updateAppDataRow', 't', 'k', {}], ['deleteAppDataRow', 't', 'k'], ['insertAppDataRow', 't', {}],
  ['runAppDataSql', {}], ['cancelAppDataSql', 'op'],
  ['listAppFiles', { prefix: 'a/' }], ['createAppFileUploadUrl', { path: 'file' }],
  ['createAppFileDownloadUrl', 'file'], ['deleteAppFile', 'file'], ['deleteAppFolder', 'a/'],
  ['getAppStorageUsage'], ['refreshAppStorageUsage'], ['purgeAppFiles'], ['setAppStorageQuota', 1024],
  ['readAppLogs', { limit: 10 }], ['readAppFcObservability', { kind: 'invocations' }],
  ['readAppRdsObservability', { from: 'a', to: 'b' }], ['getAppAuthInfo'], ['updateAppAuth', {}],
  ['listAppCronJobs'], ['createAppCronJob', {}], ['updateAppCronJob', 'j', {}],
  ['runAppCronJobNow', 'j'], ['deleteAppCronJob', 'j'], ['listAppCronRuns', 'j', 20],
  ['getAppMainSession'], ['disableAppMainSession'], ['setAppServerActions', false],
  ['undeployApp'], ['confirmAppCopyDeployment'], ['startAppCopy', {}, 'key'],
]
it.each(matrix)('%s sends one explicit selector for the captured app', async (method, ...args) => {
  send.mockClear()
  await Reflect.apply(apps[method] as CallableFunction, apps, [target, ...args])
  expect(send).toHaveBeenCalledOnce()
  const url = new URL(send.mock.calls[0][0], 'https://test.invalid')
  expect(url.pathname.startsWith('/v1/apps/' + target.appId)).toBe(true)
  expect(url.searchParams.getAll('appEnvironmentId')).toEqual([target.appEnvironmentId])
  if (method === 'listAppFiles') expect(url.searchParams.get('prefix')).toBe('a/')
  if (method === 'listAppCronRuns') expect(url.searchParams.get('limit')).toBe('20')
})

it('rejects a conflicting selector without issuing a request', async () => {
  send.mockClear()
  await expect(apps.readAppFcObservability(target, { gatewayEnvironmentId: 'other' } as never)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

it('accepts an implicit request only for a server-confirmed legacy detail', async () => {
  const { panelTarget } = await import('@/lib/apps/environment-request')
  for (const environmentMode of [undefined, 'unknown', 'multi', 'pilot']) {
    expect(() => panelTarget({ id: target.appId, environmentMode } as never)).toThrow()
  }
  expect(panelTarget({ id: target.appId, environmentMode: 'legacy' } as never)).toBe(target.appId)
})

it('rejects a scoped copy reply without matching proof of its pinned source', async () => {
  const post = vi.fn().mockResolvedValueOnce({ id: 'job' })
    .mockResolvedValueOnce({ id: 'job', source: { appEnvironmentId: target.appId } })
  const api = createAppsModule({ post } as unknown as CloudApiClient)
  const input = { targetTeamId: 'team', name: 'copy', sharedContentConfirmed: true } as const
  await expect(api.startAppCopy(target, input, 'key')).rejects.toThrow()
  await expect(api.startAppCopy(target, input, 'key')).rejects.toThrow()
})

it('sends one atomic copy request, preserves microseconds and stops after switching', async () => {
  const { copyVariables } = await import('@/lib/apps/copy-environment-variables')
  const destination = { ...target, appEnvironmentId: '00000000-0000-0000-0000-000000000003' }
  const version = '2026-01-02T03:04:05.123456+00:00'
  let active = true
  const post = vi.fn(async () => { active = false; return { copied: true } })
  const put = vi.fn()
  const api = createAppsModule({ post, put } as unknown as CloudApiClient)
  const keys = ['COLOR', 'NEXT']
  await copyVariables(api, { source: target, destination, keys, versions: new Map(keys.map(key => [key, version])) }, () => active)
  expect(post).toHaveBeenCalledExactlyOnceWith('/v1/apps/' + target.appId + '/environments/' +
    destination.appEnvironmentId + '/env/COLOR/copy', { sourceAppEnvironmentId: target.appEnvironmentId, version })
  expect(put).not.toHaveBeenCalled()
})
