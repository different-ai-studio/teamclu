import { useAppDeployRequestStore } from '@/lib/apps/app-deploy-request-state'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { AppDeployActions } from '../AppDeployActions'
import { AppDeploymentControl } from '../AppDeploymentControl'
import { useAppsStore } from '@/stores/apps-store'
import type { AppRow } from '@/lib/backend/types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))

const openAppPreview = vi.hoisted(() => vi.fn())
vi.mock('@/lib/tabs/app-tabs', () => ({
  openAppPreview: (...args: unknown[]) => openAppPreview(...args),
}))

const requestAgentDeploy = vi.hoisted(() => vi.fn())
const session = vi.hoisted(() => ({ active: 'session-1', send: vi.fn(), ensure: vi.fn() }))
vi.mock('@/lib/apps/app-session', () => ({ ensureAppSession: session.ensure }))
vi.mock('@/lib/apps/app-deploy-prompt', () => ({
  requestAgentDeploy: (...args: unknown[]) => requestAgentDeploy(...args),
}))
vi.mock('@/lib/session/session-send-agent', () => ({
  sendAgentPromptInActiveSession: session.send,
}))
vi.mock('@/stores/session-selection-store', () => ({
  useSessionSelectionStore: Object.assign(() => session.active, { getState: () => ({ activeSessionId: session.active }) }),
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: { getState: () => ({ switchToSession: vi.fn() }) },
}))
const app = (over: Partial<AppRow> = {}): AppRow =>
  ({
    id: 'app-1', environmentMode: 'legacy',
    teamId: 'team-1',
    name: 'Alpha',
    slug: 'alpha',
    type: 'fullstack_tanstack_postgres',
    visibility: 'personal',
    workspaceId: null,
    gitRemoteUrl: null,
    gitAuthKind: null,
    gitCommitSha: null,
    runtime: 'node',
    authMode: 'none',
    authModePendingRedeploy: false,
    oauthClientId: null,
    provisionStatus: 'ready',
    fcStatus: null,
    fcEndpoint: null,
    fcFunctionName: null,
    fcRegion: null,
    publicUrl: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as AppRow

const deployment = vi.hoisted(() => ({ getGitHead: vi.fn(), listAppEnvironments: vi.fn(), getApp: vi.fn(), undeployApp: vi.fn(), refreshApp: vi.fn(), syncApp: vi.fn(), confirmAppCopyDeployment: vi.fn() }))
vi.mock('@/lib/backend/provider', () => ({ getBackend: () => ({ apps: deployment }) }))

beforeEach(() => {
  vi.clearAllMocks()
  deployment.getApp.mockResolvedValue(null)
  deployment.undeployApp.mockResolvedValue(true)
  deployment.refreshApp.mockResolvedValue(undefined)
  requestAgentDeploy.mockResolvedValue('session-1')
  useAppsStore.setState({
    deployingIds: [],
    undeployApp: deployment.undeployApp,
    refreshApp: deployment.refreshApp,
    syncApp: deployment.syncApp,
    confirmAppCopyDeployment: deployment.confirmAppCopyDeployment,
  } as never)
})

describe('AppDeployActions', () => {
  it('requires review before confirming a copied app and does not deploy on confirmation', async () => {
    deployment.getApp.mockResolvedValue(app({ copyDeploymentPending: true, copyPendingMigrationNames: ['002_more.sql'] }))
    render(<AppDeployActions app={app({ copyDeploymentPending: true })} />)
    const deploy = screen.getByTestId('app-deploy-actions-deploy')
    const { begin, finish } = useAppDeployRequestStore.getState()
    act(() => { begin('app-1') })
    expect(deploy).toBeDisabled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    act(() => finish('app-1'))
    await userEvent.click(deploy)
    expect(await screen.findByText('002_more.sql')).toBeVisible()
    expect(screen.getByText('apps.copy.snapshotNote')).toBeVisible()
    expect(deployment.getApp).toHaveBeenCalledWith('app-1')
    const confirm = screen.getByRole('button', { name: 'apps.copy.setupConfirmButton' })
    expect(confirm).toBeDisabled()
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(confirm)
    expect(deployment.confirmAppCopyDeployment).toHaveBeenCalledWith('app-1')
    expect(requestAgentDeploy).not.toHaveBeenCalled()
  })

  it('distinguishes no pending migrations from an unavailable review', async () => {
    deployment.getApp.mockResolvedValueOnce(null)
      .mockResolvedValueOnce(app({ copyDeploymentPending: true, copyPendingMigrationNames: [] }))
    render(<AppDeployActions app={app({ copyDeploymentPending: true })} />)
    await userEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    expect(await screen.findByText('apps.copy.previewUnavailable')).toBeVisible()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'apps.copy.retry' }))
    expect(await screen.findByText('apps.copy.noPendingMigrations')).toBeVisible()
    expect(screen.getByRole('checkbox')).toBeEnabled()
  })

  it('requests a manual review when an admin opens a copy without a data snapshot preview', async () => {
    deployment.getApp.mockResolvedValue(app({ copyDeploymentPending: true, canManageDeployment: true }))
    render(<AppDeployActions app={app({ copyDeploymentPending: true })} />)
    await userEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    expect(await screen.findByText('apps.copy.reviewRepo')).toBeVisible()
    expect(screen.queryByText('apps.copy.noPendingMigrations')).toBeNull()
    expect(screen.getByRole('checkbox')).toBeEnabled()
  })

  it('asks the agent to deploy instead of calling the deploy API', async () => {
    const a = app()
    render(<AppDeployActions app={a} />)
    await userEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    expect(requestAgentDeploy).toHaveBeenCalledWith(a)
  })

  it('shows pending feedback until the shared request ends and keeps other apps enabled', () => {
    const a = app()
    const { begin, finish } = useAppDeployRequestStore.getState()
    render(<>
      <AppDeployActions app={a} />
      <AppDeployActions app={app({ id: 'app-2' })} />
    </>)
    const [first, second] = screen.getAllByTestId('app-deploy-actions-deploy')
    act(() => { begin(a.id) })
    expect(first).toHaveTextContent('部署中…')
    expect(first).toBeDisabled()
    expect(second).toBeEnabled()
    act(() => finish(a.id))
    expect(first).toBeEnabled()
  })

  it('blocks settings redeploy after the panel queues a prompt for the same app', async () => {
    const { requestAgentDeploy: realRequest } = await vi.importActual<
      typeof import('@/lib/apps/app-deploy-prompt')
    >('@/lib/apps/app-deploy-prompt')
    requestAgentDeploy.mockImplementation(realRequest)
    session.ensure.mockResolvedValue('session-1')
    session.send.mockResolvedValue('msg-1')
    const a = app({ id: 'cross-entry-app', fcStatus: 'uninstalled', canManageDeployment: true })
    deployment.getApp.mockResolvedValue(a)
    useAppsStore.setState({ items: [a], appIdBySessionId: { 'session-1': a.id } })
    render(<>
      <AppDeployActions app={a} />
      <AppDeploymentControl app={a} />
    </>)

    const redeploy = await screen.findByRole('button', { name: '重新部署' })
    fireEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    await waitFor(() => {
      expect(session.send).toHaveBeenCalledTimes(1)
      expect(requestAgentDeploy).toHaveReturnedTimes(1)
    })
    await act(async () => { await requestAgentDeploy.mock.results[0].value })
    expect(redeploy).toHaveTextContent('部署中…')
    expect(redeploy).toBeDisabled()
    fireEvent.click(redeploy)
    expect(session.send).toHaveBeenCalledTimes(1)

    act(() => useAppsStore.setState({ items: [{ ...a, fcStatus: 'building' }] }))
    act(() => useAppsStore.setState({ items: [{ ...a, fcStatus: 'deploy_error' }] }))
    expect(redeploy).toBeEnabled()
  })

  it('opens preview in a webview tab when live', async () => {
    render(
      <AppDeployActions
        app={app({ fcStatus: 'live', fcEndpoint: 'https://x.fcapp.run' })}
      />,
    )
    await userEvent.click(screen.getByTestId('app-deploy-actions-preview'))
    expect(openAppPreview).toHaveBeenCalled()
  })

  it('shows a deploy in flight from the server status', () => {
    render(<AppDeployActions app={app({ fcStatus: 'building' })} />)
    expect(screen.getByText('部署中…')).toBeInTheDocument()
    expect(screen.getByTestId('app-deploy-actions-deploy')).toBeDisabled()
  })

  it('does not deploy an app that is not provisioned yet', () => {
    render(<AppDeployActions app={app({ provisionStatus: 'provisioning' })} />)
    expect(screen.getByTestId('app-deploy-actions-deploy')).toBeDisabled()
  })

  it('shows why deploy is blocked', () => {
    render(<AppDeployActions app={app({ authMode: 'third' })} />)
    expect(screen.getByText(/第三方登录尚未支持部署/)).toBeInTheDocument()
    expect(screen.getByTestId('app-deploy-actions-deploy')).toBeDisabled()
  })

  it('lets a live container app deploy again', () => {
    // The row carries `container` only because a deploy wrote it there, so a
    // gate on that field disabled the button on every app that had just
    // deployed successfully — the first deploy passed, no second one could.
    render(
      <AppDeployActions
        app={app({ runtime: 'container', fcStatus: 'live', fcEndpoint: 'https://fc.example' })}
      />,
    )
    expect(screen.getByTestId('app-deploy-actions-deploy')).toBeEnabled()
  })
})

