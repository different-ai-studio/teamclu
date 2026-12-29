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
  expect(screen.getByRole('option', { name: /Test.*defaultWork/ })).toBeTruthy()
  expect(screen.getByRole('option', { name: /Prod.*defaultOpen/ })).toBeTruthy()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'test' } })
  expect(select).toHaveBeenCalledWith('test')
})

it('requires a choice when only Test is visible and neither default is visible', () => {
  const select = vi.fn()
  render(<AppEnvironmentPicker page={{ items: page.items.slice(0, 1), defaultEnvironmentId: null, defaultWorkEnvironmentId: null }} selectedId={null} onSelect={select} />)
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('')
  expect(screen.queryByText(/Prod/)).toBeNull()
  expect(select).not.toHaveBeenCalled()
})

const apps = vi.hoisted(() => ({ listAppEnvironments: vi.fn(), getApp: vi.fn(), listAppAccess: vi.fn() }))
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
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'test' } })
  expect(screen.queryByText('First detail')).toBeNull()
  expect(apps.getApp).toHaveBeenLastCalledWith('app', { appEnvironmentId: 'test' })
  rerender(view('unknown'))
  expect(screen.getByText('apps.environmentPicker.upgrade')).toBeTruthy()
  expect(screen.queryByRole('combobox')).toBeNull()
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
  expect(apps.listAppAccess).not.toHaveBeenCalled()
})
