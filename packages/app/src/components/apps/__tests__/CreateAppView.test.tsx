import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { CreateAppView, isValidGitRemoteUrl } from '../CreateAppView'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useCreateAppPresetStore } from '@/lib/apps/create-app-preset'

const t = (_k: string, fallback?: string) => fallback ?? _k

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t }),
}))

// The name field is selected by role, not by placeholder copy: `t` is mocked
// to return the fallback string, so a placeholder reword breaks every test
// that reaches the form. It already did — this suite went red on the copy
// change in #626, not on a behaviour change.
const createMock = vi.fn()
const refreshLocalAppsMock = vi.fn()
const inspectDirMock = vi.fn()
const bindWorkdirMock = vi.fn()
const pickDirMock = vi.fn()
const closeCreateAppMock = vi.fn()
const listActorsMock = vi.fn()
const first = vi.hoisted(() => ({
  start: vi.fn(), notify: vi.fn(), load: vi.fn(), select: vi.fn(), filter: vi.fn(), switchTo: vi.fn(),
  items: [] as unknown[],
}))
vi.mock('@/lib/apps/app-session', () => ({ startAppFirstSession: first.start }))
vi.mock('@/lib/apps/app-session-notice', () => ({ notifyAppSessionFailure: first.notify }))
vi.mock('@/stores/ui', () => ({
  useUIStore: { getState: () => ({ setSidebarFilter: first.filter, switchToSession: first.switchTo }) },
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({ actors: { listTeamActorsForAppAccess: (...args: unknown[]) => listActorsMock(...args) } }),
}))

vi.mock('@/stores/apps-store', () => ({
  useAppsStore: {
    getState: () => ({
      create: createMock, refreshLocalApps: refreshLocalAppsMock, load: first.load, selectApp: first.select,
      recordAppSession: vi.fn(), items: first.items,
    }),
  },
}))

// The form lives in a tab now, so "close" is closing that tab.
vi.mock('@/lib/tabs/app-tabs', () => ({
  closeCreateApp: () => closeCreateAppMock(),
}))

vi.mock('@/lib/daemon/daemon-local-client', () => ({
  inspectDaemonDir: (...args: unknown[]) => inspectDirMock(...args),
  bindDaemonAppWorkdir: (...args: unknown[]) => bindWorkdirMock(...args),
}))

vi.mock('@/lib/utils', async () => {
  const actual = await vi.importActual<typeof import('@/lib/utils')>('@/lib/utils')
  return { ...actual, isTauri: () => true }
})

vi.mock('@/lib/workspace/safe-open-dialog', () => ({
  safeOpenDialog: (...args: unknown[]) => pickDirMock(...args),
}))

beforeEach(() => {
  createMock.mockReset()
  createMock.mockResolvedValue({ id: 'app-1', name: 'My app' })
  refreshLocalAppsMock.mockReset()
  refreshLocalAppsMock.mockResolvedValue(undefined)
  inspectDirMock.mockReset()
  bindWorkdirMock.mockReset()
  bindWorkdirMock.mockResolvedValue({ workdir: '/repo', gitRemoteUrl: null })
  pickDirMock.mockReset()
  closeCreateAppMock.mockReset()
  listActorsMock.mockReset()
  listActorsMock.mockResolvedValue([])
  useCurrentTeamStore.setState({ team: { id: 'team-1' } as never })
  useCreateAppPresetStore.setState({ preset: null, requestId: 0 })
})

/** The name input — the source-specific fields appear once a source is chosen. */
const nameField = () => screen.getByLabelText('Name')
const repoField = () => screen.getByLabelText('Repository URL')
// Matched on the Chinese fallbacks: `t` is mocked to return the fallback, and
// these rows carry Chinese ones to match the APP_TYPES rows beside them.
/** Switch to "clone from a git address", which reveals the repo field. */
const chooseRemoteSource = () =>
  fireEvent.click(screen.getByRole('radio', { name: /从 git 地址克隆/ }))
