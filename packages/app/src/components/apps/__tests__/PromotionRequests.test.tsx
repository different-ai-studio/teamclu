import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PromotionRequests } from '../PromotionRequests'

const apps = vi.hoisted(() => ({
  listEnvironmentRequests: vi.fn(), submitEnvironmentRequest: vi.fn(), decideEnvironmentRequest: vi.fn(),
  setEnvironmentPolicy: vi.fn(), listAppAccess: vi.fn(), listEnvironmentDeployments: vi.fn(),
}))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const target = { appId: 'app', appEnvironmentId: 'prod' }
const environments = ['Prod', 'Test', 'Dev'].map(name => ({
  appEnvironmentId: name.toLowerCase(), name, code: name, lifecycle: 'active', branch: 'main', bindingRevision: '1',
}))
const policy = { mode: 'approval_required', revision: 3, sourceEnvironmentIds: ['test'], protected: true }
const item = {
  ...target, id: 'one', actorId: 'alice', kind: 'promotion', state: 'pending', markdown: 'Verified build',
  createdAt: '2026-10-10T09:00:00Z', sourceEnvironmentId: 'test', releaseId: 'pinned',
  forgeProof: { requestId: 'one', state: 'open', prNumber: 14, sourceSha: 'deadbeef', targetSha: 'mainbase' },
  snapshot: { policyRevision: 3, commitSha: 'deadbeef', artifactDigest: 'digest', targetDeploymentId: 'baseline', bindingRevision: '1' },
}
const page = { viewerActorId: 'bob', policy, items: [item], canApprove: true, canExecute: false, submitSourceEnvironmentIds: ['test'], canEditPolicy: false }
const key = (name: string) => 'apps.requests.' + name
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: key(name) }))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(key(name)), { target: { value } })
const show = () => render(<PromotionRequests target={target} environments={environments} />)

beforeEach(() => {
  vi.resetAllMocks()
  apps.listEnvironmentRequests.mockResolvedValue(page)
})
afterEach(cleanup)

it('reviews only pinned evidence and refreshes approval as ready, without execution', async () => {
  apps.listEnvironmentRequests.mockResolvedValueOnce(page).mockResolvedValue({ ...page, items: [{ ...item, state: 'ready' }] })
  show()
  expect(await screen.findByText('Verified build')).toBeVisible()
  expect(screen.getByText('deadbeef')).toBeVisible()
  expect(screen.queryByText(key('policy'))).toBeNull()
  change('reason', 'OK')
  await click('approve')
  expect(apps.decideEnvironmentRequest).toHaveBeenCalledWith(target, 'one', { decision: 'approve', reason: 'OK' })
  expect(await screen.findByText(key('ready'))).toBeVisible()
  expect(screen.queryByText(key('released'))).toBeNull()
  expect(apps.listEnvironmentDeployments).not.toHaveBeenCalled()
})

it('only permits withdrawal of own pending request, even for an approver', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [{ ...item, actorId: 'bob' }] })
  show()
  await click('cancel')
  expect(screen.queryByText(key('approve'))).toBeNull()
  expect(apps.decideEnvironmentRequest).toHaveBeenCalledWith(target, 'one', { decision: 'cancel', reason: '' })
})

it('pins the serving release on an allowed source and retries an uncertain response with the same key', async () => {
  apps.listEnvironmentDeployments.mockResolvedValue({ servingAttempt: {
    appEnvironmentId: 'test', serving: true, status: 'succeeded', releaseId: 'live', gitCommitSha: 'abc123',
  }, items: [{ releaseId: 'latest' }] })
  apps.submitEnvironmentRequest.mockRejectedValueOnce(new Error('private'))
  show()
  await click('new')
  expect(screen.queryByRole('option', { name: 'Dev' })).toBeNull()
  change('source', 'test')
  expect(await screen.findByText(/abc123/)).toBeVisible()
  change('markdown', 'verified')
  await click('submit')
  expect(await screen.findByRole('alert')).not.toHaveTextContent('private')
  await click('submit')
  expect(apps.submitEnvironmentRequest).toHaveBeenCalledWith(target, {
    kind: 'promotion', sourceEnvironmentId: 'test', releaseId: 'live', markdown: 'verified', idempotencyKey: expect.any(String),
  })
  expect(apps.submitEnvironmentRequest.mock.calls[0]).toEqual(apps.submitEnvironmentRequest.mock.calls[1])
  await waitFor(() => expect(apps.listEnvironmentRequests).toHaveBeenCalledTimes(2))
})

