import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AppSummary } from '@/lib/backend/types'
import { EnvironmentDownloadDialog } from '../EnvironmentDownloadDialog'

const api = vi.hoisted(() => ({ listAppEnvironments: vi.fn(), getApp: vi.fn(), download: vi.fn() }))
vi.mock('@/lib/backend/provider', () => ({ getBackend: () => ({ apps: api }) }))
vi.mock('@/stores/apps-store', () => ({
  appsCacheKey: () => 'account',
  useAppsStore: { getState: () => ({ download: api.download, localAppIds: ['a'] }) },
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const app = { id: 'a', teamId: 'team', name: 'Orders', environmentMode: 'multi' } as AppSummary
const main = { appEnvironmentId: 'one', name: 'default', branch: 'main', lifecycle: 'active', bindingRevision: '1' }
const test = { ...main, appEnvironmentId: 'two', name: '测试', branch: 'feature/orders' }
const page = { items: [main, test], defaultWorkEnvironmentId: 'two', defaultEnvironmentId: 'one' }
const open = () => {
  const onDownloaded = vi.fn()
  render(<EnvironmentDownloadDialog app={app} onClose={vi.fn()} onDownloaded={onDownloaded} />)
  return onDownloaded
}
beforeEach(() => {
  vi.resetAllMocks()
  api.listAppEnvironments.mockResolvedValue(page)
  api.getApp.mockImplementation((_, target) => Promise.resolve({ ...app, appEnvironmentId: target.appEnvironmentId }))
})

it.each([test, main])('checks out $branch only after explicit confirmation', async choice => {
  const done = open()
  expect(await screen.findByRole('radio', { name: /测试/ })).toBeChecked()
  expect(api.download).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(choice.name))
  fireEvent.click(screen.getByText('apps.libraryDownload'))
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(api.download).toHaveBeenCalledWith({ ...app, appEnvironmentId: choice.appEnvironmentId }, choice.branch)
})

it('does not silently fall back to main when the work branch is unavailable', async () => {
  api.listAppEnvironments.mockResolvedValue({ ...page, items: [main, { ...test, frozen: true }, { ...test, branch: null }, { ...test, lifecycle: 'recycled' }] })
  open()
  expect(await screen.findByRole('radio')).not.toBeChecked()
  expect(screen.getByText('apps.libraryDownload')).toBeDisabled()
})

it.each(['rebound','denied','wrong environment'])('blocks stale or inaccessible downloads: %s', async reason => {
  open()
  await screen.findByRole('radio', { name: /测试/ })
  if (reason === 'rebound') api.listAppEnvironments.mockResolvedValue({ ...page, items: [main, { ...test, bindingRevision: '2' }] })
  else api.getApp.mockResolvedValue(reason === 'denied' ? null : { ...app, appEnvironmentId: 'one' })
  fireEvent.click(screen.getByText('apps.libraryDownload'))
  expect(await screen.findByRole('alert')).toHaveTextContent('apps.branchDownload.changed')
  expect(api.download).not.toHaveBeenCalled()
})
