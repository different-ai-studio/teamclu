import * as tabs from '@/lib/tabs/app-tabs'
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useAppsStore } from '@/stores/apps-store'
import { useAppEnvironmentStore } from '@/stores/app-environment-store'
import type { AppRow } from '@/lib/backend/types'
import { AppSettingsTabContent } from '../AppSettingsTabContent'
import { SessionDrawer } from '@/components/session-drawer/SessionDrawer'
import { AppControlPanel, AppEnvironmentAction } from '../AppControlPanel'

const apps = vi.hoisted(() => ({
  listRequestTargets: vi.fn(), listEnvironmentRequests: vi.fn(), listEnvironmentDeployments: vi.fn(), listVariableCopyCandidates: vi.fn(), copyEnvironmentVariable: vi.fn(), putAppEnv: vi.fn(),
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
  apps.listRequestTargets.mockResolvedValue([])
  apps.listVariableCopyCandidates.mockResolvedValue([])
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
  render(<SessionDrawer open title="Overview" onClose={vi.fn()} action={<AppEnvironmentAction app={pilot} />}>
    <AppControlPanel app={pilot} />
  </SessionDrawer>)
  const header = screen.getByTestId('session-drawer-pin').parentElement!
  expect(within(header).getByTestId('app-control-open-settings')).toHaveTextContent(label('manage'))
  expect(screen.getAllByTestId('app-control-open-settings')).toHaveLength(1)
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
  fireEvent.click(await screen.findByRole('button', { name: 'apps.environments.edit · Prod' }))
  change('name', '新名称')
  await click('save')
  await click('confirm')
  expect(apps.patchEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'prod' }, { name: '新名称' })
})

it('passes the displayed binding revision for branch changes', async () => {
  show()
  fireEvent.click(await screen.findByRole('button', { name: 'apps.environments.edit · Prod' }))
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
  fireEvent.click(screen.getByRole('button', { name: 'Test', hidden: true }))
  await click('recycle')
  expect(apps.recycleEnvironment).not.toHaveBeenCalled()
  await click('confirm')
  expect(apps.recycleEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'test' })
  expect(apps.undeployEnvironment).not.toHaveBeenCalled()
})

it('discards an old confirmation on target switch', async () => {
  show()
  await click('undeploy')
  fireEvent.click(screen.getByRole('button', { name: 'Test', hidden: true }))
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
  fireEvent.click(await screen.findByRole('button', { name: 'Test' }))
  expect(await screen.findByRole('button', { name: label('recycle') })).toBeEnabled()
  await click('recycle')
  await click('confirm')
  expect(apps.recycleEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'test' })
  if (last) expect(await screen.findByRole('alert')).toHaveTextContent(label('last'))
  else await waitFor(() => expect(apps.listAppEnvironments).toHaveBeenCalledTimes(2))
})

it('copies selected ordinary keys only and retries just the failed key against the created ID', async () => {
  const version = '2026-01-02T03:04:05.123456+00:00'
  apps.listVariableCopyCandidates.mockResolvedValue(['COLOR','SIZE','OTHER'].map(key => ({ key, version })))
  const destination = { appId: app.id, appEnvironmentId: 'new' }
  apps.createEnvironment.mockResolvedValue(destination)
  apps.copyEnvironmentVariable.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('sensitive')).mockResolvedValue(undefined)
  show()
  await click('add')
  change('name', 'Stage')
  change('branch', 'dev')
  fireEvent.click(await screen.findByLabelText(label('copy')))
  fireEvent.click(await screen.findByLabelText('COLOR'))
  fireEvent.click(screen.getByLabelText('SIZE'))
  expect(screen.queryByText(/PORT|TEAMCLU_DB|MASKED|PRIVATE|AUTH_TOKEN|CONFIG|blue/)).toBeNull()
  await click('save')
  await click('confirm')
  const retry = await screen.findByRole('button', { name: /retry.*SIZE/ })
  expect(screen.queryByText(/sensitive/)).toBeNull()
  fireEvent.click(retry)
  await waitFor(() => expect(apps.copyEnvironmentVariable).toHaveBeenCalledTimes(3))
  expect(apps.putAppEnv).not.toHaveBeenCalled()
  expect(apps.copyEnvironmentVariable.mock.calls).toEqual(
    ['COLOR', 'SIZE', 'SIZE'].map(key => [destination, { sourceAppEnvironmentId: "prod", key, version }]))
  expect(apps.createEnvironment).toHaveBeenCalledOnce()
})

it('hides the copy option if the server cannot provide atomic copy candidates', async () => {
  apps.listVariableCopyCandidates.mockRejectedValue(new Error('old service'))
  show()
  await click('add')
  await waitFor(() => expect(apps.listVariableCopyCandidates).toHaveBeenCalled())
  expect(screen.queryByLabelText(label('copy'))).toBeNull()
})