it('does not fall back to history when no version is serving', async () => {
  apps.listEnvironmentDeployments.mockResolvedValue({ servingAttempt: null, items: [{ releaseId: 'old' }] })
  show()
  await click('new')
  change('source', 'test')
  expect(await screen.findByText(key('noRelease'))).toBeVisible()
  change('markdown', 'verified')
  expect(screen.getByText(key('submit'))).toBeDisabled()
})

it('edits policy with a revision guard and no separate approval list', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, canEditPolicy: true })
  show()
  await click('policy')
  expect(apps.listAppAccess).not.toHaveBeenCalled()
  expect(screen.getByText(key('approvers'))).toBeVisible()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Dev' }))
  await click('save')
  expect(apps.setEnvironmentPolicy).toHaveBeenCalledWith(target, {
    expectedRevision: 3, mode: 'approval_required', sourceEnvironmentIds: ['test', 'dev'],
  })
})

it('blocks approval while forge evidence is absent but still permits rejection', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [{ ...item, forgeProof: null }] })
  show()
  expect(await screen.findByText(key('approve'))).toBeDisabled()
  change('reason', 'missing evidence')
  await click('reject')
  expect(apps.decideEnvironmentRequest).toHaveBeenCalledWith(target, 'one', { decision: 'reject', reason: 'missing evidence' })
})

it('allows a source writer to submit from another environment on default direct policy', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, policy: {
    mode: 'direct', revision: 0, protected: false, sourceEnvironmentIds: [],
  } })
  render(<PromotionRequests target={target} environments={environments} />)
  await click('new')
  expect(screen.getByRole('option', { name: 'Test' })).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Prod' })).toBeNull()
})

it('allows a submitter to cancel an unapproved ready request, not an approved one', async () => {
  const ready = { ...item, actorId: 'bob', state: 'ready' }
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [
    { ...ready, decision: null }, { ...ready, id: 'two', decision: 'approve' },
  ] })
  show()
  await click('cancel')
  expect(apps.decideEnvironmentRequest).toHaveBeenCalledWith(target, 'one', { decision: 'cancel', reason: '' })
})

it('blocks approval when the target policy changed after submission', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [
    { ...item, snapshot: { ...item.snapshot, policyRevision: 2 } },
  ] })
  show()
  expect(await screen.findByText(key('approve'))).toBeDisabled()
  expect(screen.getByText(key('changed'))).toBeVisible()
})

it('preserves the original decision and reason for a failed PR cleanup retry', async () => {
  const decided = { ...item, state: 'rejected', decision: 'reject', decidedBy: 'bob', reason: 'needs checks' }
  apps.listEnvironmentRequests.mockResolvedValueOnce(page).mockResolvedValue({ ...page, items: [decided] })
  apps.decideEnvironmentRequest.mockResolvedValueOnce({ prCleanupPending: true }).mockResolvedValue({})
  show()
  await screen.findByText('Verified build')
  change('reason', 'needs checks')
  await click('reject')
  expect(await screen.findByText(key('cleanupPending'))).toBeVisible()
  expect(screen.queryByText(key('approve'))).toBeNull()
  await click('retryCleanup')
  expect(apps.decideEnvironmentRequest.mock.calls[1]).toEqual([target, 'one', { decision: 'reject', reason: 'needs checks' }])
  await waitFor(() => expect(screen.queryByText(key('cleanupPending'))).toBeNull())
})

