import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import en from '@/locales/en.json'
import zh from '@/locales/zh-CN.json'
import { AppInternalApiTab } from '../AppInternalApiTab'

const api = vi.hoisted(() => ({
  originStatus: vi.fn(),
  resetOrigin: vi.fn(),
  recheckOrigin: vi.fn(),
  entryEvidence: vi.fn(),
  catalog: vi.fn(),
  detail: vi.fn(),
  confirmations: vi.fn(),
  confirmation: vi.fn(),
  review: vi.fn(),
  validate: vi.fn(),
  draft: vi.fn(),
  diff: vi.fn(),
  publish: vi.fn(),
  preview: vi.fn(),
  grant: vi.fn(),
  access: vi.fn(),
  diagnose: vi.fn(),
  requests: vi.fn(),
  decision: vi.fn(),
}))
const getApp = vi.hoisted(() => vi.fn())
const listAppEnvironments = vi.hoisted(() => vi.fn())
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps: { internalApi: api, getApp, listAppEnvironments } }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const operation = {
  id: 'op',
  appId: 'provider',
  appName: 'Payments',
  method: 'GET',
  path: '/internal/api/v1/orders',
  version: 1,
  summary: '<script>unsafe</script>',
}
const proposal = {
  id: 'suggestion',
  teamId: 'team',
  appId: 'provider',
  action: 'grant',
  digest: 'digest',
  agentUserId: 'agent',
  reviewerUserId: 'human',
  status: 'pending',
  expiresAt: '2099-01-01T00:00:00Z',
  input: { callerAppId: 'caller' },
  preview: {
    targetAppId: 'provider',
    callerAppId: 'caller',
    operations: [{ ...operation, operationId: 'op', callerAppIds: [] }],
  },
}
const button = (key: string) => screen.findByRole('button', { name: 'internalApi.' + key })