it('requires confirmation for the uninstall and lets cancellation leave the app live', async () => {
  const live = app({ fcStatus: 'live', canManageDeployment: true })
  deployment.getApp.mockResolvedValue(live)
  render(<AppDeployActions app={live} />)
  await userEvent.click(await screen.findByRole('button', { name: '卸载部署' }))
  expect(deployment.undeployApp).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(deployment.undeployApp).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: '卸载部署' }))
  await userEvent.click(screen.getByRole('button', { name: '确认卸载' }))
  expect(deployment.undeployApp).toHaveBeenCalledWith('app-1')
})
it('does not offer a uninstall to a visitor', () => {
  render(<AppDeployActions app={app({ fcStatus: 'live', canManageDeployment: false })} />)
  expect(screen.queryByRole('button', { name: '卸载部署' })).toBeNull()
})

it('blocks uninstall while the server reports a deploy in progress', async () => {
  const building = app({ fcStatus: 'building', canManageDeployment: true })
  deployment.getApp.mockResolvedValue(building)
  render(<AppDeployActions app={building} />)
  expect(await screen.findByRole('button', { name: '卸载部署' })).toBeDisabled()
})

it('loads server management permission before offering uninstall', async () => {
  const live = app({ fcStatus: 'live' })
  deployment.getApp.mockResolvedValue({ ...live, canManageDeployment: true })
  render(<AppDeployActions app={live} />)
  expect(await screen.findByRole('button', { name: '卸载部署' })).toBeEnabled()
})

