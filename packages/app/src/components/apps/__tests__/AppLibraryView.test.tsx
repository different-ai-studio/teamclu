import en from '@/locales/en.json'
import zh from '@/locales/zh-CN.json'
import { useAuthStore } from '@/stores/auth-store'
import * as backend from '@/lib/backend'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { AppLibraryView } from '../AppLibraryView'
import { useAppsStore } from '@/stores/apps-store'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useTabsStore } from '@/stores/tabs'
import { useUIStore } from '@/stores/ui'
import type { AppRow } from '@/lib/backend/types'
import { useCreateAppPresetStore } from '@/lib/apps/create-app-preset'

const startPrefilled = vi.hoisted(() => vi.fn())
vi.mock('@/lib/session/start-prefilled-chat', () => ({
  usePrefilledChatStarter: () => ({ starting: false, start: startPrefilled }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, values?: Record<string, string>) =>
      (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (_m, name) => values?.[name] ?? ''),
  }),
}))

// Real one would reach the cache and the network on mount.
vi.mock('@/stores/actor-directory-store', () => ({
  useActorDirectory: () => ({
    actors: [
      { id: 'actor-1', display_name: '海港' },
      { id: 'actor-2', display_name: 'Weigan' },
    ],
  }),
}))

const mkApp = (id: string, name: string, over: Partial<AppRow> = {}): AppRow => ({
  id,
  teamId: 'team-1',
  name,
  slug: id,
  type: 'static_web',
  visibility: 'personal',
  workspaceId: null,
  createdByActorId: 'actor-1',
  gitRemoteUrl: null,
  gitAuthKind: null,
  provisionStatus: 'ready',
  fcStatus: null,
  fcEndpoint: null,
  publicUrl: null,
  authMode: 'none',
  runtime: 'node',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

const load = vi.fn()
const refreshLocalApps = vi.fn()
const download = vi.fn()

describe('AppLibraryView', () => {
  afterEach(() => vi.restoreAllMocks())

  beforeEach(() => {
    vi.clearAllMocks()
    load.mockResolvedValue(undefined)
    refreshLocalApps.mockResolvedValue(undefined)
    download.mockResolvedValue(undefined)
    useCurrentTeamStore.setState({ team: { id: 'team-1' } as never })
    useTabsStore.setState({ tabs: [], activeTabId: null })
    useCreateAppPresetStore.setState({ preset: null, requestId: 0 })
    useUIStore.setState({ sidebarFilter: { kind: 'all' } })
    useAppsStore.setState({
      items: [
        mkApp('app-1', 'Mine'),
        mkApp('app-2', 'Teamed', { visibility: 'team' }),
      ],
      loading: false,
      localAppIds: ['app-1'],
      selectedAppId: null,
      load,
      refreshLocalApps,
      download,
    })
  })

  function openApi() {
    const op = {
      id: 'op', operationId: 'openApiInvoices', appId: 'app-2', appName: 'Teamed', method: 'GET',
      path: '/internal/api/v1/Case', version: 1, summary: 'Invoices',
    }
    const api = {
      catalog: async () => ({ items: [op] }),
      originStatus: vi.fn().mockResolvedValue({
        revision: null, deploymentId: null, status: 'unconfigured', checkedAt: null, failure: null,
      }),
      detail: async () => op,
      checkEnvironmentGrant: vi.fn().mockResolvedValue({ grant: null }),
      grantEnvironment: vi.fn().mockResolvedValue({ edgeId: 'edge', status: 'publication_confirmed' }),
      revokeEnvironment: vi.fn().mockResolvedValue({ edgeId: 'edge', status: 'revoking' }),
      environmentKeyStatus: vi.fn().mockResolvedValue({
        reservationId: 'reservation', status: 'available', affectedEdges: 3, apiKey: 'DO_NOT_RENDER',
      }),
      reauthorizeEnvironment: vi.fn().mockResolvedValue({ status: 'pending_deployment', affectedEdges: 3 }),
    }
    const getApp = vi.fn(async (id, { appEnvironmentId }) =>
      mkApp(id, id, { appEnvironmentId, environmentMode: 'multi', canManageDeployment: true }))
    const listAppEnvironments = vi.fn(async (id) => ({
      defaultEnvironmentId: 'prod',
      items: (id === 'app-1' ? ['test', 'other'] : ['prod']).map(name =>
        ({ name, appEnvironmentId: name, lifecycle: 'active' })),
    }))
    vi.spyOn(backend, 'getBackend').mockReturnValue({
      apps: { getApp, listAppEnvironments, internalApi: api },
    } as unknown as ReturnType<typeof backend.getBackend>)
    useAuthStore.setState({ session: { user: { id: 'human' } }, loading: false })
    const currentMember = { id: 'member', displayName: 'Member', role: 'member', joinedAt: null }
    useCurrentTeamStore.setState({ currentMember, teamUserId: 'human' })
    useAppsStore.setState({ items: [
      mkApp('app-1', 'Mine', { environmentMode: 'multi' }),
      mkApp('app-2', 'Teamed', { environmentMode: 'multi' }),
      mkApp('foreign', 'Outside', { teamId: 'other' }),
    ] })
    render(<AppLibraryView />)
    fireEvent.click(screen.getByRole('button', { name: '内部 API' }))
    return { api, getApp }
  }
  async function choose(label: string, value: string) {
    const el = await screen.findByLabelText('internalApi.' + label)
    expect(el).toHaveValue('')
    fireEvent.change(el, { target: { value } })
  }
  async function openGrant() {
    fireEvent.click(await screen.findByText('Invoices'))
    fireEvent.click(await screen.findByText('internalApi.environmentAccess'))
    await choose('targetEnvironment', 'prod')
  }
  async function chooseCaller() {
    await choose('callerApp', 'app-1')
    expect(screen.queryByRole('option', { name: /Outside/ })).toBeNull()
    await choose('callerEnvironment', 'test')
  }
  it('lets an environment admin enroll a provider without a legacy app or published operations', async () => {
    const { api, getApp } = openApi()
    fireEvent.click(await screen.findByText('internalApi.origin'))
    await choose('providerApp', 'app-2')
    expect(screen.queryByRole('option', { name: /Outside/ })).toBeNull()
    expect(getApp).not.toHaveBeenCalled()
    await choose('targetEnvironment', 'prod')
    await screen.findByText('internalApi.origin_unconfigured')
    expect(getApp).toHaveBeenCalledExactlyOnceWith('app-2', { appEnvironmentId: 'prod', includeOriginSecurity: false })
    expect(api.originStatus).toHaveBeenCalledExactlyOnceWith({ targetAppId: 'app-2', targetAppEnvironmentId: 'prod' })
  })
  it('offers the download entry for a remote multi-environment app', () => {
    useAppsStore.setState({ items: [mkApp('app-2', 'Teamed', { environmentMode: 'multi' })] })
    render(<AppLibraryView />)
    expect(screen.getByRole('button', { name: /下载/ })).toBeEnabled()
  })

  it('requires a selected target admin even when a team member can read the catalog', async () => {
    const { api, getApp } = openApi()
    getApp.mockResolvedValue(mkApp('app-2', 'Teamed', { appEnvironmentId: 'prod', canManageDeployment: false }))
    await openGrant()
    expect(await screen.findByText('internalApi.environmentAdminRequired')).toBeInTheDocument()
    expect(api.checkEnvironmentGrant).not.toHaveBeenCalled()
    expect(screen.queryByText('internalApi.grantEnvironment')).toBeNull()
  })
  it('grants only the confirmed Test → Prod operation and never treats 202 as confirmed', async () => {
    const { api, getApp } = openApi()
    await openGrant()
    expect(api.checkEnvironmentGrant).not.toHaveBeenCalled()
    await chooseCaller()
    fireEvent.click(await screen.findByText('internalApi.grantEnvironment'))
    expect(api.grantEnvironment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('internalApi.confirminternalApi.grantEnvironment'))
    expect(await screen.findByText('internalApi.accepted')).toBeInTheDocument()
    expect(screen.queryByText('internalApi.confirmed')).toBeNull()
    expect(getApp).toHaveBeenCalledExactlyOnceWith('app-2', { appEnvironmentId: 'prod', includeOriginSecurity: false })
    expect(api.grantEnvironment).toHaveBeenCalledExactlyOnceWith({
      targetAppId: 'app-2', targetAppEnvironmentId: 'prod', callerAppId: 'app-1',
      callerAppEnvironmentId: 'test', operationId: 'op', method: 'GET', path: '/internal/api/v1/Case',
    })
    api.checkEnvironmentGrant.mockResolvedValue({ grant: { edgeId: 'edge', status: 'publication_confirmed' } })
    fireEvent.click(screen.getByText('internalApi.checkConnection'))
    expect(await screen.findByText('internalApi.confirmed')).toBeInTheDocument()
    fireEvent.click(screen.getByText('internalApi.revokeEnvironment'))
    expect(api.revokeEnvironment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('internalApi.confirminternalApi.revokeEnvironment'))
    await screen.findByText('internalApi.accepted')
    expect(api.revokeEnvironment).toHaveBeenCalledExactlyOnceWith(
      { targetAppId: 'app-2', targetAppEnvironmentId: 'prod' }, 'edge',
    )
  })
  it('discards stale receipts and blocks writes when the selected pair cannot be checked', async () => {
    const { api } = openApi()
    let finish!: (value: unknown) => void
    api.checkEnvironmentGrant.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('DO_NOT_RENDER'))
    await openGrant()
    await chooseCaller()
    fireEvent.change(screen.getByLabelText('internalApi.callerEnvironment'), { target: { value: 'other' } })
    await screen.findByText('internalApi.environmentCheckFailed')
    await act(async () => finish({ grant: { edgeId: 'edge', status: 'publication_confirmed' } }))
    expect(screen.queryByText('internalApi.confirmed')).toBeNull()
    expect(screen.queryByText('internalApi.grantEnvironment')).toBeNull()
    expect(screen.queryByText('internalApi.revokeEnvironment')).toBeNull()
    expect(screen.queryByText(/DO_NOT_RENDER/)).toBeNull()
  })
  it('shows caller impact before rotating only its credential without exposing any key', async () => {
    const { api } = openApi()
    fireEvent.click(await screen.findByText('internalApi.credentials'))
    await chooseCaller()
    expect(await screen.findByText(/internalApi.affectedEdges.*3/)).toBeInTheDocument()
    expect(screen.queryByText(/DO_NOT_RENDER|reservation/)).toBeNull()
    fireEvent.click(screen.getByText('internalApi.reauthorize'))
    expect(api.reauthorizeEnvironment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('internalApi.confirminternalApi.reauthorize'))
    await screen.findByText('internalApi.accepted')
    expect(api.reauthorizeEnvironment).toHaveBeenCalledExactlyOnceWith(
      { callerAppId: 'app-1', callerAppEnvironmentId: 'test' }, 'reservation',
    )
    expect(api.grantEnvironment).not.toHaveBeenCalled()
  })

  it.each([
    ['accepted', 'configuring'],
    ['pending_deployment', 'waiting_deploy'],
    ['revoking', 'withdrawal_pending'],
    ['denial_verified', 'denialVerified'],
    ['revocation_confirmed', 'revoked'],
  ])('renders a checked %s receipt without offering stale revocation', async (status, label) => {
    const { api } = openApi()
    api.checkEnvironmentGrant.mockResolvedValue({ grant: { edgeId: 'edge', status } })
    await openGrant()
    await chooseCaller()
    await screen.findByText('internalApi.' + label)
    for (const locale of [en, zh]) expect(locale.internalApi).toHaveProperty(label)
    if (['denial_verified', 'revocation_confirmed'].includes(status)) {
      expect(screen.getByText('internalApi.grantEnvironment')).toBeInTheDocument()
      expect(api.grantEnvironment).not.toHaveBeenCalled()
    }
    if (['revoking', 'denial_verified', 'revocation_confirmed'].includes(status)) {
      expect(screen.queryByText('internalApi.revokeEnvironment')).toBeNull()
    }
  })
  it('rejects a credential read for another environment even when the app matches', async () => {
    const { api, getApp } = openApi()
    getApp.mockResolvedValue(mkApp('app-1', 'Mine', { appEnvironmentId: 'other', canManageDeployment: true }))
    fireEvent.click(await screen.findByText('internalApi.credentials'))
    await chooseCaller()
    await screen.findByText('internalApi.environmentAdminRequired')
    expect(api.environmentKeyStatus).not.toHaveBeenCalled()
  })
  it('does not offer reauthorization without a complete reservation and impact count', async () => {
    const { api } = openApi()
    api.environmentKeyStatus.mockResolvedValue({ status: 'available', affectedEdges: -1 })
    fireEvent.click(await screen.findByText('internalApi.credentials'))
    await chooseCaller()
    await screen.findByText('internalApi.environmentCheckFailed')
    expect(screen.queryByText('internalApi.reauthorize')).toBeNull()
  })
  it('lets a successor explicitly renew invalid approval for the same disabling reservation', async () => {
    const { api } = openApi()
    api.environmentKeyStatus.mockResolvedValue({ status: 'disabling', affectedEdges: 0, reservationId: 'old' })
    fireEvent.click(await screen.findByText('internalApi.credentials'))
    await chooseCaller()
    fireEvent.click(await screen.findByText('internalApi.renewApproval'))
    expect(api.reauthorizeEnvironment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('internalApi.confirminternalApi.renewApproval'))
    await screen.findByText('internalApi.accepted')
    expect(api.reauthorizeEnvironment).toHaveBeenCalledExactlyOnceWith(
      { callerAppId: 'app-1', callerAppEnvironmentId: 'test' }, 'old',
    )
  })
  it('rejects an array that coerces to a confirmed status instead of showing confirmation', async () => {
    const { api } = openApi()
    api.checkEnvironmentGrant.mockResolvedValue({ grant: { edgeId: 'edge', status: ['publication_confirmed'] } })
    await openGrant()
    await chooseCaller()
    await screen.findByText('internalApi.environmentCheckFailed')
    expect(screen.queryByText('internalApi.confirmed')).toBeNull()
    expect(screen.queryByText('internalApi.grantEnvironment')).toBeNull()
    expect(screen.queryByText('internalApi.revokeEnvironment')).toBeNull()
  })
  it('blocks revocation if the receipt lacks an edge ID', async () => {
    const { api } = openApi()
    api.checkEnvironmentGrant.mockResolvedValue({ grant: { status: 'accepted' } })
    await openGrant()
    await chooseCaller()
    await screen.findByText('internalApi.environmentCheckFailed')
    expect(screen.queryByText('internalApi.revokeEnvironment')).toBeNull()
  })
  it.each([[403, 'changeRejected'], [409, 'changeRejected'], [503, 'writeError']] as const)(
    'distinguishes an explicit refusal from an uncertain outcome on %i', async (status, expected) => {
      const { api } = openApi()
      api.grantEnvironment.mockRejectedValue({ status, message: 'DO_NOT_RENDER' })
      await openGrant()
      await chooseCaller()
      fireEvent.click(await screen.findByText('internalApi.grantEnvironment'))
      fireEvent.click(screen.getByText('internalApi.confirminternalApi.grantEnvironment'))
      await screen.findByText('internalApi.' + expected)
      expect(screen.queryByText(/DO_NOT_RENDER/)).toBeNull()
      expect(screen.queryByText('internalApi.grantEnvironment')).toBeNull()
      expect(api.grantEnvironment).toHaveBeenCalledTimes(1)
    },
  )

  it('checks a remote app without downloading or starting chat and clears on role change', async () => {
    const getApp = vi.fn().mockResolvedValue(mkApp('app-2', 'Teamed', { canManageDeployment: true }))
    const entryEvidence = vi.fn().mockResolvedValue({
      namespaceReserved: null,
      originStatus: 'unavailable',
      guardStatus: null,
      reasons: ['namespace_unknown', 'origin_unavailable'],
      checkedAt: '2026-10-12T10:11:12Z',
    })
    vi.spyOn(backend, 'getBackend').mockReturnValue({
      apps: { getApp, internalApi: { catalog: async () => ({ items: [] }), entryEvidence } },
    } as unknown as ReturnType<typeof backend.getBackend>)
    useAuthStore.setState({ session: { user: { id: 'human' } }, loading: false })
    const currentMember = { id: 'member', displayName: 'Member', role: 'admin', joinedAt: null }
    useCurrentTeamStore.setState({ currentMember, teamUserId: 'human' })
    render(<AppLibraryView />)
    fireEvent.click(screen.getAllByRole('button', { name: 'internalApi.appApi' })[1])
    fireEvent.click(await screen.findByText('internalApi.checkEntry'))
    expect(await screen.findByText('internalApi.originMissing')).toBeInTheDocument()
    expect(screen.getByText('internalApi.namespaceUnknown')).toBeInTheDocument()
    expect(entryEvidence).toHaveBeenCalledExactlyOnceWith('app-2')
    expect(download).not.toHaveBeenCalled()
    expect(startPrefilled).not.toHaveBeenCalled()
    getApp.mockResolvedValue(mkApp('app-2', 'Teamed', { canManageDeployment: false }))
    act(() => useCurrentTeamStore.setState({ currentMember: { ...currentMember, role: 'member' } }))
    expect(screen.queryByText('internalApi.originMissing')).toBeNull()
    await screen.findByText('internalApi.catalog')
    expect(screen.queryByText('internalApi.checkEntry')).toBeNull()
  })

  it('lists every app the caller can see, downloaded or not', () => {
    // The whole point of this view: column two shows only what is here, so a
    // team app nobody downloaded would otherwise be invisible.
    render(<AppLibraryView />)
    expect(screen.getByText('Mine')).toBeInTheDocument()
    expect(screen.getByText('Teamed')).toBeInTheDocument()
  })

  it('is one flat list, each card saying for itself whether it is here', () => {
    // The sidebar's 本机 tab is the "here" list now; a split in this view only
    // pushed what people came looking for under a heading.
    render(<AppLibraryView />)
    expect(screen.queryByText('未在本机')).not.toBeInTheDocument()
    // The row that is here says so beside it, as the marketplace says 已安装.
    expect(screen.getByRole('button', { name: /Mine/ })).toHaveTextContent('已在本机')
    // Server order, untouched: app-1 (here) before app-2 (not).
    const mine = screen.getByText('Mine')
    const teamed = screen.getByText('Teamed')
    expect(mine.compareDocumentPosition(teamed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // With app-1 local and app-2 not, exactly one download control may exist.
    expect(screen.getAllByRole('button', { name: /下载/ })).toHaveLength(1)
  })

  it('offers no download while the daemon has not answered', () => {
    // `null` is "unknown", not "none": every app the user already has would
    // otherwise be offered for download.
    useAppsStore.setState({ localAppIds: null })
    render(<AppLibraryView />)
    expect(screen.getByText('Mine')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /下载/ })).not.toBeInTheDocument()
  })

  it('downloading an app that is not here calls through with that app', async () => {
    render(<AppLibraryView />)
    fireEvent.click(screen.getByRole('button', { name: /下载/ }))
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1))
    expect(download).toHaveBeenCalledWith(expect.objectContaining({ id: 'app-2' }))
  })

  it('an app that is here opens in column two', () => {
    render(<AppLibraryView />)
    fireEvent.click(screen.getByRole('button', { name: /Mine/ }))
    expect(useAppsStore.getState().selectedAppId).toBe('app-1')
    expect(useUIStore.getState().sidebarFilter).toEqual({ kind: 'apps' })
  })

  it('refreshes both the cloud list and the local set when opened', async () => {
    render(<AppLibraryView />)
    // `force`: the cloud list can have gained a teammate's app since it was
    // last fetched, and a cached answer is exactly what this view exists to
    // look past.
    await waitFor(() => expect(load).toHaveBeenCalledWith('team-1', { force: true }))
    expect(refreshLocalApps).toHaveBeenCalledWith('team-1')
  })

  it('fetches nothing without a team', () => {
    useCurrentTeamStore.setState({ team: null as never })
    render(<AppLibraryView />)
    expect(load).not.toHaveBeenCalled()
    expect(refreshLocalApps).not.toHaveBeenCalled()
  })

  it('新建 opens the create form in column three, not a modal', () => {
    render(<AppLibraryView />)
    fireEvent.click(screen.getByRole('button', { name: /新建/ }))
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0]).toMatchObject({ type: 'native', target: 'app-create' })
  })

  it('only the row being downloaded goes busy', async () => {
    let release!: () => void
    download.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    useAppsStore.setState({
      items: [mkApp('app-2', 'Teamed'), mkApp('app-3', 'Other')],
      localAppIds: [],
    })
    render(<AppLibraryView />)

    const buttons = screen.getAllByRole('button', { name: /下载/ })
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[0])

    await waitFor(() => expect(buttons[0]).toBeDisabled())
    expect(buttons[1]).toBeEnabled()

    await act(async () => {
      release()
    })
    await waitFor(() => expect(buttons[0]).toBeEnabled())
  })

  it('names the creator and where the code lives', () => {
    // Where the code lives is the load-bearing one: it says whether the row can
    // be downloaded at all. Visibility left the meta line — it is a chip next
    // to the name now, and only on the exception.
    useAppsStore.setState({
      items: [
        mkApp('app-1', 'Hosted', { gitAuthKind: 'gitea_deploy_key', gitRemoteUrl: 'ssh://git@g/x.git' }),
        mkApp('app-2', 'External', { gitRemoteUrl: 'https://github.com/o/r.git', createdByActorId: 'actor-2' }),
        mkApp('app-3', 'Only here'),
      ],
      localAppIds: [],
    })
    render(<AppLibraryView />)

    expect(screen.getByText('托管仓库')).toBeInTheDocument()
    expect(screen.getByText('外部仓库')).toBeInTheDocument()
    expect(screen.getByText('仅本机')).toBeInTheDocument()
    expect(screen.getByText('Weigan')).toBeInTheDocument()
  })

  it('names my relationship to the app, not the app visibility', () => {
    // The regression: the badge read `visibility`, so an app I own and shared
    // with the team was marked 团队 here while column two called it 我的 — and
    // 团队 is what the chips use for someone else's team app.
    useAppsStore.setState({
      items: [
        mkApp('app-1', 'Mine shared', { relationship: 'owner', visibility: 'team' }),
        mkApp('app-2', 'Theirs', { relationship: 'team', visibility: 'team' }),
        mkApp('app-3', 'Granted', { relationship: 'invited', invitedByActorId: 'actor-2' }),
      ],
      localAppIds: ['app-1', 'app-2', 'app-3'],
    })
    render(<AppLibraryView />)

    const badges = screen.getAllByTestId('app-card-relationship')
    expect(badges.map((el) => el.textContent)).toEqual(['我的', '团队', '受邀'])
    // Who invited me is on hover, the way it is in column two.
    expect(badges[2]).toHaveAttribute('title', 'Weigan 邀请')
    expect(screen.queryByText('个人')).not.toBeInTheDocument()
  })

  it('marks my own apps the whole team can see, and only those', () => {
    useAppsStore.setState({
      items: [
        mkApp('app-1', 'Mine shared', { relationship: 'owner', visibility: 'team' }),
        mkApp('app-2', 'Mine alone', { relationship: 'owner' }),
        mkApp('app-3', 'Theirs', { relationship: 'team', visibility: 'team' }),
      ],
      localAppIds: ['app-1', 'app-2', 'app-3'],
    })
    render(<AppLibraryView />)

    const marks = screen.getAllByTestId('app-card-shared')
    expect(marks).toHaveLength(1)
    // On the card that owns it, and saying what sharing means on hover.
    expect(marks[0].closest('button')).toHaveTextContent('Mine shared')
    expect(marks[0]).toHaveAttribute('title', '团队里每个人都能在应用列表里看到它。')
  })

  it('renders nothing for a creator who is not in the directory', () => {
    useAppsStore.setState({ items: [mkApp('app-9', 'Orphan', { createdByActorId: 'gone' })] })
    render(<AppLibraryView />)
    expect(screen.getByText('Orphan')).toBeInTheDocument()
    expect(screen.queryByText('海港')).not.toBeInTheDocument()
  })

  it('has no relationship filter: each row names its own', () => {
    useAppsStore.setState({
      items: [
        mkApp('app-1', 'Own', { relationship: 'owner' }),
        mkApp('app-4', 'Common', { relationship: 'team', visibility: 'team' }),
      ],
    })
    render(<AppLibraryView />)
    expect(screen.queryByTestId('app-relationship-chip-owner')).not.toBeInTheDocument()
    expect(screen.getByText('Own')).toBeInTheDocument()
    expect(screen.getByText('Common')).toBeInTheDocument()
  })

  it('search narrows by name', () => {
    render(<AppLibraryView />)
    fireEvent.change(screen.getByLabelText('搜索应用'), { target: { value: 'team' } })
    expect(screen.getByText('Teamed')).toBeInTheDocument()
    expect(screen.queryByText('Mine')).not.toBeInTheDocument()
  })

  it('search also matches the creator, not just the name', () => {
    // In a team list the thing you remember is as often who made it.
    useAppsStore.setState({
      items: [mkApp('app-1', 'Alpha'), mkApp('app-2', 'Beta', { createdByActorId: 'actor-2' })],
    })
    render(<AppLibraryView />)
    fireEvent.change(screen.getByLabelText('搜索应用'), { target: { value: 'weigan' } })
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
  })

  it.each([
    ['a-k7m2q9vx4n8p', 'a-k7m2q9vx4n8p'],
    ['a-k7m2q9vx4n8p', 'q9vx4'],
    ['a-k7m2q9vx4n8p', '  A-K7M2Q9VX4N8P  '],
    ['k7m2q9vx4n8p', 'a-k7m2q9vx4n8p'],
    ['k7m2q9vx4n8p', 'q9vx4'],
    ['k7m2q9vx4n8p', '  A-K7M2Q9VX4N8P  '],
  ])('search matches stored code %s with query %s', (appCode, query) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected search request'))
    // Both rows are visible to the caller. The team chip is a local relationship
    // filter, not an authorization boundary or a source of otherwise hidden apps.
    useAppsStore.setState({
      items: [
        mkApp('app-1', 'Own project', { appCode, relationship: 'owner' }),
        mkApp('app-2', 'Team project', { appCode: 'a-0123456789ab', relationship: 'team', visibility: 'team' }),
      ],
    })
    render(<AppLibraryView />)
    const search = screen.getByLabelText('搜索应用')
    fireEvent.change(search, { target: { value: query } })

    expect(screen.getByText('Own project')).toBeInTheDocument()
    expect(screen.queryByText('Team project')).not.toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith('team-1', { force: true })
    expect(refreshLocalApps).toHaveBeenCalledTimes(1)
    expect(download).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([undefined, null, '', 'invalid-code', 'a-k7m2q9vx4n8o', 42])(
    'ignores missing or invalid code %s without searching the UUID',
    (appCode) => {
      const appId = 'f9168c5e-ceb2-4faa-b6bf-329bf39fa1e4'
      useAppsStore.setState({
        items: [mkApp(appId, 'Project', { appCode } as Partial<AppRow>)],
      })
      render(<AppLibraryView />)
      expect(screen.getByText('Project')).toBeInTheDocument()
      const search = screen.getByLabelText('搜索应用')
      for (const query of ['invalid-code', 'k7m2q9vx4n8o', '42', appId, 'f9168c5e']) {
        fireEvent.change(search, { target: { value: query } })
        expect(screen.queryByText('Project')).not.toBeInTheDocument()
        expect(screen.getByText('没有匹配的应用')).toBeInTheDocument()
      }
    },
  )

  it('search still matches the app type', () => {
    useAppsStore.setState({
      items: [mkApp('app-1', 'Alpha'), mkApp('app-2', 'Beta', { type: 'slides' })],
    })
    render(<AppLibraryView />)
    fireEvent.change(screen.getByLabelText('搜索应用'), { target: { value: '演示材料' } })
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
  })

  it('a search that matches nothing is not the same as having no apps', () => {
    render(<AppLibraryView />)
    fireEvent.change(screen.getByLabelText('搜索应用'), { target: { value: 'zzzz' } })
    expect(screen.getByText('没有匹配的应用')).toBeInTheDocument()
    expect(screen.queryByTestId('app-library-empty')).not.toBeInTheDocument()
  })

  it('pitches the first app when there is nothing to show', () => {
    useAppsStore.setState({ items: [], loading: false })
    render(<AppLibraryView />)
    expect(screen.getByTestId('app-library-empty')).toBeInTheDocument()
    expect(screen.getByText('说一句话，做一个团队用得上的应用')).toBeInTheDocument()
  })

  it('a type card opens the create form with that type preselected', () => {
    useAppsStore.setState({ items: [], loading: false })
    render(<AppLibraryView />)
    fireEvent.click(screen.getByTestId('app-empty-type-slides'))
    expect(useTabsStore.getState().tabs.some((tab) => tab.target === 'app-create')).toBe(true)
    expect(useCreateAppPresetStore.getState().preset).toEqual({ source: 'new', type: 'slides' })
  })

  it('the import link opens the create form on an import source', () => {
    useAppsStore.setState({ items: [], loading: false })
    render(<AppLibraryView />)
    fireEvent.click(screen.getByTestId('app-empty-import'))
    expect(useCreateAppPresetStore.getState().preset).toEqual({ source: 'import' })
  })

  it('an example opens a new chat with the request filled in, not sent', async () => {
    startPrefilled.mockResolvedValue(undefined)
    useAppsStore.setState({ items: [], loading: false })
    render(<AppLibraryView />)
    fireEvent.click(screen.getAllByTestId('empty-hero-idea')[0])
    await waitFor(() =>
      expect(startPrefilled).toHaveBeenCalledWith('帮我新建一个团队应用：做一个客户拜访登记表，按销售和月份汇总'),
    )
  })

  it('shows the loader only before the first list arrives', () => {
    useAppsStore.setState({ items: [], loading: true })
    const { container } = render(<AppLibraryView />)
    expect(container.querySelector('svg.animate-spin')).not.toBeNull()
  })
})