describe('internal API workspace', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    api.catalog.mockResolvedValue({ items: [operation] })
    api.detail.mockResolvedValue(operation)
    getApp.mockResolvedValue({ id: 'provider', teamId: 'team', name: 'Payments', canManageDeployment: false })
    api.confirmations.mockResolvedValue({ items: [proposal] })
    api.confirmation.mockResolvedValue(proposal)
  })

  const admin = { id: 'provider', teamId: 'team', canManageDeployment: true }
  const target = { targetAppId: 'provider', targetAppEnvironmentId: 'test' }
  const failed = {
    status: 'failed', revision: 3, deploymentId: 'a6726823-7d21-494c-af79-bf478a410842', failure: 'missing',
    checkedAt: '2026-10-12T10:11:12Z',
  }
  async function selectOrigin(allowed = true) {
    listAppEnvironments.mockResolvedValue({ items: ['test', 'prod'].map(appEnvironmentId => ({
      appEnvironmentId, name: appEnvironmentId, lifecycle: 'active', frozen: false,
    })) })
    getApp.mockImplementation(async (_, { appEnvironmentId }) => ({
      ...admin, appEnvironmentId, canManageDeployment: !!appEnvironmentId && allowed,
    }))
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('origin'))
    const picker = await screen.findByLabelText('internalApi.targetEnvironment')
    expect(api.originStatus).not.toHaveBeenCalled()
    fireEvent.change(picker, { target: { value: 'test' } })
    return picker
  }
  it('keeps origin metadata and registration private to the selected environment admin', async () => {
    await selectOrigin(false)
    await screen.findByText('internalApi.environmentAdminRequired')
    expect(api.originStatus).not.toHaveBeenCalled()
    expect(screen.queryByText('internalApi.resetOrigin')).toBeNull()
    expect(screen.queryByLabelText('internalApi.content')).toBeNull()
    fireEvent.click(await button('catalog'))
    expect(await screen.findByText(operation.summary)).toBeInTheDocument()
  })
  it('opens the selected environment publication only and never offers a sibling grant', async () => {
    const test = { ...operation, appEnvironmentId: 'test' }
    const prod = { ...operation, appEnvironmentId: 'prod' }
    api.catalog.mockResolvedValue({ items: [test, prod] })
    api.detail.mockResolvedValueOnce(prod).mockResolvedValueOnce(test)
    listAppEnvironments.mockResolvedValue({ items: ['test', 'prod'].map(appEnvironmentId => ({
      appEnvironmentId, name: appEnvironmentId, lifecycle: 'active',
    })) })
    render(<AppInternalApiTab teamId="team" userId="human" />)
    fireEvent.click(await screen.findByRole('button', { name: /prod/ }))
    await button('environmentAccess')
    expect(api.detail).toHaveBeenCalledWith('team', 'op', 'prod')
    fireEvent.click(await button('environmentAccess'))
    await screen.findByRole('option', { name: /prod/ })
    expect(screen.queryByRole('option', { name: /test/ })).toBeNull()
    fireEvent.click(await button('back'))
    fireEvent.click(await screen.findByRole('button', { name: /prod/ }))
    await screen.findByText('internalApi.readError')
    expect(screen.queryByText('internalApi.environmentAccess')).toBeNull()
  })
  it('preserves the selected environment and draft on a rejected documentation correction', async () => {
    api.originStatus.mockResolvedValue(failed)
    api.validate.mockResolvedValue({ version: 3 })
    api.draft.mockResolvedValue({ documentId: 'doc' })
    api.diff.mockResolvedValue({ documentId: 'doc', baseVersion: 3, version: 4, digest: 'digest',
      changes: [{ ...operation, change: 'documentation', affectedCallerCount: 0 }] })
    api.publish.mockRejectedValue({ status: 409, message: 'private-value' })
    await selectOrigin()
    fireEvent.change(await screen.findByLabelText('internalApi.content'), { target: { value: 'correction' } })
    fireEvent.click(await button('draft'))
    await screen.findByText('internalApi.origin_failed')
    for (const key of ['policy', 'notes']) fireEvent.change(await screen.findByLabelText('internalApi.' + key), { target: { value: 'ok' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(await button('publish'))
    await screen.findByText('internalApi.changeRejected')
    expect(screen.getByLabelText('internalApi.targetEnvironment')).toHaveValue('test')
    expect(screen.getByLabelText('internalApi.content')).toHaveValue('correction')
    expect(screen.getByLabelText('internalApi.notes')).toHaveValue('ok')
    expect(screen.getByText(/digest/)).toBeInTheDocument()
    expect(screen.queryByText(/private-value/)).toBeNull()
  })
  it.each([0, 3])('requires acceptance for a first registration or addition at base %i and retains the diff', async baseVersion => {
    api.originStatus.mockResolvedValueOnce({
      status: 'unconfigured', revision: null, deploymentId: null, checkedAt: null, failure: null,
    }).mockResolvedValue({ status: 'pending_deployment', revision: 1, deploymentId: null, checkedAt: null, failure: null })
    api.validate.mockResolvedValue({ version: baseVersion })
    api.draft.mockResolvedValue({ documentId: 'doc' })
    api.diff.mockResolvedValue({ documentId: 'doc', version: baseVersion + 1, baseVersion, digest: 'digest',
      changes: baseVersion ? [{ ...operation, change: 'added', affectedCallerCount: 0 }] : [] })
    await selectOrigin()
    await screen.findByText('internalApi.origin_unconfigured')
    expect(screen.queryByText('internalApi.resetOrigin')).toBeNull()
    fireEvent.change(screen.getByLabelText('internalApi.content'), { target: { value: 'spec' } })
    fireEvent.click(await button('draft'))
    await screen.findByText('internalApi.origin_pending_deployment')
    expect(api.validate).toHaveBeenCalledWith('provider', 'spec', 'test')
    expect(api.draft).toHaveBeenCalledWith('provider', 'spec', baseVersion, 'test')
    expect(api.diff).toHaveBeenCalledWith('provider', 'doc', 'test')
    expect(await button('publish')).toBeDisabled()
    expect(screen.queryByText('internalApi.recheckOrigin')).toBeNull()
    for (const key of ['policy', 'notes']) fireEvent.change(screen.getByLabelText('internalApi.' + key), { target: { value: 'ok' } })
    fireEvent.click(screen.getByRole('checkbox'))
    expect(await button('publish')).toBeDisabled()
    api.originStatus.mockResolvedValue({ ...failed, status: 'passed', failure: null })
    fireEvent.click(await button('refreshOrigin'))
    await screen.findByText('internalApi.origin_passed')
    fireEvent.click(await button('publish'))
    expect(api.publish).toHaveBeenCalledWith('provider', 'doc', expect.objectContaining({ appEnvironmentId: 'test' }))
  })
  it('redacts evidence, confirms reset for the displayed revision and rechecks the selected target', async () => {
    api.originStatus.mockResolvedValue({ ...failed, secret: 'private-value' })
    const picker = await selectOrigin()
    await screen.findByText('internalApi.origin_missing')
    expect(screen.queryByText(/private-value/)).toBeNull()
    expect(screen.getByText(failed.deploymentId)).toBeInTheDocument()
    expect(screen.getByText('internalApi.originRevision').parentElement).toHaveTextContent('3')
    expect(api.originStatus).toHaveBeenCalledWith(target)
    expect(screen.getByText('internalApi.originRisk')).toBeInTheDocument()
    api.recheckOrigin.mockResolvedValue({ ...failed, status: 'pending', failure: null })
    fireEvent.click(await button('recheckOrigin'))
    await screen.findByText('internalApi.origin_pending')
    expect(api.recheckOrigin).toHaveBeenCalledWith(target)
    fireEvent.click(await button('resetOrigin'))
    expect(api.resetOrigin).not.toHaveBeenCalled()
    expect(screen.getByText('internalApi.originImpact')).toBeInTheDocument()
    fireEvent.change(picker, { target: { value: 'prod' } })
    await screen.findByText('internalApi.origin_failed')
    api.resetOrigin.mockResolvedValue({ revision: 4 })
    api.originStatus.mockResolvedValueOnce({ ...failed, revision: 4, deploymentId: null, status: 'pending_deployment', failure: null })
    fireEvent.click(await button('resetOrigin'))
    expect(api.resetOrigin).not.toHaveBeenCalled()
    fireEvent.click(await button('confirminternalApi.resetOrigin'))
    expect(api.resetOrigin).toHaveBeenCalledWith({ ...target, targetAppEnvironmentId: 'prod' }, 3)
    await screen.findByText('internalApi.origin_pending_deployment')
    expect(screen.queryByText(failed.deploymentId)).toBeNull()
    expect(screen.getByText('internalApi.originRevision').parentElement).toHaveTextContent('4')
  })
  it('discards late checks after switching environments and requires fresh confirmation after conflicts', async () => {
    let finish!: (value: unknown) => void
    api.originStatus.mockResolvedValue({ ...failed, status: 'unknown', failure: 'unavailable' })
    api.recheckOrigin.mockReturnValue(new Promise(resolve => { finish = resolve }))
    api.resetOrigin.mockRejectedValue({ status: 409, message: 'private-value' })
    const picker = await selectOrigin()
    fireEvent.click(await button('recheckOrigin'))
    fireEvent.change(picker, { target: { value: 'prod' } })
    await screen.findByText('internalApi.origin_unknown')
    await act(async () => finish({ ...failed, status: 'passed', failure: null }))
    expect(screen.queryByText('internalApi.origin_passed')).toBeNull()
    fireEvent.click(await button('resetOrigin'))
    fireEvent.click(await button('confirminternalApi.resetOrigin'))
    await screen.findByText('internalApi.changeRejected')
    expect(await button('resetOrigin')).toBeEnabled()
    expect(screen.queryByText(/private-value/)).toBeNull()
    expect(api.resetOrigin).toHaveBeenCalledTimes(1)
  })
  it('does not expose malformed status fields or raw errors', async () => {
    api.originStatus.mockResolvedValueOnce({ ...failed, failure: 'private-value' }).mockRejectedValue(new Error('private-value'))
    await selectOrigin()
    await screen.findByText('internalApi.environmentCheckFailed')
    fireEvent.click(await button('refreshOrigin'))
    await screen.findByText('internalApi.environmentCheckFailed')
    expect(screen.queryByText(/private-value/)).toBeNull()
    expect(screen.queryByText('internalApi.resetOrigin')).toBeNull()
  })
  const report = {
    namespaceReserved: true, originStatus: 'drift', guardStatus: 'risk_accepted',
    checkedAt: '2026-10-12T10:11:12Z', reasons: ['extra_trigger', 'risk_accepted'],
  }
  it('drops evidence on blur and checks app-only role changes on focus without blocking revoke', async () => {
    getApp.mockResolvedValue(admin)
    api.entryEvidence.mockResolvedValue(report)
    api.preview.mockResolvedValue({ enabled: true, state: 'active', bound: true, callerAppIds: ['caller'] })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await screen.findByText(operation.summary))
    const revoke = await button('revoke')
    fireEvent.click(await button('checkEntry'))
    await screen.findByText(report.checkedAt)
    fireEvent.blur(window)
    expect(screen.queryByText(report.checkedAt)).toBeNull()
    let finish!: (value: unknown) => void
    getApp.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    fireEvent.focus(window)
    expect(getApp).toHaveBeenNthCalledWith(2, 'provider', { includeOriginSecurity: false })
    expect(revoke).toBeInTheDocument()
    expect(revoke).toBeEnabled()
    expect(screen.queryByText('internalApi.checkEntry')).toBeNull()
    await act(async () => finish({ ...admin, canManageDeployment: false }))
    expect(screen.queryByText('internalApi.documents')).toBeNull()
    expect(screen.queryByText('internalApi.checkEntry')).toBeNull()
    expect(screen.queryByText(report.checkedAt)).toBeNull()
  })
  it('rechecks app permissions when entry access is denied', async () => {
    getApp.mockResolvedValueOnce(admin).mockResolvedValue({ ...admin, canManageDeployment: false })
    api.entryEvidence.mockRejectedValue({ status: 403 })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('checkEntry'))
    await waitFor(() => expect(screen.queryByText('internalApi.documents')).toBeNull())
    expect(screen.queryByText('internalApi.checkEntry')).toBeNull()
    expect(getApp).toHaveBeenNthCalledWith(2, 'provider', { includeOriginSecurity: false })
  })
  it.each([{ status: 503 }, new TypeError('network')])(
    'keeps revoke mounted when background expiry hits a transient error %o and offers retry',
    async (error) => {
      getApp.mockResolvedValueOnce(admin).mockRejectedValueOnce(error).mockResolvedValue(admin)
      api.entryEvidence.mockResolvedValue(report)
      api.preview.mockResolvedValue({ enabled: true, state: 'active', bound: true, callerAppIds: ['caller'] })
      render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
      fireEvent.click(await screen.findByText(operation.summary))
      const revoke = await button('revoke')
      const check = await button('checkEntry')
      vi.useFakeTimers()
      try {
        await act(async () => { fireEvent.click(check) })
        expect(screen.getByText(report.checkedAt)).toBeInTheDocument()
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
        expect(screen.queryByText(report.checkedAt)).toBeNull()
        expect(screen.queryByText('internalApi.checkEntry')).toBeNull()
        expect(revoke).toBeInTheDocument()
        expect(revoke).toBeEnabled()
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common.retry' })) })
        expect(screen.getByText('internalApi.checkEntry')).toBeEnabled()
        expect(screen.queryByText(report.checkedAt)).toBeNull()
        expect(getApp).toHaveBeenNthCalledWith(3, 'provider', { includeOriginSecurity: false })
        expect(api.entryEvidence).toHaveBeenCalledTimes(1)
        expect(revoke).toBeInTheDocument()
      } finally {
        vi.useRealTimers()
      }
    },
  )
  it.each([401, 403, 404])('removes admin controls on explicit permission loss (%i)', async (status) => {
    getApp.mockResolvedValueOnce(admin).mockRejectedValueOnce({ status })
    api.entryEvidence.mockResolvedValue(report)
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('checkEntry'))
    await screen.findByText(report.checkedAt)
    fireEvent.blur(window)
    fireEvent.focus(window)
    expect(await screen.findByText('internalApi.readError')).toBeInTheDocument()
    expect(screen.queryByText('internalApi.documents')).toBeNull()
    expect(screen.queryByText(report.checkedAt)).toBeNull()
  })
  it('expires a visible report without automatically fetching more evidence', async () => {
    getApp.mockResolvedValue(admin)
    api.entryEvidence.mockResolvedValue(report)
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    const check = await button('checkEntry')
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.click(check) })
      expect(screen.getByText(report.checkedAt)).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(screen.queryByText(report.checkedAt)).toBeNull()
      expect(api.entryEvidence).toHaveBeenCalledTimes(1)
      expect(getApp).toHaveBeenNthCalledWith(2, 'provider', { includeOriginSecurity: false })
    } finally {
      vi.useRealTimers()
    }
  })
  it('drops a check still in flight on blur even if the same admin returns', async () => {
    getApp.mockResolvedValue(admin)
    let finish!: (value: unknown) => void
    api.entryEvidence.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('checkEntry'))
    fireEvent.blur(window)
    fireEvent.focus(window)
    await button('checkEntry')
    await act(async () => finish(report))
    expect(screen.queryByText(report.checkedAt)).toBeNull()
  })
  it('checks unpublished apps on demand and drops results on refresh and role loss', async () => {
    getApp.mockResolvedValue(admin)
    api.catalog.mockResolvedValue({ items: [] })
    api.entryEvidence.mockResolvedValue({
      ...report,
      namespaceReserved: false,
      originStatus: 'legacy_unverified',
      guardStatus: null,
      reasons: ['namespace_unreserved'],
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    const check = await button('checkEntry')
    expect(getApp).toHaveBeenCalledExactlyOnceWith('provider', { includeOriginSecurity: false })
    expect(api.entryEvidence).not.toHaveBeenCalled()
    fireEvent.click(check)
    expect(await screen.findByText('internalApi.namespaceOpen')).toBeInTheDocument()
    expect(screen.getByText('internalApi.legacy_unverified')).toBeInTheDocument()
    expect(screen.getByText('internalApi.guardMissing')).toBeInTheDocument()
    getApp.mockResolvedValue({ ...admin, canManageDeployment: false })
    fireEvent.click(await button('refresh'))
    expect(screen.queryByText('internalApi.namespaceOpen')).toBeNull()
    await button('catalog')
    expect(getApp).toHaveBeenNthCalledWith(2, 'provider', { includeOriginSecurity: false })
    expect(screen.queryByText('internalApi.checkEntry')).toBeNull()
  })
  it('keeps revoke available during checks and after old-server errors, clearing previous evidence', async () => {
    getApp.mockResolvedValue(admin)
    api.preview.mockResolvedValue({ enabled: true, state: 'active', bound: true, callerAppIds: ['caller'] })
    let reject!: (e: unknown) => void
    api.entryEvidence.mockResolvedValueOnce(report).mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await screen.findByText(operation.summary))
    const revoke = await button('revoke')
    const check = await button('checkEntry')
    fireEvent.click(check)
    expect(await screen.findByText(report.checkedAt)).toBeInTheDocument()
    expect(screen.getByText('internalApi.drift')).toBeInTheDocument()
    expect(screen.getByText('internalApi.extra_trigger')).toBeInTheDocument()
    expect(screen.getByText('internalApi.risk_accepted')).toBeInTheDocument()
    expect(screen.queryByText('internalApi.probe_passed')).toBeNull()
    fireEvent.click(check)
    expect(screen.queryByText(report.checkedAt)).toBeNull()
    expect(revoke).toBeEnabled()
    reject({ status: 404, message: 'sensitive backend details' })
    expect(await screen.findByText('internalApi.entryFailed')).toBeInTheDocument()
    expect(screen.queryByText(/sensitive backend/)).toBeNull()
    expect(revoke).toBeEnabled()
  })
  it('keeps management available when a server returns incomplete evidence', async () => {
    getApp.mockResolvedValue(admin)
    api.entryEvidence.mockResolvedValue({ originStatus: 'protected' })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('checkEntry'))
    expect(await screen.findByText('internalApi.entryFailed')).toBeInTheDocument()
    expect(await button('documents')).toBeEnabled()
  })
  it('ignores a timed-out response after a successful retry', async () => {
    getApp.mockResolvedValue(admin)
    let finish!: (value: unknown) => void
    api.entryEvidence
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce({ ...report, originStatus: 'protected', guardStatus: 'probe_passed', reasons: [] })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    const check = await button('checkEntry')
    vi.useFakeTimers()
    try {
      fireEvent.click(check)
      expect(check).toBeDisabled()
      act(() => vi.advanceTimersByTime(15000))
      expect(screen.getByText('internalApi.entryFailed')).toBeInTheDocument()
      await act(async () => { fireEvent.click(check) })
      await act(async () => finish(report))
      expect(screen.getByText('internalApi.guardReceipt')).toBeInTheDocument()
      expect(screen.getByText('internalApi.protected')).toBeInTheDocument()
      expect(screen.getByText('internalApi.probe_passed')).toBeInTheDocument()
      expect(screen.queryByText('internalApi.risk_accepted')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
  it('discards late checks on app switch', async () => {
    getApp.mockResolvedValue(admin)
    let finish!: (value: unknown) => void
    api.entryEvidence.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('checkEntry'))
    getApp.mockResolvedValue({ ...admin, id: 'other' })
    view.rerender(<AppInternalApiTab teamId="team" userId="human" appId="other" />)
    await button('checkEntry')
    await act(async () => finish(report))
    expect(screen.queryByText(report.checkedAt)).toBeNull()
  })

  it('lets members read team docs without app access and clears data on team change', async () => {
    const view = render(<AppInternalApiTab teamId="team" userId="human" />)
    expect(await screen.findByText(operation.summary)).toBeInTheDocument()
    expect(getApp).not.toHaveBeenCalled()
    expect(screen.queryByText('internalApi.documents')).toBeNull()
    api.catalog.mockResolvedValue({ items: [] })
    view.rerender(<AppInternalApiTab teamId="other" userId="human" />)
    expect(screen.queryByText(operation.summary)).toBeNull()
    await waitFor(() => expect(api.catalog).toHaveBeenCalledWith('other', '', ''))
  })

  it('shows admins a draft diff and requires explicit visibility consent', async () => {
    getApp.mockResolvedValue({ id: 'provider', teamId: 'team', name: 'Payments', canManageDeployment: true })
    api.validate.mockResolvedValue({ version: 2 })
    api.draft.mockResolvedValue({ documentId: 'doc' })
    api.diff.mockResolvedValue({
      documentId: 'doc',
      version: 3,
      digest: 'digest',
      changes: [
        {
          ...operation,
          change: 'removed',
          affectedCallerCount: 1,
          callerAppIds: ['affected'],
          retirementPreview: 'token',
        },
      ],
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('documents'))
    fireEvent.change(screen.getByLabelText('internalApi.content'), { target: { value: 'doc' } })
    fireEvent.click(await button('draft'))
    expect(await screen.findByText(/affected/)).toBeInTheDocument()
    expect(screen.getByText('internalApi.namespaceNotice')).toBeInTheDocument()
    expect(await button('publish')).toBeDisabled()
    expect(api.publish).not.toHaveBeenCalled()
  })

  it.each([{ agentUserId: 'human' }, { expiresAt: '2000-01-01T00:00:00Z' }, { reviewerUserId: 'someone' }])(
    'blocks self, expired and mismatched approvals %o',
    async (override) => {
      api.confirmation.mockResolvedValue({ ...proposal, ...override })
      render(<AppInternalApiTab teamId="team" userId="human" />)
      fireEvent.click(await button('confirmations'))
      fireEvent.click(await button('inspect'))
      expect(await screen.findByText('internalApi.ineligible')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'internalApi.approve' })).toBeNull()
      expect(api.review).not.toHaveBeenCalled()
    },
  )

  it('binds a single explicit approval to the reviewed digest', async () => {
    api.review.mockReturnValue(new Promise(() => {}))
    render(<AppInternalApiTab teamId="team" userId="human" />)
    fireEvent.click(await button('confirmations'))
    fireEvent.click(await button('inspect'))
    const approve = await button('approve')
    fireEvent.click(approve)
    fireEvent.click(approve)
    expect(api.review).toHaveBeenCalledTimes(1)
    expect(api.review).toHaveBeenCalledWith('team', 'suggestion', 'approve', 'digest')
  })

  it.each(['provider', 'caller'])(
    'keeps diagnostics and controls private for a read-only %s',
    async (appId) => {
      getApp.mockResolvedValue({ id: appId, teamId: 'team', canManageDeployment: false })
      render(<AppInternalApiTab teamId="team" userId="human" appId={appId} />)
      fireEvent.click(await screen.findByText(operation.summary))
      await screen.findByText('internalApi.schemas')
      expect(api.preview).not.toHaveBeenCalled()
      expect(api.diagnose).not.toHaveBeenCalled()
      expect(api.access).not.toHaveBeenCalled()
      expect(screen.queryByText('internalApi.documents')).toBeNull()
    },
  )
  it('requires binding before granting on an existing disabled route', async () => {
    getApp.mockResolvedValue({ id: 'provider', teamId: 'team', canManageDeployment: true })
    api.preview.mockResolvedValue({
      state: 'active',
      bound: false,
      routeVersion: 5,
      enabled: false,
      callerAppIds: ['old'],
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await screen.findByText(operation.summary))
    expect(await button('bind')).toBeEnabled()
    expect(screen.queryByText('internalApi.grant')).toBeNull()
    expect(screen.queryByText('internalApi.revoke')).toBeNull()
  })
  it('warns providers that proxy traffic can outlive a disabled configuration', async () => {
    getApp.mockResolvedValue({ id: 'provider', teamId: 'team', canManageDeployment: true })
    api.preview.mockResolvedValue({
      state: 'active',
      bound: true,
      enabled: false,
      callerAppIds: [],
      preparationState: 'disabled',
      desiredGeneration: 182,
      appliedGeneration: 182,
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await screen.findByText(operation.summary))
    api.entryEvidence.mockResolvedValue(report)
    fireEvent.click(await button('checkEntry'))
    expect(await screen.findByText('internalApi.namespaceReserved')).toBeInTheDocument()
    expect(await screen.findByText(/internalApi.gateway_confirmed/)).toBeInTheDocument()
    expect(screen.getByText('internalApi.revoking')).toBeInTheDocument()
    expect(zh.internalApi.revoking).toMatch(/仍可能.*调用方/)
    expect(en.internalApi.revoking).toMatch(/may still succeed.*caller/i)
  })

  it('does not treat a pending withdrawal as an effective denial or a live test', async () => {
    getApp.mockResolvedValue({ id: 'caller', teamId: 'team', canManageDeployment: true })
    api.access.mockResolvedValue({ granted: false, state: 'active' })
    api.diagnose.mockResolvedValue({
      desired: false,
      effective: null,
      reason: 'withdrawal_pending',
      invokeEnabled: false,
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="caller" />)
    fireEvent.click(await screen.findByText(operation.summary))
    expect(await screen.findByText('internalApi.withdrawal_pending')).toBeInTheDocument()
    expect(screen.getByText('internalApi.notTested')).toBeInTheDocument()
    expect(screen.getByText('internalApi.guard')).toBeInTheDocument()
    expect(screen.getByText('internalApi.publication').nextElementSibling).toHaveTextContent(
      'internalApi.unknown',
    )
    expect(screen.queryByText('internalApi.notApplied')).toBeNull()
    expect(screen.queryByText('internalApi.observedAt')).toBeNull()
    expect(api.diagnose).toHaveBeenCalledWith('caller', 'op')
  })

  it.each([
    ['pending', 'unverified', null],
    ['retrying', 'risk_accepted', null],
    ['confirmed', 'probe_passed', '2026-12-29T15:22:14Z'],
    ['failed', null, null],
    ['unknown', null, null],
  ] as const)(
    'separates %s publication evidence from guard and business tests',
    async (publicationState, guardStatus, observedAt) => {
      getApp.mockResolvedValue({ id: 'caller', teamId: 'team', canManageDeployment: true })
      api.access.mockResolvedValue({ granted: true, state: 'active' })
      const confirmed = publicationState === 'confirmed'
      api.diagnose.mockResolvedValue({
        desired: true,
        effective: confirmed ? true : null,
        reason: confirmed ? 'gateway_confirmed' : 'acl_pending',
        dataPlaneState: 'unknown',
        publicationState,
        guardStatus,
        observedAt,
      })
      render(<AppInternalApiTab teamId="team" userId="human" appId="caller" />)
      fireEvent.click(await screen.findByText(operation.summary))
      const publication = await screen.findByText('internalApi.publication')
      expect(screen.getByText('internalApi.dataPlane').nextElementSibling).toHaveTextContent(
        'internalApi.trafficUnverified',
      )
      expect(publication.nextElementSibling).toHaveTextContent('internalApi.' + publicationState)
      expect(screen.getByText('internalApi.deploymentGuard').nextElementSibling).toHaveTextContent(
        'internalApi.' + (guardStatus ?? 'unknown'),
      )
      expect(screen.getByText('internalApi.probe').nextElementSibling).toHaveTextContent(
        'internalApi.notTested',
      )
      if (observedAt) {
        expect(
          screen.getByText('internalApi.observedAt').nextElementSibling?.querySelector('time'),
        ).toHaveAttribute('datetime', observedAt)
      } else expect(screen.queryByText('internalApi.observedAt')).toBeNull()
      for (const locale of [en, zh]) {
        expect(locale.internalApi).toHaveProperty(publicationState)
        expect(locale.internalApi).toHaveProperty(guardStatus ?? 'unknown')
      }
    },
  )

  it('keeps a confirmed revocation distinct from a grant without inventing an ACK time', async () => {
    getApp.mockResolvedValue({ id: 'caller', teamId: 'team', canManageDeployment: true })
    api.access.mockResolvedValue({ granted: false, state: 'active' })
    api.diagnose.mockResolvedValue({
      desired: false,
      effective: false,
      reason: 'no_match',
      publicationState: 'confirmed',
      observedAt: null,
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="caller" />)
    fireEvent.click(await screen.findByText(operation.summary))
    expect(await screen.findByText('internalApi.confirmed')).toBeInTheDocument()
    expect(screen.getByText('internalApi.notApplied')).toBeInTheDocument()
    expect(screen.getByText('internalApi.dataPlane').nextElementSibling).toHaveTextContent(
      'internalApi.trafficUnverified',
    )
    expect(screen.getByText('internalApi.revoking')).toBeInTheDocument()
    expect(screen.queryByText('internalApi.applied')).toBeNull()
    expect(screen.queryByText('internalApi.observedAt')).toBeNull()
  })

  it('only approves the selected operation IDs and keeps the preview token', async () => {
    getApp.mockResolvedValue({ id: 'provider', teamId: 'team', canManageDeployment: true })
    const request = {
      id: 'req',
      status: 'pending',
      version: 4,
      previewToken: 'proof',
      callerAppId: 'caller',
      targetAppId: 'provider',
      items: [
        { ...operation, status: 'pending', operationId: 'op' },
        { ...operation, status: 'pending', operationId: 'op2', method: 'POST' },
      ],
    }
    api.requests.mockResolvedValue({ items: [request] })
    api.decision.mockResolvedValue({})
    render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('inbox'))
    expect(await button('decision')).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /GET/ }))
    fireEvent.click(await button('decision'))
    expect(api.decision).not.toHaveBeenCalled()
    fireEvent.click(await button('confirminternalApi.decision'))
    expect(api.decision).toHaveBeenCalledWith('provider', request, ['op'])
    await screen.findByText('internalApi.saved')
  })
  it('stops draft creation when team changes during validation', async () => {
    getApp.mockResolvedValue({ id: 'provider', teamId: 'team', canManageDeployment: true })
    let done!: (data: { version: number }) => void
    api.validate.mockReturnValue(
      new Promise((resolve) => {
        done = resolve
      }),
    )
    api.draft.mockResolvedValue({ documentId: 'doc' })
    const view = render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
    fireEvent.click(await button('documents'))
    fireEvent.change(screen.getByLabelText('internalApi.content'), { target: { value: 'doc' } })
    fireEvent.click(await button('draft'))
    view.rerender(<AppInternalApiTab teamId="other" userId="human" />)
    done({ version: 1 })
    await screen.findByText(operation.summary)
    expect(api.draft).not.toHaveBeenCalled()
  })

  it.each([
    ['ready', 6, true],
    ['disabled', 5, true],
    ['ready', 4, false],
    ['failed', 5, false],
    ['partial', 6, false],
  ] as const)(
    'checks gateway evidence for %s at generation %i',
    async (preparationState, appliedGeneration, confirmed) => {
      getApp.mockResolvedValue({ id: 'provider', teamId: 'team', canManageDeployment: true })
      api.preview.mockResolvedValue({
        state: 'active',
        bound: true,
        enabled: false,
        callerAppIds: [],
        preparationState,
        appliedGeneration,
        desiredGeneration: 5,
      })
      render(<AppInternalApiTab teamId="team" userId="human" appId="provider" />)
      fireEvent.click(await screen.findByText(operation.summary))
      expect(await screen.findByText(/internalApi.gateway ·/)).toHaveTextContent(
        confirmed ? 'internalApi.gateway_confirmed' : 'internalApi.unknown',
      )
    },
  )
  it.each(['caller', 'provider', 'both'])('shows %s deployment outstanding', async (waitingDeployment) => {
    getApp.mockResolvedValue({ id: 'caller', teamId: 'team', canManageDeployment: true })
    api.access.mockResolvedValue({ granted: true, state: 'active' })
    api.diagnose.mockResolvedValue({
      desired: true,
      effective: null,
      reason: 'credentials_pending',
      preparationState: 'waiting_deploy',
      waitingDeployment,
    })
    render(<AppInternalApiTab teamId="team" userId="human" appId="caller" />)
    fireEvent.click(await screen.findByText(operation.summary))
    await screen.findByText('internalApi.credentials_pending')
    expect(screen.getByText('internalApi.waiting_' + waitingDeployment)).toBeInTheDocument()
  })
  async function inspect() {
    render(<AppInternalApiTab teamId="team" userId="human" />)
    fireEvent.click(await button('confirmations'))
    fireEvent.click(await button('inspect'))
    return button('approve')
  }
  it.each(['/internal/api/v2/orders', '/internal/api/orders'])('reviews published paths without a v1 filter %s', async path => {
    api.confirmation.mockResolvedValue({
      ...proposal, action: 'publish',
      preview: { ...proposal.preview, documentOperations: [{ ...operation, path }], operations: [] },
    })
    const approve = await inspect()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(approve).toBeEnabled()
  })
  it.each([[undefined], [[]], [[{}]], [[operation]]])(
    'requires a valid publication snapshot %j',
    async (documentOperations) => {
      api.confirmation.mockResolvedValue({
        ...proposal,
        action: 'publish',
        preview: { ...proposal.preview, documentOperations, operations: [] },
      })
      const approve = await inspect()
      expect(screen.getByText('internalApi.namespaceNotice')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('checkbox'))
      if (documentOperations?.[0] === operation) {
        expect(approve).toBeEnabled()
        expect(screen.getByText(/<script>unsafe/)).toBeInTheDocument()
        expect(document.querySelector('script')).toBeNull()
      } else expect(approve).toBeDisabled()
    },
  )
  it('shows only reviewer deployment and surfaces the request capacity conflict', async () => {
    api.confirmation.mockResolvedValue({
      ...proposal,
      preview: {
        ...proposal.preview,
        deploymentAttempts: { caller: 'hidden-attempt' },
        deployment: {
          appId: 'provider',
          role: 'provider',
          state: 'waiting_deploy',
          requiresDeployment: true,
        },
      },
    })
    api.review.mockRejectedValue(new Error('app_api_provider_limit'))
    const approve = await inspect()
    expect(screen.queryByText(/hidden-attempt/)).toBeNull()
    expect(screen.getByText(/internalApi.deploymentRequired/)).toBeInTheDocument()
    fireEvent.click(approve)
    expect(await screen.findByText('internalApi.capacity')).toBeInTheDocument()
  })
})
