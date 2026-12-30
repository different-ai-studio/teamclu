import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { AppEnvironmentPicker } from '../AppEnvironmentPicker'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const page = {
  items: ['Test', 'Prod'].map(name => ({
    appEnvironmentId: name.toLowerCase(), name, code: name, lifecycle: 'active', branch: null, bindingRevision: '1',
  })),
  defaultEnvironmentId: 'prod',
  defaultWorkEnvironmentId: 'test',
}

it('labels both purposes and changes only the local selection', () => {
  const select = vi.fn()
  render(<AppEnvironmentPicker page={page} selectedId="prod" onSelect={select} />)
  const selected = screen.getByRole('tab', { name: 'Prod', selected: true })
  expect(screen.getByText('apps.environmentPicker.defaultOpen')).toBeVisible()
  fireEvent.keyDown(selected, { key: 'ArrowRight' })
  expect(screen.getByRole('tab', { name: 'Test' })).toHaveFocus()
  expect(select).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('tab', { name: 'Test' }))
  expect(select).toHaveBeenCalledWith('test')
  fireEvent.click(selected)
  expect(select).toHaveBeenLastCalledWith('prod')
})

it('requires a choice when only Test is visible and neither default is visible', () => {
  const select = vi.fn()
  render(<AppEnvironmentPicker page={{ items: page.items.slice(0, 1), defaultEnvironmentId: null, defaultWorkEnvironmentId: null }} selectedId={null} onSelect={select} />)
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.getByRole('button', { name: 'Test' })).toBeEnabled()
  expect(screen.queryByText(/Prod/)).toBeNull()
  expect(select).not.toHaveBeenCalled()
})

const apps = vi.hoisted(() => ({ listAppEnvironments: vi.fn(), getApp: vi.fn(), listAppAccess: vi.fn(),
  getAppMainSession: vi.fn().mockResolvedValue(null), listAppDataTables: vi.fn(), listAppEnv: vi.fn(),
  listAppFiles: vi.fn(), getAppStorageUsage: vi.fn(), listAppCronJobs: vi.fn() }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps }) }))

it('loads only scoped details, hides stale children during switching and blocks old servers', async () => {
  const { AppEnvironmentBoundary } = await import('../AppEnvironmentPicker')
  const app = { id: 'app', teamId: 'team', environmentMode: 'multi' } as const
  apps.listAppEnvironments.mockResolvedValue(page)
  apps.getApp.mockResolvedValueOnce({ ...app, appEnvironmentId: 'prod', name: 'First detail' })
  const view = (mode: 'multi' | 'unknown') => (
    <AppEnvironmentBoundary app={{ ...app, environmentMode: mode }}>
      {row => <div>{row.name}</div>}
    </AppEnvironmentBoundary>
  )
  const { rerender } = render(view('multi'))
  expect(await screen.findByText('First detail')).toBeTruthy()
  apps.getApp.mockImplementationOnce(() => new Promise(() => {}))
  fireEvent.click(screen.getByRole('tab', { name: 'Test' }))
  expect(screen.queryByText('First detail')).toBeNull()
  expect(apps.getApp).toHaveBeenLastCalledWith('app', { appEnvironmentId: 'test' })
  rerender(view('unknown'))
  expect(screen.getByText('apps.environmentPicker.upgrade')).toBeTruthy()
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(apps.getApp).toHaveBeenCalledTimes(2)
})

it('shares scoped details across the panel and tabs without starting legacy summaries or actions', async () => {
  const { AppControlPanel } = await import('../AppControlPanel')
  const { AppTabShell } = await import('../AppTabShell')
  const { useAppsStore } = await import('@/stores/apps-store')
  const app = { id: 'a2', teamId: 'team', environmentMode: 'multi', name: 'Summary' } as import('@/lib/backend/types').AppRow
  useAppsStore.setState({ items: [app], teamId: 'team' })
  apps.listAppEnvironments.mockResolvedValue(page)
  apps.getApp.mockResolvedValue({ ...app, appEnvironmentId: 'prod', name: 'Scoped', fcStatus: 'live', fcEndpoint: 'endpoint' })
  render(<>
    <AppControlPanel app={app} />
    <AppTabShell appId={app.id} title="legacy" actions={<button>unsafe</button>}>{() => <span>unsafe page</span>}</AppTabShell>
    <AppTabShell appId={app.id} title="target" environmentAware>{row => <span>{row.appEnvironmentId}</span>}</AppTabShell>
  </>)
  expect(await screen.findByText('apps.live')).toBeTruthy()
  expect(screen.getByText('prod')).toBeTruthy()
  expect(screen.queryByText(/unsafe/)).toBeNull()
  expect(apps.listAppAccess).toHaveBeenCalledWith(app.id)
  expect(apps.listAppEnv).toHaveBeenCalledWith({ appId: app.id, appEnvironmentId: 'prod' })
})

