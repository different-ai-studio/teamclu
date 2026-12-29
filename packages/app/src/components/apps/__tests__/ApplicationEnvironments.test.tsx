import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useAppsStore } from '@/stores/apps-store'
import { useAppEnvironmentStore } from '@/stores/app-environment-store'
import type { AppRow } from '@/lib/backend/types'
import { AppSettingsTabContent } from '../AppSettingsTabContent'
import { AppControlPanel } from '../AppControlPanel'

const apps = vi.hoisted(() => ({
  listAppEnv: vi.fn(), putAppEnv: vi.fn(),
  listAppEnvironments: vi.fn(), getApp: vi.fn(), listEnvironmentRecycleBin: vi.fn(),
  listEnvironmentBranches: vi.fn(), createEnvironment: vi.fn(), patchEnvironment: vi.fn(),
  setEnvironmentDefaults: vi.fn(), recycleEnvironment: vi.fn(), restoreEnvironment: vi.fn(),
  undeployEnvironment: vi.fn(), listApps: vi.fn(),
}))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const app = { id: 'a', teamId: 'team', name: 'Demo', environmentMode: 'multi',
  environmentCapabilities: { canManageEnvironments: true } } as AppRow
const items = ['Prod', 'Test'].map(name => ({
  appEnvironmentId: name.toLowerCase(), name, code: name, lifecycle: 'active', branch: 'main', bindingRevision: '17',
}))
const page = { items, defaultEnvironmentId: 'prod', defaultWorkEnvironmentId: 'prod' }
const branches = { items: ['main', 'dev'].map(name => ({ name, sha: 'a'.repeat(40) })), nextCursor: null }
const label = (name: string) => 'apps.environments.' + name
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: label(name) }))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(label(name)), { target: { value } })
const show = (row = app) => {
  useAppsStore.setState({ items: [row], teamId: row.teamId, loadedKey: null })
  return render(<AppSettingsTabContent appId={row.id} />)
}

beforeEach(() => {
  vi.resetAllMocks()
  apps.listAppEnvironments.mockResolvedValue(page)
  apps.listEnvironmentBranches.mockResolvedValue(branches)
  apps.listEnvironmentRecycleBin.mockResolvedValue({ items: [], atCapacity: false })
  apps.getApp.mockImplementation(async (id, { appEnvironmentId }) =>
    ({ ...app, id, appEnvironmentId, canManageDeployment: true, fcStatus: 'live' }))
  apps.listApps.mockResolvedValue([app])
})
afterEach(() => { cleanup(); useAppEnvironmentStore.getState().clear() })

it('opens pilot settings without any visible default, rejects duplicate names and warns about shared branches', async () => {
  apps.listAppEnvironments.mockResolvedValue({ items: [items[1]], defaultEnvironmentId: null, defaultWorkEnvironmentId: null })
  const pilot = { ...app, environmentMode: 'pilot' } as AppRow
  show(pilot)
  render(<AppControlPanel app={pilot} />)
  expect(screen.getByTestId('app-control-open-settings')).toBeTruthy()
  await click('add')
  change('name', 'Test')
  change('branch', 'main')
  expect(screen.getByText(label('duplicate'))).toBeTruthy()
  expect(screen.getByText(label('shared'))).toBeTruthy()
  expect(screen.getByRole('button', { name: label('save') })).toBeDisabled()
  change('name', '测试')
  await click('save')
  await click('confirm')
  expect(apps.createEnvironment).toHaveBeenCalledWith('a', { name: '测试', branch: 'main', idempotencyKey: expect.any(String) })
  expect(apps.getApp).not.toHaveBeenCalled()
  await waitFor(() => expect(apps.listAppEnvironments.mock.calls.length).toBeGreaterThan(1))
})