it('uses the initial pilot source version when creating the first additional environment', async () => {
  const version = '2026-01-02T03:04:05.123456+00:00'
  apps.listAppEnvironments.mockResolvedValue({ ...page, items: [items[0]] })
  apps.listVariableCopyCandidates.mockResolvedValue([{ key: 'COLOR', version }])
  const destination = { appId: app.id, appEnvironmentId: 'new' }
  apps.createEnvironment.mockResolvedValue(destination)
  show({ ...app, environmentMode: 'pilot' })
  await click('add')
  change('name', 'Stage')
  change('branch', 'dev')
  fireEvent.click(await screen.findByLabelText(label('copy')))
  fireEvent.click(screen.getByLabelText('COLOR'))
  await click('save')
  await click('confirm')
  await waitFor(() => expect(apps.copyEnvironmentVariable).toHaveBeenCalledExactlyOnceWith(
    destination, { sourceAppEnvironmentId: 'prod', key: 'COLOR', version }))
  expect(apps.putAppEnv).not.toHaveBeenCalled()
  expect(apps.createEnvironment).toHaveBeenCalledOnce()
})

it('compares serving generations by environment, ignores mismatched evidence and keeps both defaults intact', async () => {
  apps.listEnvironmentDeployments.mockImplementation(async target => ({
    ...target, bindingRevision: '17', branch: 'main', items: [],
    servingAttempt: { appEnvironmentId: 'prod', serving: true, status: 'succeeded', generation: '12' },
  }))
  show()
  const table = await screen.findByRole('table')
  expect(await within(table).findByText('#12')).toBeVisible()
  expect(within(table).getAllByText('#12')).toHaveLength(1)
  fireEvent.click(within(table).getByRole('button', { name: 'Test' }))
  await waitFor(() => expect(apps.getApp).toHaveBeenLastCalledWith('a', { appEnvironmentId: 'test' }))
  expect(apps.setEnvironmentDefaults).not.toHaveBeenCalled()
})

it('pins a new branch to the selected source commit and preserves a custom branch name', async () => {
  show()
  await click('add')
  change('name', 'Preview')
  fireEvent.click(screen.getByLabelText(label('newBranch')))
  expect(screen.getByLabelText(label('branch'))).toHaveValue('preview')
  change('branch', 'qa-review')
  change('name', '预览')
  change('baseBranch', 'dev')
  expect(screen.getByLabelText(label('sha'))).toHaveValue('a'.repeat(40))
  await click('save')
  await click('confirm')
  expect(apps.createEnvironment).toHaveBeenCalledWith('a', expect.objectContaining({
    name: '预览', branch: 'qa-review', createFromSha: 'a'.repeat(40),
  }))
})

it('only previews the selected live environment and never falls back to the app URL', async () => {
  const preview = vi.spyOn(tabs, 'openAppPreview').mockImplementation(() => {})
  try {
    apps.getApp.mockImplementation(async (id, { appEnvironmentId }) => ({
      ...app, id, appEnvironmentId, publicUrl: 'https://' + appEnvironmentId + '.invalid',
      fcStatus: appEnvironmentId === 'prod' ? 'not_deployed' : 'live',
    }))
    show()
    expect(await screen.findByRole('button', { name: 'apps.preview' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'apps.preview' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'apps.preview' }))
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ appEnvironmentId: 'test', publicUrl: 'https://test.invalid' }))
  } finally {
    preview.mockRestore()
  }
})

it('opens the clicked row editor only after reading its own deployment permission', async () => {
  show()
  const edit = await screen.findByRole('button', { name: 'apps.environments.edit · Test' })
  fireEvent.click(edit)
  expect(await screen.findByDisplayValue('Test')).toBeVisible()
  change('branch', 'dev')
  await click('save')
  await click('confirm')
  expect(apps.patchEnvironment).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'test' },
    { branch: 'dev', expectedBindingRevision: '17' })
  expect(apps.setEnvironmentDefaults).not.toHaveBeenCalled()
})

it('keeps the editor closed when a different row is read-only', async () => {
  apps.getApp.mockImplementation(async (id, { appEnvironmentId }) => ({
    ...app, id, appEnvironmentId, canManageDeployment: appEnvironmentId === 'prod',
  }))
  show()
  fireEvent.click(await screen.findByRole('button', { name: 'apps.environments.edit · Test' }))
  expect(await screen.findByText(label('cannotEdit'))).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(apps.patchEnvironment).not.toHaveBeenCalled()
})

it('opens scoped requests on demand in multi-environment settings', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({
    viewerActorId: 'owner', canApprove: true, canExecute: false, submitSourceEnvironmentIds: ['test'], canEditPolicy: false, items: [],
    policy: { mode: 'direct', revision: 0, protected: false, sourceEnvironmentIds: [] },
  })
  show()
  const toggle = await screen.findByRole('button', { name: 'apps.requests.title · Prod' })
  expect(apps.listEnvironmentRequests).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  expect(await screen.findByText('apps.requests.new')).toBeVisible()
  expect(apps.listEnvironmentRequests).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'prod' })
})