it('shows one uninstall progress state without an extra action or failure hint', async () => {
  const running = app({ fcStatus: 'uninstalling', canManageDeployment: true })
  deployment.getApp.mockResolvedValue(running)
  render(<AppDeployActions app={running} />)
  expect(await screen.findByRole('status')).toHaveTextContent('卸载中…')
  expect(screen.queryByRole('button', { name: '卸载部署' })).toBeNull()
  expect(screen.getByTestId('app-deploy-actions')).not.toHaveTextContent('第三方登录尚未支持部署')
})

it('shows retry and one cleanup failure state', async () => {
  const failed = app({ fcStatus: 'uninstall_failed', canManageDeployment: true })
  deployment.getApp.mockResolvedValue(failed)
  render(<AppDeployActions app={failed} />)
  expect(await screen.findByRole('button', { name: '重试清理' })).toBeEnabled()
  expect(screen.getByRole('status')).toHaveTextContent('清理未完成')
  expect(screen.getByTestId('app-deploy-actions')).not.toHaveTextContent('第三方登录尚未支持部署')
})

it('closes the old confirmation and previews only the selected server URL', async () => {
  const prod = app({ environmentMode: 'multi', appEnvironmentId: 'prod', canManageDeployment: true, fcStatus: 'live', publicUrl: 'https://prod.invalid' })
  const test = { ...prod, appEnvironmentId: 'test', publicUrl: 'https://test.invalid' }
  deployment.getApp.mockResolvedValue(prod)
  const { rerender } = render(<AppDeployActions app={prod} />)
  fireEvent.click(await screen.findByRole('button', { name: '卸载部署' }))
  expect(screen.getByText('确认卸载')).toBeTruthy()
  deployment.getApp.mockResolvedValue(test)
  rerender(<AppDeployActions app={test} />)
  expect(screen.queryByText('确认卸载')).toBeNull()
  expect(screen.getByTestId('app-deploy-actions-deploy')).toHaveTextContent(/^发布$/)
  fireEvent.click(screen.getByTestId('app-deploy-actions-preview'))
  expect(openAppPreview).toHaveBeenCalledWith(test)
  expect(deployment.syncApp).not.toHaveBeenCalled()
  expect(deployment.getApp).toHaveBeenLastCalledWith(test.id, { appEnvironmentId: 'test' })
})

it('never shows another environment’s pending request', () => {
  const { begin, finish } = useAppDeployRequestStore.getState()
  const scoped = app({ environmentMode: 'multi', appEnvironmentId: 'test' })
  render(<AppDeployActions app={scoped} />)
  act(() => { begin(scoped.id) })
  expect(screen.getByTestId('app-deploy-actions-deploy')).not.toHaveTextContent('部署中…')
  act(() => finish(scoped.id))
})

