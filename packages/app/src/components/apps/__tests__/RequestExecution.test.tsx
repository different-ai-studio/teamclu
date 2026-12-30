import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EnvironmentRequest, EnvironmentRequestPage } from '@/lib/backend/types'
import { RequestExecution } from '../RequestExecution'

const mocks = vi.hoisted(() => ({
  models: vi.fn(), agents: vi.fn(), shell: vi.fn(), start: vi.fn(), bind: vi.fn(), revoke: vi.fn(), send: vi.fn(), page: vi.fn(),
}))
vi.mock('@/lib/agent/device-default-models', () => ({ loadDeviceModelOptions: mocks.models }))
vi.mock('@/components/model/ModelPickerCommand', () => ({
  ModelPickerCommand: ({ models, onSelect }: { models: { id: string }[]; onSelect: (id: string) => void }) =>
    models.map(m => <button key={m.id} onClick={() => onSelect(m.id)}>{m.id}</button>),
}))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({
  actors: { listConnectedAgents: mocks.agents }, apps: { listEnvironmentRequests: mocks.page },
  messages: { insertOutgoingMessage: mocks.send },
}) }))
vi.mock('@/lib/apps/app-session', () => ({ createPromotionShell: mocks.shell }))
vi.mock('@/lib/apps/promotion-session', () => ({ bindPromotionSession: mocks.bind, revokePromotionSession: mocks.revoke }))
vi.mock('@/lib/daemon/teamclu-rpc', () => ({ runtimeStart: mocks.start }))
vi.mock('@/lib/daemon/daemon-agent-admin', () => ({ getLocalDaemonActorId: async () => 'bot' }))
vi.mock('@/lib/admin/support-session', () => ({ isInSupportSession: () => false }))
vi.mock('@/lib/auth/session-store', () => ({ getSession: () => ({ user: { id: 'human' } }) }))
vi.mock('@/stores/current-team', () => ({ useCurrentTeamStore: { getState: () => ({ team: { id: 'team' } }) } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => 'team', isTauri: () => true }))
vi.mock('@/lib/utils', async importOriginal => ({ ...await importOriginal<object>(), isTauri: () => true }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const target = { appId: 'app', appEnvironmentId: 'prod' }
const item = {
  ...target, id: 'one', actorId: 'alice', kind: 'promotion', state: 'ready', markdown: 'untrusted',
  releaseId: 'release', decision: 'approve', decidedBy: 'bob', expiresAt: new Date(Date.now() + 600000).toISOString(),
  snapshot: { policyRevision: 3, bindingRevision: '1' },
} as EnvironmentRequest
const page = {
  viewerActorId: 'bob', canApprove: true, canExecute: false, policy: { mode: 'approval_required', revision: 3, }, items: [item],
} as EnvironmentRequestPage
const bot = { id: 'bot', agent_types: ['pi'], team_id: 'team', permission_level: 'prompt', display_name: 'Local' }
function show(request = item, viewer = page) {
  return render(<RequestExecution target={target} item={request} page={viewer} />)
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.models.mockResolvedValue({ options: [
    { backend: 'pi', id: 'vendor/available', displayName: 'Available' },
    { backend: 'other', id: 'other/unrelated', displayName: 'Other' },
  ] })
  mocks.agents.mockResolvedValue([bot])
  mocks.page.mockResolvedValue(page)
  mocks.shell.mockResolvedValue({ sessionId: 'session', workspaceId: 'workspace', path: '/app' })
  mocks.start.mockResolvedValue({ accepted: true })
  mocks.bind.mockResolvedValue({ executionId: 'receipt', expiresAt: Date.now() + 60000 })
})
afterEach(cleanup)

async function dispatch() {
  const selector = await screen.findByRole('combobox')
  expect(screen.getByRole('button', { name: 'apps.requests.dispatch' })).toBeDisabled()
  fireEvent.change(selector, { target: { value: 'bot' } })
  expect(screen.getByRole('button', { name: 'apps.requests.dispatch' })).toBeDisabled()
  fireEvent.click(await screen.findByText('apps.requests.selectModel'))
  expect(screen.queryByText('other/unrelated')).toBeNull()
  fireEvent.click(await screen.findByText('vendor/available'))
  fireEvent.click(screen.getByRole('button', { name: 'apps.requests.dispatch' }))
}

it('starts empty Pi, binds the selected session, then posts a fixed instruction', async () => {
  show()
  await dispatch()
  await screen.findByText('apps.requests.dispatched')
  expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session', initialPrompt: '', modelId: 'vendor/available', targetActorId: 'bot' }))
  expect(mocks.start.mock.calls[0]?.[0]).not.toHaveProperty('permissionMode')
  expect(mocks.bind).toHaveBeenCalledWith(expect.objectContaining({ ...target, purpose: 'execute', requestId: 'one', sessionId: 'session', agentId: 'bot' }))
  expect(mocks.start).toHaveBeenCalledBefore(mocks.bind)
  expect(mocks.bind).toHaveBeenCalledBefore(mocks.send)
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ model: 'vendor/available', metadata: { mention_actor_ids: ['bot'] }, sessionId: 'session',
    content: expect.stringContaining('amuxd app promotion execute') })
  expect(JSON.stringify(mocks.send.mock.calls)).not.toMatch(/untrusted|receipt/)
})

