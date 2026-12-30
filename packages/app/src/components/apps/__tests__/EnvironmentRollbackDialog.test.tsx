import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import { AppEnvironmentBoundary } from '../AppEnvironmentPicker'
import { EnvironmentTable } from '../EnvironmentTable'
import { EnvironmentPreview } from '../EnvironmentPreview'
import { AppDeploymentControl } from '../AppDeploymentControl'
import { useAuthStore } from '@/stores/auth-store'
import { appsCacheKey, useAppsStore } from '@/stores/apps-store'
import { environmentKey, useAppEnvironmentStore } from '@/stores/app-environment-store'
import type { AppRow } from '@/lib/backend/types'

const apps = vi.hoisted(() => ({
  listAppEnvironments: vi.fn(), getApp: vi.fn(), getGitHead: vi.fn(), listEnvironmentDeployments: vi.fn(),
  previewEnvironmentRollback: vi.fn(), rollbackEnvironmentDeployment: vi.fn(),
}))
vi.mock('@/lib/backend/provider', () => ({ getBackend: () => ({ apps }) }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps }) }))
vi.mock('@/lib/apps/app-deploy-prompt', () => ({ requestAgentDeploy: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }) }))

const target = { appId: 'app', appEnvironmentId: 'test' }
const app = { id: 'app', teamId: 'team', name: 'Notes', appEnvironmentId: 'test', fcStatus: 'live', canManageDeployment: true } as AppRow
const live = { appEnvironmentId: 'test', attemptId: 'current', serving: true, generation: '4', status: 'succeeded',
  gitCommitSha: 'a'.repeat(40), createdAt: '2026-01-01T00:00:00Z' }
const old = { ...live, attemptId: 'old', generation: '2', serving: false, rollbackAvailable: true, gitCommitSha: 'b'.repeat(40) }
const page = { ...target, name: 'Staging', servingAttempt: live, items: [old], nextCursor: 'old' }
const expected = { expectedGeneration: '9007199254740993', expectedServingId: 'current', previewDigest: 'f'.repeat(64) }
const preview = { allowed: true, reasonCodes: [], ...expected }
const open = async () => fireEvent.click(await screen.findByRole('button', { name: '回滚到此版本' }))
async function fill() {
  await open()
  const input = await screen.findByLabelText('回滚原因')
  const confirm = screen.getByRole('button', { name: '确认回滚' })
  expect(confirm).toBeDisabled()
  fireEvent.change(input, { target: { value: ' 修复异常 ' } })
  return confirm
}
function select(selectedId: string) {
  const key = environmentKey({ accountKey: appsCacheKey('team'), teamId: 'team', appId: 'app' })
  useAppEnvironmentStore.setState({ entries: {
    [key]: { selectedId, explicitId: null, request: 1, requireChoice: false, status: 'ready', page: null, detail: app },
  } })
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  useAppsStore.setState({ rollbacks: {} })
  select('test')
  apps.getApp.mockResolvedValue(app)
  apps.getGitHead.mockResolvedValue(null)
  apps.listEnvironmentDeployments.mockResolvedValue(page)
  apps.previewEnvironmentRollback.mockResolvedValue(preview)
  apps.rollbackEnvironmentDeployment.mockResolvedValue({ servingDeploymentId: 'old' })
})

it('confirms against off-page serving evidence, sends one immutable request, and refreshes the selected environment', async () => {
  const refresh = vi.spyOn(useAppEnvironmentStore.getState(), 'refreshObserved')
  render(<AppDeploymentControl app={app} compact />)
  const button = await fill()
  const dialog = within(screen.getByRole('dialog'))
  for (const part of ['Notes', 'Staging', '#4', '#2', 'aaaaaaaaaa', 'bbbbbbbbbb', '数据库、文件、Git 和外部系统']) {
    expect(dialog.getByText(new RegExp(part))).toBeInTheDocument()
  }
  expect(apps.previewEnvironmentRollback).toHaveBeenCalledWith(target, 'old')
  const serving = { ...old, serving: true, rollbackAvailable: false }
  apps.listEnvironmentDeployments.mockResolvedValue({ ...page, servingAttempt: serving, items: [serving] })
  fireEvent.click(button)
  fireEvent.click(button)
  expect(apps.rollbackEnvironmentDeployment).toHaveBeenCalledTimes(1)
  expect(apps.rollbackEnvironmentDeployment).toHaveBeenCalledWith(target, {
    deploymentId: 'old', reason: '修复异常', requestId: expect.any(String), ...expected,
  })
  expect(await screen.findByRole('listitem', { current: true })).toHaveTextContent('#2')
  expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ appId: 'app', teamId: 'team' }))
})

