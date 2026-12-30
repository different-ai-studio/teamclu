import { createElement } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { buildStructuredMentionLines } from '@/lib/actor/outgoing-mention-content'
import { MessageKind } from '@/lib/proto/teamclu_pb'
import type { Message } from '@/lib/proto/teamclu_pb'
import type { OutboxEntry } from '@/stores/outbox-store'
import { useAppDeployRequestStore } from '../app-deploy-request-state'
import type { AppRow } from '@/lib/backend/types'
import en from '@/locales/en.json'
import zhCN from '@/locales/zh-CN.json'

const mocks = vi.hoisted(() => ({
  activeSessionId: null as string | null,
  getGitHead: vi.fn(), listAppEnvironments: vi.fn(), getApp: vi.fn(), binding: vi.fn(), open: vi.fn(),
  recordAppSession: vi.fn(),
  switchToSession: vi.fn(),
  ensureAppSession: vi.fn(),
  createAppSessionShell: vi.fn(),
  send: vi.fn(),
  mentions: vi.fn(),
  refreshApp: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))
vi.mock('@/lib/tabs/app-tabs', () => ({ openAppPreview: vi.fn() }))
vi.mock('@/components/apps/AppDeploymentControl', () => ({ AppDeploymentControl: () => null }))

vi.mock('@/lib/backend/provider', () => ({ getBackend: () => ({ apps: mocks }) }))
vi.mock('@/lib/i18n', () => ({
  default: {
    t: (_k: string, fallback: string, vars?: Record<string, string>) =>
      fallback.replace('{{name}}', vars?.name ?? ''),
  },
}))
vi.mock('@/stores/session-selection-store', () => ({
  useSessionSelectionStore: Object.assign(() => mocks.activeSessionId, { getState: () => ({ activeSessionId: mocks.activeSessionId }) }),
}))
const apps = createStore(() => ({
  items: [] as AppRow[],
  appIdBySessionId: {} as Record<string, string>,
  recordAppSession: mocks.recordAppSession,
  refreshApp: mocks.refreshApp,
}))
const outbox = createStore(() => ({ enqueue: vi.fn(), byId: {} as Record<string, Partial<OutboxEntry>> }))
const messages = createStore(() => ({ appendMessage: vi.fn(), messages: {} as Record<string, Partial<Message>[]> }))

vi.mock('@/stores/apps-store', () => ({ useAppsStore: apps }))
vi.mock('@/stores/outbox-store', () => ({ useOutboxStore: outbox }))
vi.mock('@/stores/session-message-store', () => ({ useSessionMessageStore: messages }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@/stores/ui', () => ({
  useUIStore: { getState: () => ({ switchToSession: mocks.switchToSession }) },
}))
vi.mock('@/lib/apps/app-session', () => ({
  ensureAppWorkBinding: mocks.binding, openAppSession: mocks.open,
  ensureAppSession: (...a: unknown[]) => mocks.ensureAppSession(...a),
  createAppSessionShell: (...a: unknown[]) => mocks.createAppSessionShell(...a),
}))
vi.mock('@/stores/auth-store', () => ({ useAuthStore: { getState: () => ({ session: { user: { id: 'user' } } }) } }))
vi.mock('@/stores/current-team', () => ({ useCurrentTeamStore: { getState: () => ({ team: { id: 't' } }) } }))
vi.mock('@/stores/session-list-store', () => ({ useSessionListStore: { getState: () => ({ rows: [] }) } }))
vi.mock('@/stores/engaged-agent-store', () => ({ useEngagedAgentStore: { getState: () => ({ get: () => null }) } }))
vi.mock('@/stores/session-store', () => ({ useSessionStore: { getState: () => ({}) } }))
vi.mock('@/lib/actor/current-actor', () => ({ resolveCurrentMemberActorId: async () => 'actor' }))
vi.mock('@/lib/actor/resolve-session-mention-ids', () => ({ resolveSessionMentionActorIds: mocks.mentions }))
vi.mock('@/lib/messages/send-path-resolve', () => ({ resolveAgentRuntimeIdsForSend: () => [] }))
vi.mock('@/lib/session/session-list-preview', () => ({ bumpSessionListLastMessage: vi.fn() }))
vi.mock('@/lib/session/session-send-agent', () => ({
  sendAgentPromptInActiveSession: (...a: unknown[]) => mocks.send(...a),
}))