it('only the original decision maker may retry closing a PR', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [
    { ...item, state: 'cancelled', decision: 'cancel', decidedBy: 'alice', reason: '' },
  ] })
  show()
  await screen.findByText('Verified build')
  expect(screen.queryByText(key('retryCleanup'))).toBeNull()
})

it('retries withdrawal after cancellation raced with attaching PR evidence', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [
    { ...item, actorId: 'bob', state: 'cancelled', decision: 'cancel', decidedBy: 'bob', reason: '', targetSha: 'pinned', forgeProof: null },
  ] })
  show()
  await click('retryCleanup')
  expect(apps.decideEnvironmentRequest).toHaveBeenCalledWith(target, 'one', { decision: 'cancel', reason: '' })
})

it('does not infer approval or submission from visible sources or a legacy approver list', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, canApprove: false, submitSourceEnvironmentIds: [],
    policy: { ...policy, approverIds: ['bob'] } })
  show()
  await screen.findByText('Verified build')
  for (const action of ['new', 'approve', 'reject']) expect(screen.queryByText(key(action))).toBeNull()
})

it('requires explicit acknowledgment to remove a versioned protection policy', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, canEditPolicy: true, items: [] })
  show()
  await click('policy')
  const direct = screen.getByRole('option', { name: key('direct') })
  expect(direct).toBeEnabled()
  change('mode', 'direct')
  const save = screen.getByRole('button', { name: key('save') })
  expect(save).toBeDisabled()
  fireEvent.click(screen.getByLabelText(key('confirmDirect')))
  expect(save).toBeEnabled()
  change('mode', 'promotion_only')
  change('mode', 'direct')
  expect(save).toBeDisabled()
  fireEvent.click(screen.getByLabelText(key('confirmDirect')))
  fireEvent.click(save)
  expect(apps.setEnvironmentPolicy).toHaveBeenCalledWith(target, {
    expectedRevision: 3, mode: 'direct', sourceEnvironmentIds: ['test'],
  })
})

it('keeps unversioned protection locked', async () => {
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, canEditPolicy: true, policy: { ...policy, revision: 0 } })
  show()
  await screen.findByText(key('protected'))
  expect(screen.queryByText(key('policy'))).toBeNull()
})

it.each(['finish', 'stop', 'limit'])('polls a running request until %s', async mode => {
  vi.useFakeTimers()
  try {
    apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [{ ...item, state: 'running' }] })
    const onReleased = vi.fn()
    const view = render(<PromotionRequests target={target} environments={environments} onReleased={onReleased} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText(key('running'))).toBeVisible()
    if (mode === 'stop') view.unmount()
    if (mode === 'finish') apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [{ ...item, state: 'released' }] })
    await act(async () => { await vi.advanceTimersByTimeAsync(600000) })
    expect(apps.listEnvironmentRequests).toHaveBeenCalledTimes(mode === 'stop' ? 1 : mode === 'finish' ? 2 : 61)
    expect(onReleased).toHaveBeenCalledTimes(mode === 'finish' ? 1 : 0)
    if (mode === 'finish') expect(screen.getByText(key('released'))).toBeVisible()
    if (mode === 'limit') expect(screen.getByText(key('progressPaused'))).toBeVisible()
  } finally { vi.useRealTimers() }
})

it('refreshes only once when ready goes straight to released, ignoring older releases', async () => {
  const onReleased = vi.fn()
  const old = { ...item, id: 'old', state: 'released' }
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [old, { ...item, state: 'ready' }] })
  render(<PromotionRequests target={target} environments={environments} onReleased={onReleased} />)
  await screen.findByText(key('ready'))
  expect(onReleased).not.toHaveBeenCalled()
  apps.listEnvironmentRequests.mockResolvedValue({ ...page, items: [old, { ...item, state: 'released' }] })
  fireEvent.click(screen.getByText('apps.environments.refresh'))
  await waitFor(() => expect(onReleased).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByText('apps.environments.refresh'))
  await screen.findAllByText(key('released'))
  expect(onReleased).toHaveBeenCalledTimes(1)
})