it('ignores a late preview after the panel switches environments', async () => {
  let finish!: (value: unknown) => void
  apps.previewEnvironmentRollback.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const view = render(<AppDeploymentControl app={app} compact />)
  await open()
  const other = { ...app, appEnvironmentId: 'other' }
  apps.getApp.mockResolvedValue(other)
  apps.listEnvironmentDeployments.mockResolvedValue({ ...page, appEnvironmentId: 'other', name: 'Other', items: [], servingAttempt: null })
  view.rerender(<AppDeploymentControl app={other} compact />)
  await screen.findByText(/Other/)
  await act(async () => finish(preview))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(apps.previewEnvironmentRollback).toHaveBeenCalledTimes(1)
  expect(apps.rollbackEnvironmentDeployment).not.toHaveBeenCalled()
})

it('updates earlier serving flags when a later page reports a switch', async () => {
  apps.listEnvironmentDeployments.mockResolvedValueOnce({ ...page, items: [live, old] })
    .mockResolvedValueOnce({ ...page, servingAttempt: { ...old, serving: true }, items: [], nextCursor: null })
  render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await screen.findByText('加载更多'))
  await waitFor(() => expect(screen.getByRole('listitem', { current: true })).toHaveTextContent('#2'))
  expect(screen.queryByText('回滚到此版本')).toBeNull()
})

it.each(['reader', 'version_unavailable', 'disabled'])('keeps %s read only', async kind => {
  const row = { ...app, canManageDeployment: kind !== 'reader' }
  apps.getApp.mockResolvedValue(row)
  const item = kind === 'reader' ? old : { ...old, rollbackAvailable: kind === 'disabled' ? undefined : false, unavailableReason: kind }
  apps.listEnvironmentDeployments.mockResolvedValue({ ...page, items: [item] })
  render(<AppDeploymentControl app={row} compact />)
  await screen.findByText('#2')
  expect(screen.queryByText('回滚到此版本')).toBeNull()
  if (kind === 'version_unavailable') expect(screen.getByText(/版本已清理/)).toBeVisible()
  expect(apps.previewEnvironmentRollback).not.toHaveBeenCalled()
})

it('denies changed migration history without a force action', async () => {
  apps.previewEnvironmentRollback.mockResolvedValue({ ...preview, allowed: false, reasonCodes: ['ledger_changed'] })
  render(<AppDeploymentControl app={app} compact />)
  await open()
  expect(await screen.findByText(/数据库迁移记录已变化/)).toBeVisible()
  expect(screen.getByText(/请让智能体协助恢复/)).toBeVisible()
  expect(screen.queryByText('确认回滚')).toBeNull()
})

it('refreshes a conflicting preview and refuses mismatched serving evidence', async () => {
  apps.rollbackEnvironmentDeployment.mockRejectedValueOnce(new CloudApiError(409, 'rollback_preview_stale', 'private', null))
  apps.previewEnvironmentRollback.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, expectedServingId: 'third' })
  render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await fill())
  await waitFor(() => expect(apps.previewEnvironmentRollback).toHaveBeenCalledTimes(2))
  expect(await screen.findByText(/在服版本已变化/)).toBeVisible()
  expect(screen.queryByText('确认回滚')).toBeNull()
  expect(screen.queryByText(/private/)).toBeNull()
})

it('retries an unknown result with exactly the original request and no optimistic switch', async () => {
  apps.rollbackEnvironmentDeployment.mockRejectedValueOnce(new CloudApiError(409, 'provider_outcome_unknown', 'private', null))
  render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await fill())
  expect(await screen.findByText(/回滚结果尚未确认/)).toBeVisible()
  expect(screen.queryByText(/private/)).toBeNull()
  expect(apps.listEnvironmentDeployments).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '重试原请求' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(apps.previewEnvironmentRollback).toHaveBeenCalledTimes(1)
  expect(apps.rollbackEnvironmentDeployment.mock.calls[1]).toEqual(apps.rollbackEnvironmentDeployment.mock.calls[0])
})