import { deployPromptForApp, requestAgentDeploy } from '../app-deploy-prompt'

const app = { id: 'app-1', environmentMode: 'legacy', teamId: 't', name: ' Alpha ', updatedAt: '2026-12-15T00:00:00Z' } as AppRow

beforeEach(() => {
  vi.clearAllMocks()
  mocks.activeSessionId = null
  mocks.ensureAppSession.mockImplementation(async (row: AppRow, active: string | null) =>
    active && apps.getState().appIdBySessionId[active] === row.id ? active : null,
  )
  apps.setState({ items: [app], appIdBySessionId: {} })
  outbox.setState({ byId: {} })
  messages.setState({ messages: {} })
  mocks.refreshApp.mockResolvedValue(undefined)
  mocks.send.mockResolvedValue('msg-1')
  mocks.switchToSession.mockImplementation(async (id: string) => {
    mocks.activeSessionId = id
  })
})

afterEach(() => {
  // Complete any deployment left active by a send-routing test.
  apps.setState({ items: apps.getState().items.map(row => ({ ...row, fcStatus: 'building' })) })
  apps.setState({ items: apps.getState().items.map(row => ({ ...row, fcStatus: 'live' })) })
  vi.useRealTimers()
})

describe('deployPromptForApp', () => {
  it('names the app and the deploy tool', () => {
    const text = deployPromptForApp(app)
    expect(text).toContain('「Alpha」')
    expect(text).toContain('amuxd app deploy')
    expect(text).toBe(zhCN.apps.deployPrompt.replace('{{name}}', 'Alpha'))
    expect(text).toContain('若工作区干净且分支仅落后，建议运行 git pull --ff-only')
    expect(text).toContain('若有本地改动，先建议提交或暂存以保留改动')
    expect(text).toContain('若分支已分叉，建议手动处理分叉和冲突')
    expect(text).toContain('不要自动合并、变基或强推')
    expect(en.apps.deployPrompt).toContain('If the checkout is clean and only behind, suggest git pull --ff-only')
    expect(en.apps.deployPrompt).toContain('If there are local changes, first suggest saving them in a commit or stash')
    expect(en.apps.deployPrompt).toContain('If the branches have diverged, suggest reconciling them and resolving conflicts manually')
    expect(text).not.toContain('manage_app')
  })
})

