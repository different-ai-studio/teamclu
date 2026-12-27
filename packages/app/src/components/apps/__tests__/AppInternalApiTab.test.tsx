import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import en from '@/locales/en.json'
import zh from '@/locales/zh-CN.json'
import { AppInternalApiTab } from '../AppInternalApiTab'

const api = vi.hoisted(() => ({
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
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps: { internalApi: api, getApp } }) }))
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