it('keeps an editable generated branch and idempotency key after failed confirmation and prevents duplicate writes', async () => {
  apps.createEnvironment.mockRejectedValueOnce(new Error('sensitive')).mockImplementation(() => new Promise(() => {}))
  show()
  await click('add')
  change('name', '测试')
  fireEvent.click(screen.getByLabelText(label('newBranch')))
  const input = screen.getByLabelText(label('branch')) as HTMLInputElement
  expect(input.value).toMatch(/^env-[a-f0-9]{8}$/)
  change('branch', 'env-local')
  change('sha', 'a'.repeat(40))
  await click('save')
  await click('confirm')
  expect(await screen.findByRole('alert')).toHaveTextContent(label('failed'))
  expect(screen.queryByText('sensitive')).toBeNull()
  expect(input.value).toBe('env-local')
  await click('save')
  await click('confirm')
  expect(screen.getByRole('button', { name: label('confirm') })).toBeDisabled()
  expect(apps.createEnvironment).toHaveBeenCalledTimes(2)
  expect(apps.createEnvironment.mock.calls[0]).toEqual(apps.createEnvironment.mock.calls[1])
  expect(apps.createEnvironment.mock.calls[0][1]).toMatchObject({ createFromSha: 'a'.repeat(40), branch: 'env-local' })
})

it('blocks creation without a verified remote and allows renaming', async () => {
  apps.listEnvironmentBranches.mockRejectedValue({ status: 409 })
  show()
  expect(await screen.findByText(label('remote'))).toBeTruthy()
  expect(screen.getByRole('button', { name: label('add') })).toBeDisabled()
  await click('edit')
  change('name', '新名称')
  await click('save')
  await click('confirm')
  expect(apps.patchEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'prod' }, { name: '新名称' })
})

it('passes the displayed binding revision for branch changes', async () => {
  show()
  await click('edit')
  change('branch', 'dev')
  await click('save')
  await click('confirm')
  expect(apps.patchEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'prod' },
    { branch: 'dev', expectedBindingRevision: '17' })
})

it.each([['open', 'defaultEnvironmentId'], ['work', 'defaultWorkEnvironmentId']])('changes only the %s default', async (kind, field) => {
  show()
  await screen.findByLabelText(label(kind))
  change(kind, 'test')
  expect(apps.setEnvironmentDefaults).not.toHaveBeenCalled()
  expect(within(screen.getByRole('alertdialog')).getByText(label(kind + 'Hint'))).toBeTruthy()
  await click('confirm')
  expect(apps.setEnvironmentDefaults).toHaveBeenCalledWith('a', { [field]: 'test' })
})

it('keeps the last or default environment out of the bin and separates undeploy', async () => {
  apps.listAppEnvironments.mockResolvedValue({ ...page, items: [items[0]] })
  show()
  await click('undeploy')
  expect(apps.undeployEnvironment).not.toHaveBeenCalled()
  await click('confirm')
  expect(apps.undeployEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'prod' })
  expect(apps.recycleEnvironment).not.toHaveBeenCalled()
})

it('restores by ID with the original deadline and reserves recycled slots even if defaults are hidden', async () => {
  apps.listAppEnvironments.mockResolvedValue({ ...page, defaultEnvironmentId: null, defaultWorkEnvironmentId: null })
  apps.listEnvironmentRecycleBin.mockResolvedValue({ atCapacity: true, items: [
    { appEnvironmentId: 'other', name: '归档', purgeAfter: '2099-01-03T00:00:00Z', restorable: true },
  ] })
  show()
  await click('restore')
  expect(within(screen.getByRole('alertdialog')).getByText(/2099/)).toBeTruthy()
  expect(apps.restoreEnvironment).not.toHaveBeenCalled()
  await click('confirm')
  expect(apps.restoreEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'other' })
  expect(apps.getApp).not.toHaveBeenCalled()
  expect(await screen.findByText(label('full'))).toBeTruthy()
  expect(screen.getByRole('button', { name: label('add') })).toBeDisabled()
})