describe('requestAgentDeploy', () => {
  it('sends the safe deployment instructions when the desktop button is clicked', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': app.id } })
    const { AppDeployActions } = await import('@/components/apps/AppDeployActions')
    render(createElement(AppDeployActions, { app: { ...app, provisionStatus: 'ready' } }))

    await userEvent.click(screen.getByTestId('app-deploy-actions-deploy'))

    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(
      expect.stringContaining('若工作区干净且分支仅落后，建议运行 git pull --ff-only'), expect.any(Function),
    ))
  })

  it('sends once for rapid requests from the app panel and a redeploy entry', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': 'app-1' } })

    await Promise.all([
      requestAgentDeploy(app),
      requestAgentDeploy({ ...app, envPendingRedeploy: true }),
    ])

    expect(mocks.send).toHaveBeenCalledTimes(1)
  })

  it('keeps the request pending after enqueue while the server is still idle', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': 'app-1' } })

    await requestAgentDeploy(app)
    await requestAgentDeploy({ ...app, authModePendingRedeploy: true })

    expect(mocks.send).toHaveBeenCalledTimes(1)
  })

  it('lets different apps enqueue independently to their own sessions', async () => {
    const other = { ...app, id: 'app-2', name: 'Beta' }
    apps.setState({ items: [app, other] })
    mocks.ensureAppSession.mockImplementation(async (row: AppRow) => row.id)
    const destinations: [string | null, string][] = []
    mocks.send.mockImplementation(async (prompt: string) => {
      destinations.push([mocks.activeSessionId, prompt.includes('Alpha') ? 'Alpha' : 'Beta'])
      return crypto.randomUUID()
    })

    await expect(Promise.all([requestAgentDeploy(app), requestAgentDeploy(other)]))
      .resolves.toEqual(['app-1', 'app-2'])
    expect(destinations).toEqual(expect.arrayContaining([['app-1', 'Alpha'], ['app-2', 'Beta']]))
  })

  it('releases the app to retry after an enqueue error', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': app.id } })
    mocks.send.mockRejectedValueOnce(new Error('enqueue failed'))

    await expect(requestAgentDeploy(app)).resolves.toBeNull()
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    await expect(requestAgentDeploy(app)).resolves.toBe('s-open')
    expect(mocks.send).toHaveBeenCalledTimes(2)
  })

  it('releases the app if the outbox cannot deliver the prompt', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': app.id } })
    await requestAgentDeploy(app)

    outbox.setState({ byId: { 'msg-1': { state: 'failed' } } })
    mocks.send.mockResolvedValueOnce('msg-2')
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    await expect(requestAgentDeploy(app)).resolves.toBe('s-open')
  })

  it.each(['live', 'deploy_error'])('allows retries after the server reaches %s', async fcStatus => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': app.id } })
    await requestAgentDeploy(app)
    apps.setState({ items: [{ ...app, fcStatus: 'building' }] })

    await expect(requestAgentDeploy(app)).resolves.toBeNull()
    expect(mocks.send).toHaveBeenCalledTimes(1)

    const completed = { ...app, fcStatus }
    apps.setState({ items: [completed] })
    await expect(requestAgentDeploy(completed)).resolves.toBe('s-open')
    expect(mocks.send).toHaveBeenCalledTimes(2)
  })

  it('keeps blocking while an older app snapshot briefly replaces a building row', async () => {
    const live = { ...app, fcStatus: 'live', updatedAt: '2026-12-15T10:00:00Z' }
    mocks.activeSessionId = 's-open'
    apps.setState({ items: [live], appIdBySessionId: { 's-open': app.id } })
    await requestAgentDeploy(live)

    apps.setState({ items: [{ ...live, fcStatus: 'building', updatedAt: '2026-12-15T10:00:01Z' }] })
    apps.setState({ items: [live] })
    await expect(requestAgentDeploy(live)).resolves.toBeNull()

    const completed = { ...live, updatedAt: '2026-12-15T10:00:02Z' }
    apps.setState({ items: [completed] })
    await expect(requestAgentDeploy(completed)).resolves.toBe('s-open')
  })

  it('recognizes a fast failed redeploy even when the previous deployment also failed', async () => {
    const previousFailure = {
      ...app,
      fcStatus: 'deploy_error',
      deployProgress: {
        attemptId: 'old-attempt',
        phase: 'failed',
        approval: 'unknown',
        startedAt: null,
        lastPublishedAt: null,
        lastPublishedRevision: null,
      },
    } satisfies AppRow
    mocks.activeSessionId = 's-open'
    apps.setState({ items: [previousFailure], appIdBySessionId: { 's-open': app.id } })
    await requestAgentDeploy(previousFailure)

    const preflight = {
      ...previousFailure,
      deployProgress: { ...previousFailure.deployProgress, attemptId: 'next-attempt', phase: 'preflight_pending' },
    } satisfies AppRow
    apps.setState({ items: [preflight] })
    await expect(requestAgentDeploy(preflight)).resolves.toBeNull()

    const failed: AppRow = { ...preflight, deployProgress: { ...preflight.deployProgress, phase: 'failed' } }
    apps.setState({ items: [failed] })
    await expect(requestAgentDeploy(failed)).resolves.toBe('s-open')
    expect(mocks.send).toHaveBeenCalledTimes(2)
  })

  it('polls until deployment completes even after leaving the app’s team', async () => {
    vi.useFakeTimers()
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': app.id } })
    await requestAgentDeploy(app)

    apps.setState({ items: [] })
    mocks.refreshApp.mockResolvedValueOnce({ ...app, fcStatus: 'building' })
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(requestAgentDeploy(app)).resolves.toBeNull()

    mocks.refreshApp.mockResolvedValueOnce({ ...app, fcStatus: 'live' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(useAppDeployRequestStore.getState().pendingByAppId[app.id]).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.refreshApp).toHaveBeenCalledTimes(2)
  })

  it('refreshes the app when the agent replies and allows retry if deployment never started', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': app.id } })
    mocks.refreshApp.mockResolvedValue(app)
    await requestAgentDeploy(app)

    messages.setState({ messages: {
      's-open': [{ kind: MessageKind.AGENT_REPLY, replyToMessageId: 'another-prompt' }],
    } })
    await expect(requestAgentDeploy(app)).resolves.toBeNull()

    messages.setState({ messages: {
      's-open': [{ kind: MessageKind.AGENT_REPLY, replyToMessageId: 'msg-1' }],
    } })
    await vi.waitFor(() => {
      expect(mocks.refreshApp).toHaveBeenCalledWith(app.id)
      expect(useAppDeployRequestStore.getState().pendingByAppId[app.id]).toBeUndefined()
    })
    await expect(requestAgentDeploy(app)).resolves.toBe('s-open')
  })

  describe('deploy cancellation in chat', () => {
    const deployment = { ...app, slug: 'alpha' }
    const deployMessage = {
      messageId: 'msg-1', kind: MessageKind.TEXT, senderActorId: 'requester',
      metadataJson: JSON.stringify({ mention_actor_ids: ['deploy-agent'] }),
    }
    const cancelMessage = {
      messageId: 'cancel-1', kind: MessageKind.TEXT, senderActorId: 'requester',
      content: '取消本轮 alpha 部署验收。请停止当前部署任务，不要运行部署、提交、推送或其他工具。只回复已取消。',
    }
    const acknowledgement = {
      kind: MessageKind.AGENT_REPLY, senderActorId: 'deploy-agent',
      replyToMessageId: 'cancel-1', content: '已取消。',
    }

    beforeEach(async () => {
      vi.useFakeTimers()
      mocks.activeSessionId = 's-open'
      apps.setState({ items: [deployment], appIdBySessionId: { 's-open': deployment.id } })
      mocks.refreshApp.mockResolvedValue(deployment)
      messages.setState({ messages: { 's-open': [deployMessage] } })
      await requestAgentDeploy(deployment)
    })

    it.each(['cancel-1', ''])('allows retry after the agent confirms cancellation (reply link %j)', async replyToMessageId => {
      messages.setState({ messages: {
        's-open': [deployMessage, cancelMessage, { ...acknowledgement, replyToMessageId }],
      } })
      await vi.waitFor(() => expect(useAppDeployRequestStore.getState().pendingByAppId[deployment.id]).toBeUndefined())
      mocks.send.mockResolvedValueOnce('msg-2')
      await expect(requestAgentDeploy(deployment)).resolves.toBe('s-open')
      expect(mocks.send).toHaveBeenCalledTimes(2)
    })

    it('reopens retry when the chat composer prefixes the cancellation with an agent mention', async () => {
      const addressing = buildStructuredMentionLines({ displayName: 'Dev QA Local' })
      const content = [...addressing, cancelMessage.content].join('\n\n')
      messages.setState({ messages: {
        's-open': [deployMessage, { ...cancelMessage, content }, acknowledgement],
      } })
      await vi.waitFor(() => expect(useAppDeployRequestStore.getState().pendingByAppId[deployment.id]).toBeUndefined())
      mocks.send.mockResolvedValueOnce('msg-2')
      await expect(requestAgentDeploy(deployment)).resolves.toBe('s-open')
      expect(mocks.send).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['an unrelated cancel command', { content: '取消下载。' }, {}],
      ['cancellation mentioned after an unrelated first clause', {
        content: [...buildStructuredMentionLines({ displayName: 'Dev QA Local' }), '取消下载。如何取消部署？'].join('\n\n'),
      }, {}],
      ['another app', { content: '取消本轮 beta 部署。' }, {}],
      ['a different requester', { senderActorId: 'other-user' }, {}],
      ['an acknowledgement from a different agent', {}, { senderActorId: 'other-agent' }],
      ['an acknowledgement linked to another message', {}, { replyToMessageId: 'other-1' }],
      ['a refusal to cancel', {}, { content: '未取消，部署正在继续。' }],
    ])('holds the request for %s', async (_label, commandPatch, replyPatch) => {
      messages.setState({ messages: {
        's-open': [deployMessage, { ...cancelMessage, ...commandPatch }, { ...acknowledgement, ...replyPatch }],
      } })
      await expect(requestAgentDeploy(deployment)).resolves.toBeNull()
      expect(mocks.refreshApp).not.toHaveBeenCalled()
      expect(mocks.send).toHaveBeenCalledTimes(1)
    })

    it('waits for a successful server read before reopening retry', async () => {
      mocks.refreshApp.mockResolvedValueOnce(undefined)
      messages.setState({ messages: { 's-open': [deployMessage, cancelMessage, acknowledgement] } })
      await vi.advanceTimersByTimeAsync(0)
      await expect(requestAgentDeploy(deployment)).resolves.toBeNull()

      await vi.advanceTimersByTimeAsync(5_000)
      mocks.send.mockResolvedValueOnce('msg-2')
      await expect(requestAgentDeploy(deployment)).resolves.toBe('s-open')
    })

    it('waits for the server to clear preflight before retry is allowed', async () => {
      mocks.refreshApp.mockResolvedValueOnce({
        ...deployment,
        deployProgress: { phase: 'preflight_pending', attemptId: 'attempt-1' },
      })
      messages.setState({ messages: { 's-open': [deployMessage, cancelMessage, acknowledgement] } })
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.refreshApp).toHaveBeenCalledWith(deployment.id)
      await expect(requestAgentDeploy(deployment)).resolves.toBeNull()

      await vi.advanceTimersByTimeAsync(5_000)
      mocks.send.mockResolvedValueOnce('msg-2')
      await expect(requestAgentDeploy(deployment)).resolves.toBe('s-open')
    })
  })

  it.each(['pilot', 'multi', 'removed', 'other team', 'other session', 'legacy'])(
    'checks the latest legacy destination after delayed mention resolution (%s)', async change => {
      const sender = await vi.importActual<typeof import('@/lib/session/session-send-agent')>('@/lib/session/session-send-agent')
      mocks.send.mockImplementationOnce(sender.sendAgentPromptInActiveSession)
      mocks.activeSessionId = 's-open'
      apps.setState({ appIdBySessionId: { 's-open': app.id } })
      let resume!: () => void
      mocks.mentions.mockReturnValueOnce(new Promise<string[]>(resolve => { resume = () => resolve([]) }))
      const pending = requestAgentDeploy(app)
      await waitFor(() => expect(mocks.mentions).toHaveBeenCalledOnce())
      if (change === 'pilot' || change === 'multi') apps.setState({ items: [{ ...app, environmentMode: change }] })
      if (change === 'removed') apps.setState({ items: [] })
      if (change === 'other team') apps.setState({ items: [{ ...app, teamId: 'other' }] })
      if (change === 'other session') mocks.activeSessionId = 's-other'
      resume()
      const result = await pending
      apps.setState({ items: [app] })
      const count = change === 'legacy' ? 1 : 0
      expect(messages.getState().appendMessage).toHaveBeenCalledTimes(count)
      expect(outbox.getState().enqueue).toHaveBeenCalledTimes(count)
      expect(result).toBe(count ? 's-open' : null)
    },
  )

  it('does not send an unscoped legacy prompt after pilot activation', async () => {
    mocks.activeSessionId = 's-open'
    mocks.ensureAppSession.mockImplementationOnce(async () => {
      apps.setState({ items: [{ ...app, environmentMode: 'pilot' }] })
      return 's-open'
    })
    await expect(requestAgentDeploy(app)).resolves.toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('sends into the open session when it belongs to this app', async () => {
    mocks.activeSessionId = 's-open'
    apps.setState({ appIdBySessionId: { 's-open': 'app-1' } })
    await expect(requestAgentDeploy(app)).resolves.toBe('s-open')
    expect(mocks.ensureAppSession).toHaveBeenCalledWith(app, 's-open')
    expect(mocks.switchToSession).not.toHaveBeenCalled()
    expect(mocks.send).toHaveBeenCalledWith(expect.stringContaining('amuxd app deploy'), expect.any(Function))
  })

  it("switches to the app's latest session when another one is open", async () => {
    mocks.activeSessionId = 's-other'
    mocks.ensureAppSession.mockResolvedValue('s-recent')
    await expect(requestAgentDeploy(app)).resolves.toBe('s-recent')
    expect(mocks.switchToSession).toHaveBeenCalledWith('s-recent', { keepSidebarFilter: true })
    expect(mocks.recordAppSession).toHaveBeenCalledWith('app-1', 's-recent')
    expect(mocks.send).toHaveBeenCalled()
  })

  it('does not create a shell when no deploy session is visible, even with concurrent requests', async () => {
    mocks.ensureAppSession.mockResolvedValue(null)
    mocks.createAppSessionShell.mockResolvedValue('s-new')
    await expect(Promise.all([requestAgentDeploy(app), requestAgentDeploy(app)]))
      .resolves.toEqual([null, null])
    expect(mocks.ensureAppSession).toHaveBeenCalledTimes(1)
    expect(mocks.createAppSessionShell).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledTimes(1)

    mocks.ensureAppSession.mockResolvedValue('s-explicit')
    await expect(requestAgentDeploy(app)).resolves.toBe('s-explicit')
  })

  it('does not send into a session the user moved away from', async () => {
    mocks.ensureAppSession.mockResolvedValue('s-recent')
    mocks.switchToSession.mockImplementation(async () => {
      mocks.activeSessionId = 's-elsewhere'
    })
    await expect(requestAgentDeploy(app)).resolves.toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.createAppSessionShell).not.toHaveBeenCalled()
  })
})