it('preserves the request across a remount but never offers it to another environment', async () => {
  apps.rollbackEnvironmentDeployment.mockRejectedValueOnce(new TypeError('network'))
  const view = render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await fill())
  await screen.findByText(/回滚结果尚未确认/)
  view.unmount()
  const other = { ...app, appEnvironmentId: 'other' }
  select('other')
  apps.getApp.mockResolvedValue(other)
  apps.listEnvironmentDeployments.mockResolvedValueOnce({ ...page, appEnvironmentId: 'other', name: 'Other', items: [], servingAttempt: null })
  const second = render(<AppDeploymentControl app={other} compact />)
  await screen.findByText(/Other/)
  expect(screen.queryByText('查看原请求')).toBeNull()
  second.unmount()
  select('test')
  apps.getApp.mockResolvedValue(app)
  render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await screen.findByText('查看原请求'))
  expect(screen.getByLabelText('回滚原因')).toBeDisabled()
  fireEvent.click(screen.getByText('重试原请求'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(apps.rollbackEnvironmentDeployment.mock.calls[1]).toEqual(apps.rollbackEnvironmentDeployment.mock.calls[0])
  expect(apps.previewEnvironmentRollback).toHaveBeenCalledTimes(1)
})

it('does not submit after the verified selection has already changed', async () => {
  render(<AppDeploymentControl app={app} compact />)
  const button = await fill()
  act(() => select('other'))
  fireEvent.click(button)
  await waitFor(() => expect(screen.queryByText('确认回滚')).toBeNull())
  expect(apps.rollbackEnvironmentDeployment).not.toHaveBeenCalled()
})

it('does not refresh a different selection after a late success', async () => {
  const refresh = vi.spyOn(useAppEnvironmentStore.getState(), 'refreshObserved')
  let finish!: () => void
  apps.rollbackEnvironmentDeployment.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  const view = render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await fill())
  view.unmount()
  select('other')
  await act(async () => finish())
  expect(refresh).not.toHaveBeenCalled()
  expect(apps.rollbackEnvironmentDeployment).toHaveBeenCalledTimes(1)
})

it('requires a fresh confirmation after a conflict and does not retry an explicit denial', async () => {
  apps.rollbackEnvironmentDeployment.mockRejectedValueOnce(new CloudApiError(409, 'app_environment_conflict', 'private', null))
    .mockRejectedValueOnce(new CloudApiError(403, 'forbidden', 'private', null))
  apps.previewEnvironmentRollback.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, previewDigest: 'e'.repeat(64) })
  render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await fill())
  await screen.findByText(/预览已更新/)
  expect(apps.rollbackEnvironmentDeployment).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('确认回滚'))
  await screen.findByText(/请让智能体协助恢复/)
  expect(screen.queryByText(/重试原请求|确认回滚|private/)).toBeNull()
  const [first, second] = apps.rollbackEnvironmentDeployment.mock.calls
  expect(first![1].requestId).not.toBe(second![1].requestId)
  expect(second![1].previewDigest).toBe('e'.repeat(64))
})