describe('environment confirmation', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const appEnvironmentId = '22222222-2222-4222-8222-222222222222'
  const row = app({ id, environmentMode: 'multi', appEnvironmentId, canManageDeployment: false, canDeploy: true, publicUrl: 'https://test.invalid' })
  const pin = { appId: id, appEnvironmentId, branch: 'feature', repositoryId: 'github:42', bindingRevision: '10',
    commitSha: 'b'.repeat(40), treeSha: 'c'.repeat(40) }
  beforeEach(() => {
    session.active = 'session-1'
    deployment.getApp.mockResolvedValue(row)
    deployment.listAppEnvironments.mockResolvedValue({ items: [{ ...pin, name: 'Test', lifecycle: 'active' }], defaultEnvironmentId: appEnvironmentId })
    deployment.getGitHead.mockResolvedValue({ sourcePin: pin, branch: pin.branch, sha: pin.commitSha })
  })
  it.each(['environment', 'session', 'cancel'])('dismisses the pin without sending on %s', async reason => {
    const { rerender } = render(<AppDeployActions app={row} />)
    fireEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog).toHaveTextContent('feature'))
    expect(dialog).toHaveTextContent('Test')
    expect(dialog).toHaveTextContent('bbbbbbb')
    expect(dialog).toHaveTextContent('https://test.invalid')
    expect(dialog).toHaveTextContent('正式')
    if (reason === 'cancel') fireEvent.click(screen.getByRole('button', { name: '取消' }))
    else {
      if (reason === 'session') session.active = 'session-2'
      rerender(<AppDeployActions app={reason === 'session' ? row : { ...row, appEnvironmentId: 'prod' }} />)
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(requestAgentDeploy).not.toHaveBeenCalled()
  })
  it('allows another confirmation after a scoped build expires but keeps an uncertain write blocked', async () => {
    const stale = { ...row, fcStatus: 'deploy_error' as const, deployProgress: {
      phase: 'failed' as const, attemptId: 'old', approval: 'unknown' as const, startedAt: null,
      lastPublishedAt: null, lastPublishedRevision: null,
    } }
    deployment.getApp.mockResolvedValue(stale)
    const { rerender } = render(<AppDeployActions app={{ ...row, fcStatus: 'deploying' }} />)
    expect(screen.getByTestId('app-deploy-actions-deploy')).toBeDisabled()
    rerender(<AppDeployActions app={stale} />)
    fireEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    expect(await screen.findByTestId('environment-deploy-confirm')).toBeEnabled()
  })
  it('lets only an admin confirm scoped Copy setup, then waits for fresh deployment rights', async () => {
    const pending = { ...row, canDeploy: false, copyDeploymentPending: true, canManageDeployment: true, copyPendingMigrationNames: [] }
    deployment.getApp.mockResolvedValue(pending)
    const { rerender } = render(<AppDeployActions app={{ ...pending, canManageDeployment: false }} />)
    const button = screen.getByTestId('app-deploy-actions-deploy')
    expect(button).toBeDisabled()
    rerender(<AppDeployActions app={pending} />)
    expect(button).toBeEnabled()
    await userEvent.click(button)
    await screen.findByText('apps.copy.noPendingMigrations')
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(screen.getByRole('button', { name: 'apps.copy.setupConfirmButton' }))
    expect(deployment.confirmAppCopyDeployment).toHaveBeenCalledWith({ appId: id, appEnvironmentId })
    expect(requestAgentDeploy).not.toHaveBeenCalled()
    rerender(<AppDeployActions app={{ ...pending, copyDeploymentPending: false }} />)
    expect(button).toBeDisabled()
    rerender(<AppDeployActions app={row} />)
    expect(button).toBeEnabled()
  })
  it('disables direct publication for protected targets even for an administrator', () => {
    render(<AppDeployActions app={{ ...row, canManageDeployment: true, canDeploy: false }} />)
    expect(screen.getByTestId('app-deploy-actions-deploy')).toBeDisabled()
  })
  it('only hands off the pin after confirmation', async () => {
    render(<AppDeployActions app={row} />)
    fireEvent.click(screen.getByTestId('app-deploy-actions-deploy'))
    fireEvent.click(await screen.findByTestId('environment-deploy-confirm'))
    expect(requestAgentDeploy).toHaveBeenCalledWith(row, expect.objectContaining({ ...pin, sessionId: 'session-1' }))
  })
})