describe('scoped handoff', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const appEnvironmentId = '22222222-2222-4222-8222-222222222222'
  const row = { ...app, id, appEnvironmentId, environmentMode: 'multi', canManageDeployment: false, canDeploy: true, provisionStatus: 'ready',
    gitRemoteUrl: 'https://token@private.invalid', publicUrl: 'https://test.invalid?signature=secret' } as AppRow
  const pin = { appId: id, appEnvironmentId, repositoryId: 'github:9', branch: 'test', bindingRevision: '9007199254740993',
    commitSha: 'a'.repeat(40), treeSha: 'b'.repeat(40) }
  const target = { ...pin, sessionId: 's1', name: 'Test', formal: false, url: 'https://test.invalid/', current: () => true, owner: () => true, refresh: vi.fn() }
  beforeEach(() => {
    mocks.activeSessionId = 's1'
    mocks.getGitHead.mockResolvedValue({ sourcePin: pin, sha: pin.commitSha, branch: pin.branch })
    mocks.getApp.mockResolvedValue(row)
    mocks.listAppEnvironments.mockResolvedValue({ items: [{ ...pin, name: 'Test', lifecycle: 'active' }], defaultEnvironmentId: null })
    mocks.binding.mockResolvedValue(target)
  })
  it.each(['changed session', 'permission', 'revision', 'workspace', 'missing target'])('refuses %s', async reason => {
    if (reason === 'changed session') mocks.activeSessionId = 's2'
    if (reason === 'permission') mocks.getApp.mockResolvedValue({ ...row, canManageDeployment: true, canDeploy: false })
    if (reason === 'revision') mocks.getGitHead.mockResolvedValue({ sourcePin: { ...pin, bindingRevision: '4' } })
    if (reason === 'workspace') mocks.open.mockRejectedValueOnce(new Error('secret'))
    await requestAgentDeploy(row, reason === 'missing target' ? undefined : target)
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.toastError.mock.calls.flat().join(' ')).not.toContain('secret')
  })
  it('does not send after the target changes during session setup', async () => {
    let active = true
    mocks.open.mockImplementationOnce(async () => { active = false })
    expect(await requestAgentDeploy(row, { ...target, current: () => active })).toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('requires a new confirmation when HEAD advances while opening the workspace', async () => {
    const next = { ...pin, commitSha: 'f'.repeat(40) }
    mocks.open.mockImplementationOnce(async () => {
      mocks.getGitHead.mockResolvedValue({ sourcePin: next, branch: next.branch, sha: next.commitSha })
    })
    expect(await requestAgentDeploy(row, target)).toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalled()
  })

  it('requires scoped cancellation and acknowledgement to link to this exact request', async () => {
    const { hasConfirmedAppDeployCancellation } = await import('../app-deploy-cancellation')
    const deploy = { messageId: 'm', senderActorId: 'user', metadataJson: '{"mention_actor_ids":["agent"]}' }
    const cancel = { messageId: 'c', senderActorId: 'user', content: '取消部署', kind: MessageKind.TEXT, replyToMessageId: 'm' }
    const ack = { senderActorId: 'agent', content: '已取消', kind: MessageKind.AGENT_REPLY, replyToMessageId: 'c' }
    const confirmed = (request: string, command: string) => hasConfirmedAppDeployCancellation(
      [deploy, { ...cancel, replyToMessageId: request }, { ...ack, replyToMessageId: command }] as Message[], 'm', row)
    expect(confirmed('m', 'c')).toBe(true)
    expect(confirmed('old', 'c')).toBe(false)
    expect(confirmed('m', '')).toBe(false)
  })

  it('pins once, ignores late replies and other deployments, and clears only a correlated reply', async () => {
    const { deployRequestKey } = await import('../app-deploy-request-state')
    const key = deployRequestKey(id, appEnvironmentId, 's1')
    expect(key).not.toBe(deployRequestKey(id, appEnvironmentId, 's2'))
    await Promise.all([requestAgentDeploy(row, target), requestAgentDeploy(row, target)])
    expect(mocks.open).toHaveBeenCalledWith(row, 's1', true)
    expect(mocks.send).toHaveBeenCalledTimes(1)
    const prompt = mocks.send.mock.calls[0][0]
    for (const command of ['show', 'deploy']) expect(prompt).toContain(`amuxd app ${command} --id ${id} --environment-id ${appEnvironmentId}`)
    expect(prompt).toContain(`--expected-commit-sha ${pin.commitSha} --expected-binding-revision ${pin.bindingRevision}`)
    expect(prompt).toContain('github:9')
    expect(prompt).not.toMatch(/token|secret|signature/)
    const reply = (replyToMessageId: string) => messages.setState({ messages: { s1: [{ kind: MessageKind.AGENT_REPLY, replyToMessageId }] } })
    reply('old')
    apps.setState({ items: [{ ...row, appEnvironmentId: 'prod', fcStatus: 'live' }] })
    expect(useAppDeployRequestStore.getState().pendingByAppId[key]).toBe(true)
    reply('msg-1')
    await waitFor(() => expect(useAppDeployRequestStore.getState().pendingByAppId[key]).toBeUndefined())
    expect(mocks.refreshApp).not.toHaveBeenCalled()
    expect(target.refresh).toHaveBeenCalledOnce()
  })
})
