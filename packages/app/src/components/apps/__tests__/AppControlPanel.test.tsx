import { useUIStore } from '@/stores/ui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { AppControlPanel, describeCodeVersion } from '../AppControlPanel'
import type { AppRow } from '@/lib/backend/types'

const backendMocks = vi.hoisted(() => ({
  listAppEnvironments: vi.fn(), getAppMainSession: vi.fn().mockResolvedValue(null),
  listAppAccess: vi.fn(),
  listAppDataTables: vi.fn(),
  listAppFiles: vi.fn(),
  getAppStorageUsage: vi.fn(),
  listAppCronJobs: vi.fn(),
  listAppEnv: vi.fn(),
  getGitHead: vi.fn(),
  getApp: vi.fn(),
}))

const tabMocks = vi.hoisted(() => ({
  openAppSettings: vi.fn(),
  openAppAccess: vi.fn(),
  openAppAuth: vi.fn(),
  openAppCron: vi.fn(),
  openAppData: vi.fn(),
  openAppDataTable: vi.fn(),
  openAppEnv: vi.fn(),
  openAppFiles: vi.fn(),
  openAppObservability: vi.fn(),
}))

const storeMocks = vi.hoisted(() => ({
  deployingIds: [] as string[],
  summaryRevision: 0,
  rename: vi.fn(),
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({ apps: backendMocks }),
}))

vi.mock('@/lib/tabs/app-tabs', () => tabMocks)

// Covered by their own tests; here they only need to be placed.
vi.mock('../AppDeployActions', () => ({ AppDeployActions: () => <div data-testid="app-deploy-actions" /> }))
vi.mock('../AppLocalPathRow', () => ({ AppLocalPathRow: () => <div data-testid="app-local-path" /> }))

vi.mock('@/lib/utils', () => ({
  isTauri: () => false,
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}))

vi.mock('@/stores/apps-store', () => ({
  appsCacheKey: () => "account",
  useAppsStore: (sel: (s: typeof storeMocks) => unknown) => sel(storeMocks),
  // Real behaviour, not a stub: the code-version line branches on it, and a
  // stub returning true would hide the imported-app case entirely.
  isGiteaManaged: (a: { gitAuthKind?: string | null }) => a.gitAuthKind === 'gitea_deploy_key',
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, string>) => {
      let text = fallback ?? key
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          text = text.replace(`{{${k}}}`, String(v))
        }
      }
      return text
    },
  }),
}))

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: toastMocks }))

const baseApp: AppRow = {
  id: 'app-1', environmentMode: 'legacy',
  teamId: 'team-1',
  name: 'Demo App',
  slug: 'demo-app',
  type: 'static_web',
  visibility: 'team',
  workspaceId: null,
  gitRemoteUrl: 'https://gitea/tc-app-1',
  gitAuthKind: 'gitea_deploy_key',
  gitCommitSha: null,
  runtime: 'node',
  authMode: 'none',
  oauthClientId: null,
  provisionStatus: 'ready',
  fcStatus: 'live',
  fcEndpoint: 'https://demo.fcapp.run',
  fcFunctionName: null,
  fcRegion: null,
  publicUrl: 'https://demo.apps.example.com',
  typePendingRedeploy: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
} as AppRow