it('refreshes the preview entry and settings table without changing the selected or default environments', async () => {
  const row = { ...app, environmentMode: 'multi' as const }
  const choices = {
    items: ['test', 'other'].map(id => ({
      appEnvironmentId: id, name: id, code: id, lifecycle: 'active', branch: 'main', bindingRevision: '1',
    })),
    defaultEnvironmentId: 'other', defaultWorkEnvironmentId: 'other',
  }
  const history = { ...page, branch: 'main', bindingRevision: '1' }
  apps.listAppEnvironments.mockResolvedValue(choices)
  apps.listEnvironmentDeployments.mockImplementation(({ appEnvironmentId }) => appEnvironmentId === 'test'
    ? Promise.resolve(history) : Promise.resolve({ ...history, appEnvironmentId, servingAttempt: null, items: [] }))
  render(<>
    <AppEnvironmentBoundary app={row}>
      {detail => <><EnvironmentPreview app={detail} /><AppDeploymentControl app={detail} compact /></>}
    </AppEnvironmentBoundary>
    <AppEnvironmentBoundary app={row} tableSelection overview={({ page: environments }) => environments &&
      <EnvironmentTable appId="app" page={environments} onSelect={vi.fn()} busy={false} />}>
      {() => null}
    </AppEnvironmentBoundary>
  </>)
  expect(await screen.findByRole('cell', { name: '#4' })).toBeVisible()
  expect(screen.getByTestId('app-deploy-actions-preview')).toBeDisabled()
  const confirm = await fill()
  const serving = { ...old, serving: true, rollbackAvailable: false }
  apps.getApp.mockResolvedValue({ ...row, publicUrl: 'https://example.test' })
  apps.listEnvironmentDeployments.mockImplementation(({ appEnvironmentId }) => appEnvironmentId === 'test'
    ? Promise.resolve({ ...history, servingAttempt: serving, items: [serving] })
    : Promise.resolve({ ...history, appEnvironmentId, servingAttempt: null, items: [] }))
  await act(async () => { fireEvent.click(confirm) })
  expect(await screen.findByRole('cell', { name: '#2' })).toBeVisible()
  expect(screen.getByTestId('app-deploy-actions-preview')).toBeEnabled()
  expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('test')
  const key = environmentKey({ accountKey: appsCacheKey('team'), teamId: 'team', appId: 'app' })
  expect(useAppEnvironmentStore.getState().entries[key]).toMatchObject({ page: choices, selectedId: 'test', explicitId: null })
  expect(apps.getApp.mock.calls.every(([, options]) => options.appEnvironmentId === 'test')).toBe(true)
})

it.each([401, 403, 404, 409])('retains an uncertain request across a blocked retry (%s) and sign-in recovery', async status => {
  const previous = useAuthStore.getState().session
  const session = { user: { id: 'owner' }, accessToken: 'expired' }
  try {
    useAuthStore.setState({ session })
    select('test')
    apps.rollbackEnvironmentDeployment.mockRejectedValueOnce(new TypeError('timeout'))
      .mockRejectedValueOnce(new CloudApiError(status, status === 409 ? 'app_environment_conflict' : 'denied', 'private', null))
    const view = render(<AppDeploymentControl app={app} compact />)
    fireEvent.click(await fill())
    fireEvent.click(await screen.findByText('重试原请求'))
    expect(await screen.findByText(/本次重试受阻/)).toBeVisible()
    expect(screen.queryByText(/private|确认回滚/)).toBeNull()
    expect(screen.getByLabelText('回滚原因')).toBeDisabled()
    view.unmount()
    useAuthStore.setState({ session: null })
    useAppEnvironmentStore.getState().clear()
    useAuthStore.setState({ session: { ...session, accessToken: 'renewed' } })
    select('test')
    render(<AppDeploymentControl app={app} compact />)
    fireEvent.click(await screen.findByText('查看原请求'))
    expect(screen.getByText(/本次重试受阻/)).toBeVisible()
    fireEvent.click(screen.getByText('重试原请求'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const calls = apps.rollbackEnvironmentDeployment.mock.calls
    expect(calls).toEqual([calls[0], calls[0], calls[0]])
    expect(apps.previewEnvironmentRollback).toHaveBeenCalledTimes(1)
    expect(useAppsStore.getState().rollbacks).toEqual({})
  } finally {
    useAuthStore.setState({ session: previous })
  }
})

it.each(['rollback_not_written', 'rollback_cancelled'])('clears a lost response only after exact terminal %s', async code => {
  apps.rollbackEnvironmentDeployment.mockRejectedValueOnce(new TypeError('timeout'))
    .mockRejectedValueOnce(new CloudApiError(409, code, 'private', null))
  render(<AppDeploymentControl app={app} compact />)
  fireEvent.click(await fill())
  fireEvent.click(await screen.findByText('重试原请求'))
  await screen.findByText(/未切换版本/)
  expect(useAppsStore.getState().rollbacks).toEqual({})
  expect(screen.queryByText(/重试原请求|确认回滚|private/)).toBeNull()
  expect(apps.previewEnvironmentRollback).toHaveBeenCalledTimes(1)
})