it('does not grant application management to environment admins', async () => {
  show({ ...app, environmentCapabilities: { canManageEnvironments: false } })
  expect(await screen.findByText(label('undeploy'))).toBeTruthy()
  expect(screen.queryByText(label('edit'))).toBeNull()
  expect(screen.queryByText(label('add'))).toBeNull()
  expect(apps.listEnvironmentRecycleBin).not.toHaveBeenCalled()
  expect(apps.listEnvironmentBranches).not.toHaveBeenCalled()
})

it('requires target admin as well as application admin for edit and recycle', async () => {
  apps.getApp.mockResolvedValue({ ...app, appEnvironmentId: 'prod', canManageDeployment: false, fcStatus: 'not_deployed' })
  show()
  await screen.findByText(label('add'))
  expect(screen.queryByText(label('edit'))).toBeNull()
  expect(screen.queryByText(label('recycle'))).toBeNull()
})

it('cannot recycle the last visible or default environment, even offline', async () => {
  apps.listAppEnvironments.mockResolvedValue({ ...page, items: [items[0]] })
  apps.getApp.mockResolvedValue({ ...app, appEnvironmentId: 'prod', canManageDeployment: true, fcStatus: 'uninstalled' })
  show()
  expect(await screen.findByRole('button', { name: label('recycle') })).toBeDisabled()
})

it('recycles the selected offline non-default target only after a separate confirmation', async () => {
  apps.getApp.mockImplementation(async (id, { appEnvironmentId }) =>
    ({ ...app, id, appEnvironmentId, canManageDeployment: true, fcStatus: 'uninstalled' }))
  show()
  await screen.findByText(label('add'))
  fireEvent.change(screen.getByLabelText('apps.environmentPicker.label'), { target: { value: 'test' } })
  await click('recycle')
  expect(apps.recycleEnvironment).not.toHaveBeenCalled()
  await click('confirm')
  expect(apps.recycleEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'test' })
  expect(apps.undeployEnvironment).not.toHaveBeenCalled()
})

it('discards an old confirmation on target switch', async () => {
  show()
  await click('undeploy')
  fireEvent.change(screen.getByLabelText('apps.environmentPicker.label'), { target: { value: 'test' } })
  await screen.findByText(label('add'))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(apps.undeployEnvironment).not.toHaveBeenCalled()
})

it('offers only authorized recovery if all active targets are unavailable', async () => {
  apps.listAppEnvironments.mockRejectedValue({ status: 404 })
  apps.listEnvironmentRecycleBin.mockResolvedValue({ atCapacity: false, items: [
    { appEnvironmentId: 'other', name: '可恢复', purgeAfter: '2099-01-03T00:00:00Z', restorable: true },
  ] })
  show()
  await click('restore')
  expect(screen.queryByText(label('add'))).toBeNull()
  expect(apps.listEnvironmentBranches).not.toHaveBeenCalled()
  expect(apps.getApp).not.toHaveBeenCalled()
  await click('confirm')
  expect(apps.restoreEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'other' })
})