describe('AppControlPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeMocks.deployingIds = []
    storeMocks.summaryRevision = 0
    backendMocks.listAppAccess.mockResolvedValue([
      {
        memberId: 'member-1',
        permissionLevel: 'write',
        grantedByMemberId: 'o',
        createdAt: 'x',
      },
      {
        memberId: 'member-2',
        permissionLevel: 'read',
        grantedByMemberId: 'o',
        createdAt: 'x',
      },
    ])
    backendMocks.listAppDataTables.mockResolvedValue({
      status: 'ok',
      tables: [{ name: 'orders' }, { name: 'users' }],
    })
    backendMocks.listAppFiles.mockResolvedValue({
      items: [{ path: 'a.csv', size: 10 }],
      nextCursor: null,
      canWrite: true,
    })
    backendMocks.getAppStorageUsage.mockResolvedValue({
      bytes: 2048,
      quotaBytes: null,
    })
    backendMocks.listAppCronJobs.mockResolvedValue([{ id: 'j1' }, { id: 'j2' }, { id: 'j3' }])
    backendMocks.listAppEnv.mockResolvedValue({
      items: [
        { key: 'LOG_LEVEL', isSecret: false, value: 'debug', updatedAt: 'x' },
        { key: 'STRIPE_KEY', isSecret: true, value: null, updatedAt: 'x' },
      ],
      canWrite: true,
    })
    backendMocks.getGitHead.mockResolvedValue({
      sha: 'a3f91c2ffff',
      branch: 'main',
      deployedSha: 'b7e2d10aaaa',
      undeployedCommits: 3,
    })
  })

  it('shows the HTTPS git address of a per-account app, and copies it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const url = 'https://git.example.com/o1/tc-app-1.git'
    render(<AppControlPanel app={{ ...baseApp, gitAccountAuth: true, gitHttpUrl: url }} />)
    expect(screen.getByTestId('app-git-url-value').textContent).toBe(url)
    await userEvent.click(screen.getByTestId('app-git-url-copy'))
    expect(writeText).toHaveBeenCalledWith(url)
  })

  it('shows no git address for an app still on SSH deploy keys', async () => {
    // Its checkout's origin is SSH; there is no address a terminal could use.
    render(<AppControlPanel app={{ ...baseApp, gitAccountAuth: false, gitHttpUrl: null }} />)
    expect(screen.queryByTestId('app-git-url')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('app-control-open-env').textContent).toContain('2 个变量'))
  })

  it('shows a count on every management row', async () => {
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => {
      expect(screen.getByTestId('app-control-open-access').textContent).toContain('2 位成员')
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('2 张表')
      expect(screen.getByTestId('app-control-open-files').textContent).toContain('1 个文件')
      expect(screen.getByTestId('app-control-open-cron').textContent).toContain('3 个任务')
      expect(screen.getByTestId('app-control-open-env').textContent).toContain('2 个变量')
    })
  })

  it('counts the secrets separately from the variables', async () => {
    // How much of an app's configuration is write-only is a different fact from
    // how much configuration there is.
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-env').textContent).toContain('1 个密钥'),
    )
  })

  it('leaves the secret clause off when there are none', async () => {
    backendMocks.listAppEnv.mockResolvedValue({
      items: [{ key: 'LOG_LEVEL', isSecret: false, value: 'debug', updatedAt: 'x' }],
      canWrite: true,
    })
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-env').textContent).toContain('1 个变量'),
    )
    // Not just "密钥" — the row's own label is 变量与密钥, so the assertion has to
    // be about the count clause rather than the word.
    expect(screen.getByTestId('app-control-open-env').textContent).not.toContain('个密钥')
  })

  it('says why there is nothing rather than showing a zero', async () => {
    // "0 tables" and "this app has no database" are different answers, and the
    // panel is the only place a reader sees them side by side.
    backendMocks.listAppDataTables.mockResolvedValue({ status: 'no_database' })
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => {
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('没有数据库')
    })
    expect(screen.getByTestId('app-control-open-data').textContent).not.toContain('0')
  })

  it('reports restricted access instead of zero members', async () => {
    // Null from listAppAccess is a 404: not visible, or not yours. Rendering
    // that as "0 members" would read as "nobody has access".
    backendMocks.listAppAccess.mockResolvedValue(null)
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => {
      expect(screen.getByTestId('app-control-open-access').textContent).toContain('仅创建者可见')
    })
  })

  it('one unreachable surface does not blank the others', async () => {
    backendMocks.listAppFiles.mockRejectedValue(new Error('storage not configured'))
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => {
      expect(screen.getByTestId('app-control-open-files').textContent).toContain('暂时读不到')
      expect(screen.getByTestId('app-control-open-cron').textContent).toContain('3 个任务')
      expect(screen.getByTestId('app-control-open-env').textContent).toContain('2 个变量')
    })
  })

  it('shows and opens completed rows while Git and attachment requests remain pending', async () => {
    backendMocks.getGitHead.mockReturnValue(new Promise(() => {}))
    backendMocks.listAppFiles.mockReturnValue(new Promise(() => {}))
    render(<AppControlPanel app={baseApp} />)

    await waitFor(() => {
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('2 张表')
      expect(screen.getByTestId('app-control-open-access').textContent).toContain('2 位成员')
      expect(screen.getByTestId('app-control-open-cron').textContent).toContain('3 个任务')
      expect(screen.getByTestId('app-control-open-env').textContent).toContain('2 个变量')
    })
    expect(screen.getByTestId('app-control-open-files').querySelector('svg.animate-spin')).not.toBeNull()
    await userEvent.setup().click(screen.getByTestId('app-control-open-data'))
    expect(tabMocks.openAppDataTable).toHaveBeenCalledWith(baseApp, 'orders')
  })

  it('keeps a failed row independent of a pending sibling', async () => {
    backendMocks.getGitHead.mockReturnValue(new Promise(() => {}))
    backendMocks.listAppFiles.mockRejectedValue(new Error('unavailable'))
    render(<AppControlPanel app={baseApp} />)

    await waitFor(() => {
      expect(screen.getByTestId('app-control-open-files').textContent).toContain('暂时读不到')
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('2 张表')
    })
    await userEvent.setup().click(screen.getByTestId('app-control-open-files'))
    expect(tabMocks.openAppFiles).toHaveBeenCalledWith(baseApp, '应用附件')
  })

  it('shows the attachment count before usage finishes', async () => {
    backendMocks.getAppStorageUsage.mockReturnValue(new Promise(() => {}))
    render(<AppControlPanel app={baseApp} />)

    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-files').textContent).toContain('1 个文件'),
    )
    await userEvent.setup().click(screen.getByTestId('app-control-open-files'))
    expect(tabMocks.openAppFiles).toHaveBeenCalledWith(baseApp, '应用附件')
  })

  it('ignores an old app response after switching apps', async () => {
    let releaseOld!: (value: unknown) => void
    backendMocks.listAppDataTables.mockImplementation((id: string) =>
      id === 'app-1'
        ? new Promise((resolve) => { releaseOld = resolve })
        : Promise.resolve({ status: 'ok', tables: [{ name: 'new_table' }] }),
    )
    const nextApp = { ...baseApp, id: 'app-2', name: 'Next App' }
    const { rerender } = render(<AppControlPanel app={baseApp} />)
    rerender(<AppControlPanel app={nextApp} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('1 张表'),
    )
    await act(async () => { releaseOld({ status: 'ok', tables: [{ name: 'old_a' }, { name: 'old_b' }] }) })
    expect(screen.getByTestId('app-control-open-data').textContent).toContain('1 张表')
    await userEvent.setup().click(screen.getByTestId('app-control-open-data'))
    expect(tabMocks.openAppDataTable).toHaveBeenCalledWith(nextApp, 'new_table')
  })

  it('ignores a response from before a summary refresh', async () => {
    let releaseOld!: (value: unknown) => void
    backendMocks.listAppDataTables
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve }))
      .mockResolvedValue({ status: 'ok', tables: [{ name: 'fresh' }] })
    const { rerender } = render(<AppControlPanel app={baseApp} />)
    storeMocks.summaryRevision += 1
    rerender(<AppControlPanel app={baseApp} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('1 张表'),
    )
    await act(async () => { releaseOld({ status: 'ok', tables: [{ name: 'old_a' }, { name: 'old_b' }] }) })
    expect(screen.getByTestId('app-control-open-data').textContent).toContain('1 张表')
    await userEvent.setup().click(screen.getByTestId('app-control-open-data'))
    expect(tabMocks.openAppDataTable).toHaveBeenCalledWith(baseApp, 'fresh')
  })

  it('opens the data browser without asking the server twice', async () => {
    // The summary already knows which tables exist; re-fetching on click would
    // put a round-trip between the press and the tab.
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('2 张表'),
    )
    backendMocks.listAppDataTables.mockClear()
    await userEvent.setup().click(screen.getByTestId('app-control-open-data'))

    expect(tabMocks.openAppDataTable).toHaveBeenCalledWith(baseApp, 'orders')
    expect(backendMocks.listAppDataTables).not.toHaveBeenCalled()
  })

  it('opens the SQL workbench when the app database has no tables', async () => {
    backendMocks.listAppDataTables.mockResolvedValue({ status: 'ok', tables: [] })
    render(<AppControlPanel app={baseApp} />)

    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('0 张表'),
    )
    await userEvent.setup().click(screen.getByTestId('app-control-open-data'))
    expect(tabMocks.openAppData).toHaveBeenCalledWith(baseApp, '线上数据')
  })

  it('does not claim the data is unreadable while it is still loading', async () => {
    // The row shows a spinner during the load; clicking it used to fire the
    // not-yet-decided reason text as a toast — a statement about a request that
    // had not come back.
    let release: (v: unknown) => void = () => {}
    backendMocks.listAppDataTables.mockReturnValue(
      new Promise((r) => {
        release = r
      }),
    )
    render(<AppControlPanel app={baseApp} />)

    await userEvent.setup().click(screen.getByTestId('app-control-open-data'))
    expect(toastMocks.info).not.toHaveBeenCalled()
    expect(tabMocks.openAppDataTable).not.toHaveBeenCalled()

    release({ status: 'ok', tables: [{ name: 'orders' }] })
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-data').textContent).toContain('1 张表'),
    )
  })

  it('carries deploy, preview, uninstall and the local path', async () => {
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => expect(backendMocks.listAppCronJobs).toHaveBeenCalled())
    expect(screen.getByTestId('app-deploy-actions')).toBeInTheDocument()
    expect(screen.getByTestId('app-local-path')).toBeInTheDocument()
  })

  it.each([false, true])('keeps the overview only when pinned (%s)', async (pinned) => {
    const { appControlPanelOpen, sessionDrawerPinned } = useUIStore.getState()
    try {
      useUIStore.setState({ appControlPanelOpen: true, sessionDrawerPinned: pinned })
      render(<AppControlPanel app={baseApp} />)
      const settings = screen.getByTestId('app-control-open-settings')
      expect(settings).toHaveTextContent('更多')
      await userEvent.click(settings)
      expect(useUIStore.getState().appControlPanelOpen).toBe(pinned)
    } finally {
      useUIStore.setState({ appControlPanelOpen, sessionDrawerPinned })
    }
  })

  it('opens the matching tab from each row', async () => {
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => expect(backendMocks.listAppCronJobs).toHaveBeenCalled())
    const user = userEvent.setup()

    // Settings live on their own tab now; the panel carries none of the controls.
    expect(screen.queryByTestId('app-control-type')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(screen.getByTestId('app-control-open-settings'))
    expect(tabMocks.openAppSettings).toHaveBeenCalledWith(baseApp, '应用设置')

    await user.click(screen.getByTestId('app-control-open-access'))
    expect(tabMocks.openAppAccess).toHaveBeenCalledWith(baseApp, '协作权限')

    await user.click(screen.getByTestId('app-control-open-auth'))
    expect(tabMocks.openAppAuth).toHaveBeenCalledWith(baseApp, '应用权限')

    await user.click(screen.getByTestId('app-control-open-files'))
    expect(tabMocks.openAppFiles).toHaveBeenCalledWith(baseApp, '应用附件')

    await user.click(screen.getByTestId('app-control-open-cron'))
    expect(tabMocks.openAppCron).toHaveBeenCalledWith(baseApp, '定时任务')

    await user.click(screen.getByTestId('app-control-open-env'))
    expect(tabMocks.openAppEnv).toHaveBeenCalledWith(baseApp, '变量与密钥')

    await user.click(screen.getByTestId('app-control-open-observability'))
    expect(tabMocks.openAppObservability).toHaveBeenCalledWith(baseApp, 'Observability')
  })

  it('does not open an observability tab for an app that was never deployed', async () => {
    render(<AppControlPanel app={{ ...baseApp, fcStatus: null } as AppRow} />)
    const user = userEvent.setup()
    await user.click(screen.getByTestId('app-control-open-observability'))
    expect(tabMocks.openAppObservability).not.toHaveBeenCalled()
    expect(screen.getByTestId('app-control-open-observability').textContent).toContain('Not deployed')
    expect((screen.getByTestId('app-control-open-observability') as HTMLButtonElement).disabled).toBe(true)
  })

  it('renames on Enter and discards the draft on Escape', async () => {
    render(<AppControlPanel app={baseApp} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '重命名' }))
    await user.clear(screen.getByRole('textbox'))
    await user.type(screen.getByRole('textbox'), 'New name{Escape}')
    expect(storeMocks.rename).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '重命名' }))
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(baseApp.name)
    await user.clear(screen.getByRole('textbox'))
    await user.type(screen.getByRole('textbox'), 'New name{Enter}')
    await waitFor(() => expect(storeMocks.rename).toHaveBeenCalledWith(baseApp.id, 'New name'))
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('names the app permissions row by the wall that is actually up', async () => {
    const { rerender } = render(<AppControlPanel app={baseApp} />)
    expect(screen.getByTestId('app-control-open-auth').textContent).toContain('不需要登录')

    rerender(
      <AppControlPanel
        app={
          {
            ...baseApp,
            authMode: 'platform',
            authAudience: 'any',
            authScope: 'all',
            authRules: [{ path: '/admin', auth: 'required', roles: ['admin'] }],
          } as AppRow
        }
      />,
    )
    expect(screen.getByTestId('app-control-open-auth').textContent).toContain('需要登录 · 任意用户')
    expect(screen.getByTestId('app-control-open-auth').textContent).toContain('1 条页面规则')
    await waitFor(() => expect(screen.getByTestId('app-control-open-env').textContent).toContain('2 个变量'))
  })

  it('says how far behind the deployed commit is', async () => {
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() => {
      const line = screen.getByTestId('app-control-code-version').textContent!
      expect(line).toContain('b7e2d10') // deployed, short
      expect(line).toContain('main')
      expect(line).toContain('3')
    })
    expect(backendMocks.getGitHead).toHaveBeenCalledWith('app-1', {
      compare: true,
    })
  })

  it('does not ask the forge about an app whose repo is not ours', async () => {
    render(<AppControlPanel app={{ ...baseApp, gitAuthKind: null } as AppRow} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-code-version').textContent).toContain('外部仓库'),
    )
    expect(backendMocks.getGitHead).not.toHaveBeenCalled()
  })

  it('marks the file count as a floor when there is another page', async () => {
    backendMocks.listAppFiles.mockResolvedValue({
      items: Array.from({ length: 100 }, (_, i) => ({
        path: `f${i}`,
        size: 1,
      })),
      nextCursor: 'more',
      canWrite: true,
    })
    render(<AppControlPanel app={baseApp} />)
    await waitFor(() =>
      expect(screen.getByTestId('app-control-open-files').textContent).toContain('100+'),
    )
  })

  describe('describeCodeVersion', () => {
    const gitea = {
      gitAuthKind: 'gitea_deploy_key',
      gitCommitSha: null,
      fcStatus: 'live',
    } as any
    const head = (over: Record<string, unknown> = {}) =>
      ({
        sha: 'a3f91c2ffff',
        branch: 'main',
        deployedSha: 'b7e2d10aaaa',
        undeployedCommits: 3,
        ...over,
      }) as any

    it('counts the commits when the forge could compare them', () => {
      const out = describeCodeVersion(gitea, head())
      expect(out.vars).toEqual({ sha: 'b7e2d10', branch: 'main', count: 3 })
    })

    it('says up to date when the deployed commit is the head', () => {
      const out = describeCodeVersion(gitea, head({ undeployedCommits: 0 }))
      expect(out.key).toBe('apps.controlPanel.codeVersionUpToDate')
    })

    it('treats an identical sha as up to date even without a count', () => {
      // A server that did not compare still leaves the two shas comparable, and
      // "we did not count" must not read as "there are changes".
      const out = describeCodeVersion(
        gitea,
        head({ deployedSha: 'a3f91c2ffff', undeployedCommits: null }),
      )
      expect(out.key).toBe('apps.controlPanel.codeVersionUpToDate')
    })

    it('admits it cannot count rather than guessing', () => {
      // A force-push past the deployed commit makes /compare 404. Saying
      // "up to date" there would be wrong in the direction that matters.
      const out = describeCodeVersion(gitea, head({ undeployedCommits: null }))
      expect(out.key).toBe('apps.controlPanel.codeVersionBehindUnknown')
    })

    it('distinguishes never-deployed from up-to-date', () => {
      const out = describeCodeVersion(gitea, head({ deployedSha: null }))
      expect(out.key).toBe('apps.controlPanel.codeVersionNeverDeployed')
      expect(out.vars).toEqual({ branch: 'main', head: 'a3f91c2' })
    })

    it("says the repo is somebody else's before it says anything else", () => {
      const out = describeCodeVersion(
        { gitAuthKind: null, gitCommitSha: null, fcStatus: 'live' } as any,
        head(),
      )
      expect(out.key).toBe('apps.controlPanel.codeVersionExternalRepo')
    })

    it('will not call an attempted commit "live" when the deploy did not land', () => {
      // apps.git_commit_sha is stamped when a deploy STARTS. On a failed build
      // the row names the commit that was attempted, not the one serving.
      const out = describeCodeVersion({ ...gitea, fcStatus: 'deploy_error' }, head())
      expect(out.key).toBe('apps.controlPanel.codeVersionNotLive')
      expect(out.vars).toEqual({
        sha: 'b7e2d10',
        branch: 'main',
        head: 'a3f91c2',
      })
    })

    it('says it cannot read the repo when the head never arrived', () => {
      const out = describeCodeVersion(gitea, null)
      expect(out.key).toBe('apps.controlPanel.codeVersionUnavailable')
    })
  })
})