it('reaches request-only targets with no visible environments or reads of the hidden target', async () => {
  apps.listAppEnvironments.mockResolvedValue({ items: [], defaultEnvironmentId: null, defaultWorkEnvironmentId: null })
  apps.listRequestTargets.mockResolvedValue([{ appEnvironmentId: 'prod', name: 'Prod', bindingRevision: '17' }])
  apps.listEnvironmentRequests.mockResolvedValue({
    viewerActorId: 'bob', canApprove: false, canExecute: false, submitSourceEnvironmentIds: ['test'], canEditPolicy: true, items: [],
    policy: { mode: 'approval_required', revision: 1, protected: true, sourceEnvironmentIds: ['test'] },
  })
  show({ ...app, environmentCapabilities: { canManageEnvironments: false } })
  fireEvent.click(await screen.findByRole('button', { name: 'apps.requests.title · Prod' }))
  expect(await screen.findByText('apps.requests.empty')).toBeVisible()
  expect(apps.listRequestTargets).toHaveBeenCalledWith('a')
  expect(apps.listEnvironmentRequests).toHaveBeenCalledWith({ appId: 'a', appEnvironmentId: 'prod' })
  expect(apps.getApp).not.toHaveBeenCalled()
  expect(apps.listEnvironmentDeployments).not.toHaveBeenCalled()
  expect(screen.queryByText('apps.requests.policy')).toBeNull()
})

it('does not duplicate visible targets and reads only the visible source when applying to a hidden target', async () => {
  apps.listAppEnvironments.mockResolvedValue({ items: [items[1]], defaultEnvironmentId: 'test', defaultWorkEnvironmentId: 'test' })
  apps.listRequestTargets.mockResolvedValue(items)
  apps.listEnvironmentRequests.mockResolvedValue({
    viewerActorId: 'bob', canApprove: false, canExecute: false, submitSourceEnvironmentIds: ['test'], canEditPolicy: false, items: [],
    policy: { mode: 'approval_required', revision: 1, protected: true, sourceEnvironmentIds: ['test'] },
  })
  apps.listEnvironmentDeployments.mockResolvedValue({ servingAttempt: null, items: [] })
  show({ ...app, environmentCapabilities: { canManageEnvironments: false } })
  fireEvent.click(await screen.findByRole('button', { name: 'apps.requests.title · Prod' }))
  expect(screen.getAllByRole('button', { name: 'apps.requests.title · Test' })).toHaveLength(1)
  fireEvent.click(await screen.findByText('apps.requests.new'))
  fireEvent.change(screen.getByLabelText('apps.requests.source'), { target: { value: 'test' } })
  expect(await screen.findByText('apps.requests.noRelease')).toBeVisible()
  expect(apps.listEnvironmentDeployments).toHaveBeenLastCalledWith({ appId: 'a', appEnvironmentId: 'test' })
  expect(apps.getApp).not.toHaveBeenCalledWith('a', { appEnvironmentId: 'prod' })
})

it.each(['refresh', 'reopen'])('refreshes only the released target in place on %s', async mode => {
  let released = false
  apps.listEnvironmentDeployments.mockImplementation(async target => ({
    ...target, bindingRevision: '17', branch: 'main', items: [],
    servingAttempt: { ...target, serving: true, status: 'succeeded',
      generation: target.appEnvironmentId === 'test' ? '9' : released ? '12' : '11' },
  }))
  apps.listEnvironmentRequests.mockImplementation(async () => ({
    viewerActorId: 'owner', submitSourceEnvironmentIds: [],
    policy: { mode: 'direct', revision: 0, protected: false, sourceEnvironmentIds: [] },
    items: [{ id: 'one', kind: 'promotion', state: released ? 'released' : 'running',
      actorId: 'other', createdAt: '2026-12-30T12:00:00Z', snapshot: { policyRevision: 0, bindingRevision: '17' } }],
  }))
  show()
  const table = await screen.findByRole('table')
  expect(await within(table).findByText('#11')).toBeVisible()
  fireEvent.click(await screen.findByRole('button', { name: 'apps.requests.title · Prod' }))
  const section = (await screen.findByText('apps.requests.running')).closest('section')!
  apps.listEnvironmentDeployments.mockClear()
  const toggle = screen.getByRole('button', { name: 'apps.requests.title · Prod' })
  if (mode === 'reopen') fireEvent.click(toggle)
  released = true
  fireEvent.click(mode === 'reopen' ? toggle : within(section).getByText(label('refresh')))
  expect(await within(table).findByText('#12')).toBeVisible()
  expect(within(table).getByText('#9')).toBeVisible()
  expect(within(section).getByText('apps.requests.released')).toBeVisible()
  expect(apps.listEnvironmentDeployments).toHaveBeenCalledTimes(1)
})
