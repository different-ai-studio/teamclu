import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import type { AppRow } from '@/lib/backend/types'
import { AppCopyDialog } from '../AppCopyDialog'

const api = vi.hoisted(() => ({
  listAppCopyTargets: vi.fn(),
  startAppCopy: vi.fn(),
  getAppCopy: vi.fn(),
  openAppCopy: vi.fn(),
}))
vi.mock('@/stores/apps-store', () => ({ useAppsStore: { getState: () => api } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const app = { environmentMode: 'legacy', id: 'source', name: 'Source' } as AppRow
describe('AppCopyDialog', () => {
  it('paginates targets, requires disclosure, and retries the same request without switching teams', async () => {
    api.listAppCopyTargets.mockReset()
      .mockResolvedValueOnce({ items: [{ id: 'a', name: 'Team A' }], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: [{ id: 'b', name: 'Team B' }], nextCursor: null })
    api.startAppCopy.mockReset()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ id: 'job', status: 'succeeded', stage: 'complete', targetAppId: 'target' })
    api.openAppCopy.mockReset().mockResolvedValue(undefined)
    render(<AppCopyDialog app={app} open onOpenChange={vi.fn()} />)
    const submit = screen.getByRole('button', { name: 'apps.copy.submit' })
    expect(submit).toBeDisabled()
    fireEvent.click(await screen.findByRole('button', { name: 'apps.copy.more' }))
    const team = screen.getByLabelText('apps.copy.team')
    await screen.findByRole('option', { name: 'Team B' })
    fireEvent.change(team, { target: { value: 'b' } })
    fireEvent.change(screen.getByLabelText('apps.copy.name'), { target: { value: 'Renamed copy' } })
    expect(submit).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(submit)
    fireEvent.click(submit)
    await screen.findByRole('alert')
    expect(api.startAppCopy).toHaveBeenCalledTimes(1)
    fireEvent.click(submit)
    const open = await screen.findByRole('button', { name: 'apps.copy.open' })
    expect(api.startAppCopy.mock.calls[0]).toEqual(api.startAppCopy.mock.calls[1])
    expect(api.startAppCopy.mock.calls[1][1]).toEqual({ targetTeamId: 'b', name: 'Renamed copy', sharedContentConfirmed: true })
    expect(api.openAppCopy).not.toHaveBeenCalled()
    fireEvent.click(open)
    await waitFor(() => expect(api.openAppCopy).toHaveBeenCalledWith('b', 'target'))
  })
  it('starts an intentional new copy after closing success with fresh targets, consent and key', async () => {
    api.listAppCopyTargets.mockReset()
      .mockResolvedValueOnce({ items: [{ id: 'a', name: 'Team A' }], nextCursor: null })
      .mockResolvedValueOnce({ items: [{ id: 'a', name: 'Updated team' }], nextCursor: null })
    api.startAppCopy.mockReset().mockResolvedValue({ id: 'job', status: 'succeeded', stage: 'complete', targetAppId: 'target' })
    const dialog = (open: boolean) => <AppCopyDialog app={app} open={open} onOpenChange={vi.fn()} />
    const { rerender } = render(dialog(true))
    await screen.findByRole('option', { name: 'Team A' })
    fireEvent.change(screen.getByLabelText('apps.copy.team'), { target: { value: 'a' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'apps.copy.submit' }))
    await screen.findByText('apps.copy.status.succeeded')
    rerender(dialog(false))
    rerender(dialog(true))
    fireEvent.click(screen.getByRole('button', { name: 'apps.copy.again' }))
    await screen.findByRole('option', { name: 'Updated team' })
    expect(screen.getByLabelText('apps.copy.team')).toHaveValue('')
    fireEvent.change(screen.getByLabelText('apps.copy.team'), { target: { value: 'a' } })
    const submit = screen.getByRole('button', { name: 'apps.copy.submit' })
    expect(submit).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(submit)
    await screen.findByText('apps.copy.status.succeeded')
    expect(api.startAppCopy).toHaveBeenCalledTimes(2)
    expect(api.startAppCopy.mock.calls[0][1]).toEqual(api.startAppCopy.mock.calls[1][1])
    expect(api.startAppCopy.mock.calls[0][2]).not.toEqual(api.startAppCopy.mock.calls[1][2])
  })

  it('explains an empty destination list', async () => {
    api.listAppCopyTargets.mockReset().mockResolvedValue({ items: [], nextCursor: null })
    render(<AppCopyDialog app={app} open onOpenChange={vi.fn()} />)
    expect(await screen.findByText('apps.copy.noTeams')).toBeVisible()
    expect(screen.getByRole('button', { name: 'apps.copy.submit' })).toBeDisabled()
  })

  it('reports cleanup and failure without exposing the target action', async () => {
    api.listAppCopyTargets.mockReset().mockResolvedValue({ items: [{ id: 'a', name: 'Team A' }], nextCursor: null })
    api.startAppCopy.mockReset()
      .mockResolvedValueOnce({ id: 'job', status: 'cleanup_pending', stage: 'cleanup' })
    api.getAppCopy.mockReset().mockResolvedValueOnce({
      id: 'job', status: 'failed', stage: 'cleanup', errorCode: 'app_copy_name_conflict',
    })
    render(<AppCopyDialog app={app} open onOpenChange={vi.fn()} />)
    await screen.findByRole('option', { name: 'Team A' })
    fireEvent.change(screen.getByLabelText('apps.copy.team'), { target: { value: 'a' } })
    fireEvent.click(screen.getByRole('checkbox'))
    vi.useFakeTimers()
    try {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'apps.copy.submit' })))
      expect(screen.getByText('apps.copy.status.cleanup_pending')).toBeVisible()
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      expect(screen.getByText('apps.copy.error.conflict')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'apps.copy.open' })).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('shows when current permissions no longer allow reading a pending job', async () => {
    api.listAppCopyTargets.mockReset().mockResolvedValue({ items: [{ id: 'a', name: 'Team A' }], nextCursor: null })
    api.startAppCopy.mockReset().mockResolvedValueOnce({ id: 'job', status: 'running', stage: 'git_ready' })
    api.getAppCopy.mockReset().mockRejectedValueOnce(new CloudApiError(404, 'not_found', '', null))
      .mockResolvedValueOnce({ id: 'job', status: 'succeeded', stage: 'complete', targetAppId: 'target' })
    const dialog = (open: boolean) => <AppCopyDialog app={app} open={open} onOpenChange={vi.fn()} />
    const { rerender } = render(dialog(true))
    await screen.findByRole('option', { name: 'Team A' })
    fireEvent.change(screen.getByLabelText('apps.copy.team'), { target: { value: 'a' } })
    fireEvent.click(screen.getByRole('checkbox'))
    vi.useFakeTimers()
    try {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'apps.copy.submit' })))
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      expect(screen.getByRole('alert')).toHaveTextContent('apps.copy.error.permission')
      rerender(dialog(false))
      rerender(dialog(true))
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      expect(api.getAppCopy).toHaveBeenCalledTimes(2)
      expect(api.getAppCopy).toHaveBeenLastCalledWith('source', 'job')
      expect(api.startAppCopy).toHaveBeenCalledTimes(1)
      expect(screen.getByText('apps.copy.status.succeeded')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'apps.copy.open' })).toBeVisible()
    } finally { vi.useRealTimers() }
  })

})

it('copies a scoped source and shows its pinned branch and serving commits separately', async () => {
  api.listAppCopyTargets.mockReset().mockResolvedValue({ items: [{ id: 'a', name: 'Team A' }], nextCursor: null })
  api.startAppCopy.mockReset().mockResolvedValue({ id: 'job', status: 'succeeded', stage: 'complete',
    source: { appEnvironmentId: 'test', branch: 'qa', sha: '12345678', servingSha: '87654321' } })
  render(<AppCopyDialog app={{ ...app, environmentMode: 'multi', appEnvironmentId: 'test' }} open onOpenChange={vi.fn()} />)
  await screen.findByRole('option', { name: 'Team A' })
  fireEvent.change(screen.getByLabelText('apps.copy.team'), { target: { value: 'a' } })
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button', { name: 'apps.copy.submit' }))
  expect(await screen.findByText(/qa.*12345678/)).toBeTruthy()
  expect(screen.getByText(/87654321/)).toBeTruthy()
  expect(api.startAppCopy.mock.calls[0][0]).toEqual({ appId: app.id, appEnvironmentId: 'test' })
})