it('shows the copy menu for an invited admin when the app list has no permission detail', async () => {
  const app = { ...baseApp, relationship: 'invited' } as AppRow
  backendMocks.getApp.mockResolvedValueOnce({ ...app, canManageDeployment: true })
  render(<AppControlPanel app={app} />)
  expect(await screen.findByRole('button', { name: 'apps.copy.actions' })).toBeVisible()
  expect(backendMocks.getApp).toHaveBeenCalledWith(app.id)
})

it('binds panel queries to the visible detail and ignores a late previous result', async () => {
  const app = { ...baseApp, environmentMode: 'multi' as const }
  backendMocks.listAppEnvironments.mockResolvedValue({
    items: ['test', 'prod'].map(id => ({ appEnvironmentId: id, lifecycle: 'active', name: id })),
    defaultEnvironmentId: 'test',
  })
  backendMocks.getApp.mockImplementation(async (_, target) => ({ ...app, ...target }))
  let resolve!: (value: unknown) => void
  backendMocks.listAppEnv.mockReturnValueOnce(new Promise(done => { resolve = done }))
    .mockResolvedValue({ items: [] })
  render(<AppControlPanel app={app} />)
  const prod = await screen.findByRole('tab', { name: 'prod' })
  await waitFor(() => expect(backendMocks.listAppEnv).toHaveBeenLastCalledWith({ appId: app.id, appEnvironmentId: 'test' }))
  const title = screen.getByRole('heading', { name: app.name })
  expect(title.compareDocumentPosition(prod) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(screen.getByText('apps.environmentPicker.releaseStatus')).toBeVisible()
  await userEvent.click(prod)
  await waitFor(() => expect(backendMocks.listAppDataTables).toHaveBeenLastCalledWith({ appId: app.id, appEnvironmentId: 'prod' }))
  await act(async () => resolve({ items: [{ key: 'STALE' }] }))
  expect(screen.getByText('0 个变量')).toBeTruthy()
})
