import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { AppAccessTabContent } from '../AppAccessTabContent'
import type { AppRow } from '@/lib/backend/types'

const backend = vi.hoisted(() => ({
  listAppAccess: vi.fn(), listAppEnvironmentPermissions: vi.fn(),
  setAppEnvironmentPermission: vi.fn(), removeAppAccess: vi.fn(),
}))
const invalidateAppSummary = vi.fn()
const items = ['one', 'two', 'single'].map(id => ({
  id, teamId: 'team', environmentMode: id === 'single' ? 'legacy' : 'multi', multiEnvironmentEnabledAt: id === 'single' ? null : '2026-12-29',
})) as AppRow[]
vi.mock('@/lib/backend', () => ({ getBackend: () => ({
  apps: backend, actors: { listTeamActorsForAppAccess: async () => [] },
}) }))
vi.mock('@/stores/apps-store', () => ({
  useAppsStore: (select: (store: unknown) => unknown) => select({ items, invalidateAppSummary }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}))

const row = { memberId: 'bob', permissionLevel: 'write', displayName: 'Bob' }
const test = { memberId: 'bob', appEnvironmentId: 'e1', name: 'Test', level: 'inherit',
  effectiveRole: 'write', bindingRevision: '9007199254740993', editable: true }
const editor = () => screen.findByRole('combobox', { name: 'Bob · Test' })
beforeEach(() => {
  vi.resetAllMocks()
  backend.listAppAccess.mockResolvedValue([row])
  backend.listAppEnvironmentPermissions.mockResolvedValue([test])
})

it('offers five levels per visible member environment and refreshes both grants after a save', async () => {
  backend.listAppEnvironmentPermissions.mockResolvedValueOnce([test, { ...test, name: 'Prod',
    appEnvironmentId: 'e2', editable: false, level: 'none', effectiveRole: 'none' }])
    .mockResolvedValue([{ ...test, level: 'admin', effectiveRole: 'admin' }])
  render(<AppAccessTabContent appId="one" />)
  const control = await editor()
  expect(within(control).getAllByRole('option').map(o => o.getAttribute('value')))
    .toEqual(['inherit', 'none', 'read', 'write', 'admin'])
  expect(control).toHaveValue('inherit')
  expect(screen.getByRole('combobox', { name: 'Bob · Prod' })).toBeDisabled()
  expect(control.parentElement).toHaveTextContent('write')
  fireEvent.change(control, { target: { value: 'admin' } })
  await waitFor(() => expect(control).toHaveValue('admin'))
  expect(backend.setAppEnvironmentPermission).toHaveBeenCalledWith(
    'one', 'e1', 'bob', 'admin', '9007199254740993')
  expect(backend.listAppAccess).toHaveBeenCalledTimes(2)
  expect(backend.listAppEnvironmentPermissions).toHaveBeenCalledTimes(2)
  expect(invalidateAppSummary).toHaveBeenCalled()
})

it('keeps the single environment screen unchanged', async () => {
  render(<AppAccessTabContent appId="single" />)
  await screen.findByText('Bob')
  expect(backend.listAppEnvironmentPermissions).not.toHaveBeenCalled()
  expect(screen.queryByText('Test')).toBeNull()
})

it('never offers an environment admin the membership editor', async () => {
  backend.listAppAccess.mockResolvedValue(null)
  render(<AppAccessTabContent appId="one" />)
  await screen.findByTestId('app-access-readonly')
  expect(backend.listAppEnvironmentPermissions).not.toHaveBeenCalled()
})

it('discards removed members even if the override snapshot lags', async () => {
  backend.removeAppAccess.mockResolvedValue(true)
  backend.listAppAccess.mockResolvedValueOnce([row]).mockResolvedValue([])
  render(<AppAccessTabContent appId="one" />)
  await editor()
  fireEvent.click(screen.getByTitle('撤销'))
  await screen.findByTestId('app-access-empty')
  expect(screen.queryByText('Test')).toBeNull()
})

it('rejects a stale revision without retry, then drops controls on admin downgrade', async () => {
  backend.setAppEnvironmentPermission.mockRejectedValue({ status: 409 })
  backend.listAppAccess.mockResolvedValueOnce([row]).mockResolvedValue(null)
  render(<AppAccessTabContent appId="one" />)
  fireEvent.change(await editor(), { target: { value: 'none' } })
  expect(await screen.findByRole('alert')).toHaveTextContent('刷新')
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await screen.findByTestId('app-access-readonly')
  expect(backend.setAppEnvironmentPermission).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Bob')).toBeNull()
})

it('isolates a late permission refresh after switching apps', async () => {
  let finish!: (value: unknown) => void
  backend.listAppEnvironmentPermissions.mockResolvedValueOnce([test])
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValue([{ ...test, name: 'Other' }])
  const view = render(<AppAccessTabContent appId="one" />)
  fireEvent.change(await editor(), { target: { value: 'read' } })
  await waitFor(() => expect(finish).toBeDefined())
  view.rerender(<AppAccessTabContent appId="two" />)
  await screen.findByText('Other')
  await act(async () => finish([test]))
  expect(screen.queryByText('Test')).toBeNull()
  expect(screen.getByText('Other')).toBeInTheDocument()
})

it('rechecks management rights after an application membership write loses access', async () => {
  backend.removeAppAccess.mockResolvedValue(false)
  backend.listAppAccess.mockResolvedValueOnce([row]).mockResolvedValue(null)
  render(<AppAccessTabContent appId="one" />)
  await editor()
  fireEvent.click(screen.getByTitle('撤销'))
  await screen.findByTestId('app-access-readonly')
  expect(screen.queryByText('Test')).toBeNull()
})

it('closes the editor on a forbidden save and never retries the write', async () => {
  backend.setAppEnvironmentPermission.mockRejectedValue({ status: 403 })
  backend.listAppAccess.mockResolvedValueOnce([row]).mockResolvedValue(null)
  render(<AppAccessTabContent appId="one" />)
  fireEvent.change(await editor(), { target: { value: 'write' } })
  await screen.findByTestId('app-access-readonly')
  expect(backend.setAppEnvironmentPermission).toHaveBeenCalledTimes(1)
})

it('removes all editors when the environment snapshot disappears during a refresh', async () => {
  backend.listAppEnvironmentPermissions.mockResolvedValueOnce([test]).mockRejectedValueOnce({ status: 404 })
  render(<AppAccessTabContent appId="one" />)
  fireEvent.change(await editor(), { target: { value: 'write' } })
  await screen.findByTestId('app-access-readonly')
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByTitle('撤销')).toBeNull()
})

it('keeps target permission changes disabled without a valid revision', async () => {
  backend.listAppEnvironmentPermissions.mockResolvedValue([{ ...test, bindingRevision: '' }])
  render(<AppAccessTabContent appId="one" />)
  expect(await editor()).toBeDisabled()
})