it.each([{ permission_level: 'view' }, { id: 'remote' }, { team_id: 'elsewhere' }, { agent_types: ['other'] }])(
  'excludes unsafe candidates %o', async override => {
    mocks.agents.mockResolvedValue([{ ...bot, ...override }])
    show()
    await screen.findByText('apps.requests.noLocalPi')
    expect(screen.queryByRole('combobox')).toBeNull()
  },
)

it.each([{ state: 'pending' }, { decidedBy: 'other' }, { expiresAt: '2020-01-01' }, { appId: 'other' }])(
  'hides dispatch for %o', override => {
    show({ ...item, ...override } as EnvironmentRequest)
    expect(mocks.agents).not.toHaveBeenCalled()
  },
)

it('requires target Write or Admin for approval-free requests', async () => {
  const viewer = { ...page, policy: { ...page.policy, mode: 'promotion_only' as const } }
  const request = { ...item, decision: null, decidedBy: null, expiresAt: null }
  show(request, viewer).unmount()
  expect(mocks.agents).not.toHaveBeenCalled()
  show(request, { ...viewer, canApprove: false, canExecute: true })
  await screen.findByRole('combobox')
})

it.each(['start', 'bind', 'send'] as const)('reports %s failures without leaking errors', async stage => {
  mocks[stage].mockRejectedValue(new Error('secret'))
  show()
  await dispatch()
  expect(await screen.findByRole('alert')).not.toHaveTextContent('secret')
  expect(mocks.send).toHaveBeenCalledTimes(stage === 'send' ? 1 : 0)
  expect(mocks.revoke).toHaveBeenCalledTimes(stage === 'send' ? 1 : 0)
})

it('refuses a former approver after loss of target Admin', () => {
  show(item, { ...page, canApprove: false, canExecute: true })
  expect(mocks.agents).not.toHaveBeenCalled()
})

it('stops if access was withdrawn between selection and dispatch', async () => {
  mocks.agents.mockResolvedValueOnce([bot]).mockResolvedValue([])
  show()
  await dispatch()
  await screen.findByRole('alert')
  expect(mocks.shell).not.toHaveBeenCalled()
})

it('does not send on expired authorization and reports an unconfirmed revocation', async () => {
  mocks.bind.mockResolvedValue({ executionId: 'expired', expiresAt: 1 })
  mocks.revoke.mockRejectedValue(new Error('secret'))
  show()
  await dispatch()
  expect(await screen.findByRole('alert')).toHaveTextContent('apps.requests.revokeFailed')
  expect(mocks.send).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'apps.requests.dispatch' })).toBeDisabled()
})

it('refreshes progress on the first status transition', async () => {
  const refresh = vi.fn()
  mocks.page.mockResolvedValue({ ...page, items: [{ ...item, state: 'running' }] })
  render(<RequestExecution item={item} page={page} target={target} refresh={refresh} />)
  await dispatch()
  await screen.findByText('apps.requests.dispatched')
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce(), { timeout: 2000 })
})

it('keeps dispatch disabled when the model catalog fails and allows reloading it', async () => {
  mocks.models.mockRejectedValueOnce(new Error('secret'))
  show()
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'bot' } })
  fireEvent.click(await screen.findByText('apps.requests.retryModels'))
  await screen.findByText('apps.requests.selectModel')
  expect(screen.getByRole('button', { name: 'apps.requests.dispatch' })).toBeDisabled()
  expect(mocks.start).not.toHaveBeenCalled()
})