it('closes application management confirmation immediately on a capability downgrade', async () => {
  show()
  await screen.findByLabelText(label('work'))
  change('work', 'test')
  expect(screen.getByRole('alertdialog')).toBeTruthy()
  await React.act(async () => useAppsStore.setState({ items: [{ ...app, environmentCapabilities: { canManageEnvironments: false } }] }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(apps.setEnvironmentDefaults).not.toHaveBeenCalled()
})

it('pauses writes on window focus, restores the draft and keeps the failed create key for retries', async () => {
  apps.createEnvironment.mockRejectedValueOnce({ status: 503 })
  show()
  await click('add')
  change('name', '联调')
  fireEvent.click(screen.getByLabelText(label('newBranch')))
  const branch = (screen.getByLabelText(label('branch')) as HTMLInputElement).value
  let finish!: (value: typeof page) => void
  apps.listAppEnvironments.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.focus(window)
  expect(screen.queryByText(label('save'))).toBeNull()
  await React.act(async () => finish(page))
  expect(await screen.findByLabelText(label('name'))).toHaveValue('联调')
  expect(screen.getByLabelText(label('branch'))).toHaveValue(branch)
  change('sha', 'a'.repeat(40))
  await click('save')
  await click('confirm')
  await screen.findByRole('alert')
  // An ambiguous POST can have created the branch before the response was lost.
  apps.listEnvironmentBranches.mockResolvedValue({ items: [...branches.items, { name: branch, sha: 'a'.repeat(40) }], nextCursor: null })
  fireEvent.focus(window)
  expect(await screen.findByLabelText(label('sha'))).toHaveValue('a'.repeat(40))
  await click('save')
  await click('confirm')
  expect(apps.createEnvironment).toHaveBeenCalledTimes(2)
  expect(apps.createEnvironment.mock.calls[0]).toEqual(apps.createEnvironment.mock.calls[1])
  await waitFor(() => expect(screen.queryByLabelText(label('name'))).toBeNull())
})

it.each([false, true])('lets the server decide if a sole visible non-default target can be recycled (last=%s)', async last => {
  apps.listAppEnvironments.mockResolvedValue({ items: [items[1]], defaultEnvironmentId: null, defaultWorkEnvironmentId: null })
  apps.getApp.mockResolvedValue({ ...app, appEnvironmentId: 'test', canManageDeployment: true, fcStatus: 'uninstalled' })
  if (last) apps.recycleEnvironment.mockRejectedValue({ status: 409 })
  show()
  fireEvent.change(await screen.findByLabelText('apps.environmentPicker.label'), { target: { value: 'test' } })
  expect(await screen.findByRole('button', { name: label('recycle') })).toBeEnabled()
  await click('recycle')
  await click('confirm')
  expect(apps.recycleEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'test' })
  if (last) expect(await screen.findByRole('alert')).toHaveTextContent(label('last'))
  else await waitFor(() => expect(apps.listAppEnvironments).toHaveBeenCalledTimes(2))
})

it('copies selected ordinary keys only and retries just the failed key against the created ID', async () => {
  const variable = (key: string, value: string | null = 'blue', isSecret = false) => ({ key, value, isSecret, updatedAt: '1' })
  apps.listAppEnv.mockImplementation(async ({ appEnvironmentId }) => ({
    canWrite: appEnvironmentId === 'new',
    items: appEnvironmentId === 'prod' ? [variable('COLOR'), variable('SIZE'), variable('OTHER'),
      variable('PORT'), variable('TEAMCLU_DB'), variable('MASKED', null), variable('PRIVATE', 'secret', true),
      variable('AUTH_TOKEN'), variable('CONFIG', 'Bearer abcdef1234')] : [],
  }))
  const destination = { appId: app.id, appEnvironmentId: 'new' }
  apps.createEnvironment.mockResolvedValue(destination)
  apps.putAppEnv.mockResolvedValueOnce(variable('COLOR')).mockRejectedValueOnce(new Error('sensitive')).mockResolvedValue(variable('SIZE'))
  show()
  await click('add')
  change('name', 'Stage')
  change('branch', 'dev')
  fireEvent.click(screen.getByLabelText(label('copy')))
  fireEvent.click(await screen.findByLabelText('COLOR'))
  fireEvent.click(screen.getByLabelText('SIZE'))
  expect(screen.queryByText(/PORT|TEAMCLU_DB|MASKED|PRIVATE|AUTH_TOKEN|CONFIG|blue/)).toBeNull()
  await click('save')
  await click('confirm')
  const retry = await screen.findByRole('button', { name: /retry.*SIZE/ })
  expect(screen.queryByText(/sensitive/)).toBeNull()
  fireEvent.click(retry)
  await waitFor(() => expect(apps.putAppEnv).toHaveBeenCalledTimes(3))
  expect(apps.putAppEnv.mock.calls.map(([target, key]) => [target, key])).toEqual(
    ['COLOR', 'SIZE', 'SIZE'].map(key => [destination, key]))
  expect(apps.createEnvironment).toHaveBeenCalledOnce()
})