it('filters an active frozen choice after parsing the actual environment response', async () => {
  const { readEnvironmentPage } = await import('@/lib/apps/environment-target')
  const { AppEnvironmentBoundary } = await import('../AppEnvironmentPicker')
  const appId = '00000000-0000-0000-0000-000000000001'
  const id = '00000000-0000-0000-0000-000000000002'
  const raw = { appId, items: [{ ...page.items[0], appEnvironmentId: id, frozen: true }],
    defaultEnvironmentId: id, defaultWorkEnvironmentId: id }
  apps.listAppEnvironments.mockResolvedValueOnce(readEnvironmentPage(appId, raw))
  apps.getApp.mockClear()
  render(<AppEnvironmentBoundary app={{ id: appId, teamId: 'team', environmentMode: 'multi' }}>
    {row => <div>{row.name}</div>}
  </AppEnvironmentBoundary>)
  expect(await screen.findByText('apps.environmentPicker.unavailable')).toBeTruthy()
  expect(apps.getApp).not.toHaveBeenCalled()
  expect(screen.queryByRole('option')).toBeNull()
  expect(() => readEnvironmentPage(appId, { ...raw, items: [{ ...raw.items[0], frozen: 'false' as never }] })).toThrow()
})

it('checks the list before exposing any legacy panel or application-level tab on a missing mode', async () => {
  const { AppControlPanel } = await import('../AppControlPanel')
  const { AppTabShell } = await import('../AppTabShell')
  const { useAppsStore } = await import('@/stores/apps-store')
  const app = { id: 'unverified', teamId: 'team', name: 'Pending' } as import('@/lib/backend/types').AppRow
  useAppsStore.setState({ items: [app], teamId: 'team' })
  apps.listAppAccess.mockClear()
  const listApps = vi.fn(async () => [{ ...app, environmentMode: 'unknown' }])
  Object.assign(apps, { listApps })
  render(<>
    <AppControlPanel app={app} />
    <AppTabShell appId={app.id} applicationScoped title="Members">{() => <span>unsafe page</span>}</AppTabShell>
  </>)
  expect(await screen.findAllByText('apps.environmentPicker.upgrade')).toHaveLength(2)
  expect(listApps).toHaveBeenCalledWith('team')
  expect(screen.queryByText('unsafe page')).toBeNull()
  expect(apps.listAppAccess).not.toHaveBeenCalled()
})

it('retains the overview owner across focus reads but replaces it on an explicit target switch', async () => {
  const { AppEnvironmentBoundary } = await import('../AppEnvironmentPicker')
  const app = { id: 'focus', teamId: 'team', environmentMode: 'multi' } as const
  apps.listAppEnvironments.mockResolvedValue(page)
  apps.getApp.mockImplementation(async (_id, { appEnvironmentId }) => ({ ...app, appEnvironmentId }))
  function DraftOwner({ refreshing }: { refreshing: boolean }) {
    const [draft, setDraft] = React.useState('')
    return <input aria-label="draft" disabled={refreshing} value={draft} onChange={event => setDraft(event.target.value)} />
  }
  render(<AppEnvironmentBoundary app={app} overview={({ refreshing }) => <DraftOwner refreshing={refreshing} />}>
    {() => null}
  </AppEnvironmentBoundary>)
  await screen.findByRole('tab', { name: 'Prod' })
  fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'feature' } })
  let finish!: (value: typeof page) => void
  apps.listAppEnvironments.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.focus(window)
  expect(screen.getByLabelText('draft')).toBeDisabled()
  await React.act(async () => finish(page))
  expect(screen.getByLabelText('draft')).toHaveValue('feature')
  await React.act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Test' })) })
  expect(screen.getByLabelText('draft')).toHaveValue('')
})

it('shows a single bound environment without tabs or a selector', () => {
  render(<AppEnvironmentPicker page={{ ...page, items: [{ ...page.items[0], branch: 'feature/review' }] }}
    selectedId="test" onSelect={vi.fn()} />)
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.getByText('feature/review')).toBeVisible()
  expect(screen.getByText('apps.environmentPicker.defaultWork')).toBeVisible()
})