/** Switch to "use a directory on this machine", which reveals the picker. */
const chooseLocalSource = () =>
  fireEvent.click(screen.getByRole('radio', { name: /用本机已有的目录/ }))

describe('CreateAppView', () => {
  it('opens the new app and explains why its first session failed', async () => {
    const listed = { id: 'app-1', name: 'My app', environmentMode: 'pilot' }
    const failure = new Error('no branch')
    first.items = [listed]
    first.start.mockRejectedValueOnce(failure)
    createMock.mockResolvedValue({ id: 'app-1', name: 'My app', provisionStatus: 'ready' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<CreateAppView />)
    fireEvent.change(nameField(), { target: { value: 'My app' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(first.notify).toHaveBeenCalledWith(listed, failure))
    log.mockRestore()
    expect(first.load).toHaveBeenCalledWith('team-1', { force: true })
    expect(first.select).toHaveBeenCalledWith('app-1')
    expect(first.filter).toHaveBeenCalledWith({ kind: 'apps' })
    expect(first.switchTo).not.toHaveBeenCalled()
  })

  it('applies a preset type from the library empty state, once', async () => {
    useCreateAppPresetStore.getState().request({ source: 'new', type: 'data_app' })
    const { unmount } = render(<CreateAppView />)
    fireEvent.change(nameField(), { target: { value: 'Ledger' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock.mock.calls[0][0]).toMatchObject({ type: 'data_app' })
    // Consumed: the next plain open starts from the defaults again.
    expect(useCreateAppPresetStore.getState().preset).toBeNull()
    unmount()
  })

  it('an import preset lands on the local-directory source', () => {
    useCreateAppPresetStore.getState().request({ source: 'import' })
    render(<CreateAppView />)
    expect(screen.getByRole('radio', { name: /用本机已有的目录/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('submits trimmed name + literal type + default visibility, then closes', async () => {
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: '  My app  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith({
      teamId: 'team-1',
      name: 'My app',
      // Pinned deliberately: this is DEFAULT_APP_TYPE, and an unintended
      // change to it silently alters what every new app gets built as.
      // `fullstack_tanstack_postgres` is the legacy data_app id — the id
      // stored on apps created before the type split, never a new default.
      type: 'static_web',
      visibility: 'personal',
      // No repo typed → null, not undefined: "seed from the template" is a
      // decision the create call states, not one the API infers.
      gitRemoteUrl: null,
      // Stated, not inferred: "the code is on this machine WITH a remote of its
      // own" is the one thing that stops the server provisioning a repo.
      localOnly: false,
      // Only set for a picked folder that has no remote to record.
      adoptLocalDir: null,
    })
    await waitFor(() => expect(closeCreateAppMock).toHaveBeenCalledTimes(1))
  })

  it('offers connected agents unchecked, and grants the ones the user checks', async () => {
    listActorsMock.mockResolvedValue([
      { id: 'agent-1', displayName: '小助手', actorType: 'agent', connected: true },
      { id: 'agent-2', displayName: '离线助手', actorType: 'agent', connected: false },
      { id: 'member-1', displayName: '同事', actorType: 'member', connected: true },
    ])
    render(<CreateAppView />)

    const box = await screen.findByTestId('create-app-grant-agent-agent-1')
    expect(box).not.toBeChecked()
    // Only connected agents: no offline agent, no people.
    expect(screen.queryByTestId('create-app-grant-agent-agent-2')).not.toBeInTheDocument()
    expect(screen.queryByTestId('create-app-grant-agent-member-1')).not.toBeInTheDocument()

    fireEvent.change(nameField(), { target: { value: 'Granted app' } })
    fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ grantActorIds: ['agent-1'] }))
  })

  it('sends no grants when no agent is checked', async () => {
    listActorsMock.mockResolvedValue([
      { id: 'agent-1', displayName: '小助手', actorType: 'agent', connected: true },
    ])
    render(<CreateAppView />)
    await screen.findByTestId('create-app-grant-agents')
    fireEvent.change(nameField(), { target: { value: 'Plain app' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock.mock.calls[0][0]).not.toHaveProperty('grantActorIds')
  })

  it('submit is disabled with an empty name', () => {
    render(<CreateAppView />)
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
  })

  it('submit is disabled without a team', () => {
    useCurrentTeamStore.setState({ team: null as never })
    render(<CreateAppView />)
    fireEvent.change(nameField(), { target: { value: 'My app' } })
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
  })

  it('submits team visibility when the team radio is selected', async () => {
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Shared app' } })
    fireEvent.click(screen.getByDisplayValue('team'))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ visibility: 'team', name: 'Shared app' }),
    )
  })

  it('keeps the form open and shows an error when create fails', async () => {
    createMock.mockRejectedValueOnce(new Error('boom'))
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'My app' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(screen.getByText(/boom/)).toBeInTheDocument())
    expect(closeCreateAppMock).not.toHaveBeenCalled()
  })

  it('cancel closes the tab without creating anything', () => {
    render(<CreateAppView />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(closeCreateAppMock).toHaveBeenCalledTimes(1)
    expect(createMock).not.toHaveBeenCalled()
  })

  it('passes an optional repo URL through, trimmed', async () => {
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Imported' } })
    chooseRemoteSource()
    fireEvent.change(repoField(), {
      target: { value: '  https://github.com/owner/repo.git  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ gitRemoteUrl: 'https://github.com/owner/repo.git' }),
    )
  })

  it('blocks submit on a repo URL git would not clone', async () => {
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Imported' } })
    chooseRemoteSource()
    fireEvent.change(repoField(), { target: { value: 'ext::sh -c whoami' } })

    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
    expect(repoField()).toHaveAttribute('aria-invalid', 'true')

    // Clearing it no longer falls back to a template app: the source is an
    // explicit choice now, and "clone from an address" with no address is
    // incomplete rather than a different kind of app.
    fireEvent.change(repoField(), { target: { value: '' } })
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()

    // Choosing the template source is what re-enables it.
    fireEvent.click(screen.getByRole('radio', { name: /新建一个/ }))
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  it('a folder that is not a repo is adopted, not refused', async () => {
    // It used to be a hard stop at the picker. A folder someone points at is as
    // often the thing they have been working on as it is a checkout, so the app
    // hosts it instead: a Gitea repo of its own, and the folder published into
    // it as it stands.
    pickDirMock.mockResolvedValue('/home/me/just-a-folder')
    inspectDirMock.mockResolvedValue({ isGitRepo: false, gitRemoteUrl: null })
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Mine' } })
    chooseLocalSource()
    fireEvent.click(screen.getByRole('button', { name: /选择一个 git 目录/ }))
    await waitFor(() => expect(screen.getByText(/还不是 git 仓库/)).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'imported',
        // NOT localOnly: the server has to provision a repo to publish into.
        localOnly: false,
        gitRemoteUrl: null,
        adoptLocalDir: '/home/me/just-a-folder',
      }),
    )
    // Binding moved inside `create`, because the seed resolves the app's
    // workdir from it — binding afterwards would publish an empty directory.
    expect(bindWorkdirMock).not.toHaveBeenCalled()
  })

  it('a repo with no remote is hosted rather than left on this machine', async () => {
    pickDirMock.mockResolvedValue('/home/me/unpushed')
    inspectDirMock.mockResolvedValue({ isGitRepo: true, gitRemoteUrl: null })
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Mine' } })
    chooseLocalSource()
    fireEvent.click(screen.getByRole('button', { name: /选择一个 git 目录/ }))
    await waitFor(() => expect(screen.getByText(/还没有远端/)).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ localOnly: false, adoptLocalDir: '/home/me/unpushed' }),
    )
  })

  it('a daemon that cannot check the directory is still a hard stop', async () => {
    // Without an answer there is no way to tell an existing repo from a folder,
    // and the two are handled differently — guessing would either refuse to
    // record a remote that exists or publish over one.
    pickDirMock.mockResolvedValue('/home/me/whatever')
    inspectDirMock.mockResolvedValue(null)
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Mine' } })
    chooseLocalSource()
    fireEvent.click(screen.getByRole('button', { name: /选择一个 git 目录/ }))

    await waitFor(() => expect(screen.getByText(/本机服务未连接/)).toBeInTheDocument())
    expect(createMock).not.toHaveBeenCalled()
  })

  it('a local checkout is created local-only and carries its own origin', async () => {
    pickDirMock.mockResolvedValue('/home/me/project')
    inspectDirMock.mockResolvedValue({
      isGitRepo: true,
      gitRemoteUrl: 'git@github.com:me/project.git',
    })
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Mine' } })
    chooseLocalSource()
    fireEvent.click(screen.getByRole('button', { name: /选择一个 git 目录/ }))
    await waitFor(() => expect(inspectDirMock).toHaveBeenCalledWith('/home/me/project'))

    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        // `imported`, not a picked type: an unknown type would be read as a
        // data app and demand a Postgres schema on first deploy.
        type: 'imported',
        localOnly: true,
        gitRemoteUrl: 'git@github.com:me/project.git',
      }),
    )
    await waitFor(() =>
      expect(bindWorkdirMock).toHaveBeenCalledWith('app-1', 'team-1', '/home/me/project'),
    )
  })

  it('a private https repo carries its credential beside the address', async () => {
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Private' } })
    chooseRemoteSource()
    fireEvent.change(repoField(), { target: { value: 'https://github.com/owner/private.git' } })
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: ' me ' } })
    fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'ghp_abc' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        gitRemoteUrl: 'https://github.com/owner/private.git',
        gitCredential: { username: 'me', token: 'ghp_abc' },
      }),
    )
  })

  it('a token pasted into the address is lifted out of it', async () => {
    // Cloned as typed, it would sit in .git/config in plain text, and the
    // server would strip it from the stored address so no teammate got it.
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Private' } })
    chooseRemoteSource()
    fireEvent.change(repoField(), {
      target: { value: 'https://me:ghp_abc@github.com/owner/private.git' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        gitRemoteUrl: 'https://github.com/owner/private.git',
        gitCredential: { username: 'me', token: 'ghp_abc' },
      }),
    )
  })

  it('a public https repo sends no credential at all', async () => {
    render(<CreateAppView />)

    fireEvent.change(nameField(), { target: { value: 'Public' } })
    chooseRemoteSource()
    fireEvent.change(repoField(), { target: { value: 'https://github.com/owner/repo.git' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock.mock.calls[0][0]).not.toHaveProperty('gitCredential')
  })

  it('an ssh address asks for no credential', () => {
    render(<CreateAppView />)

    chooseRemoteSource()
    fireEvent.change(repoField(), { target: { value: 'git@github.com:owner/repo.git' } })

    expect(screen.queryByLabelText('访问令牌')).toBeNull()
    expect(screen.getByText(/ssh key/)).toBeInTheDocument()
  })
})

describe('isValidGitRemoteUrl', () => {
  it('accepts what git treats as an address, and nothing else', () => {
    for (const ok of [
      '',
      '   ',
      'https://github.com/owner/repo.git',
      'http://git.internal/owner/repo',
      'ssh://git@github.com/owner/repo.git',
      'git://example.com/repo.git',
      'git@github.com:owner/repo.git',
    ]) {
      expect(isValidGitRemoteUrl(ok), ok).toBe(true)
    }
    for (const bad of [
      'ext::sh -c whoami',
      '--upload-pack=x',
      '/etc/passwd',
      'file:///etc/passwd',
      'https://example.com/repo .git',
    ]) {
      expect(isValidGitRemoteUrl(bad), bad).toBe(false)
    }
  })
})
