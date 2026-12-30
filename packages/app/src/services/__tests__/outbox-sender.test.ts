import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  mqttPublish: vi.fn(),
  insertOutgoingMessage: vi.fn(),
  upsertOutbox: vi.fn(),
  deleteOutbox: vi.fn(),
  listAllOutbox: vi.fn(),
  maybeAutoTitleSessionFromFirstMessage: vi.fn().mockResolvedValue(true),
  isTauri: vi.fn(() => false),
  getLocalDaemonActorId: vi.fn(async () => null as string | null),
  bumpSessionListLastMessage: vi.fn(),
  markSessionViewed: vi.fn().mockResolvedValue(undefined),
  listParticipants: vi.fn(),
}))

vi.mock('@/lib/mqtt/mqtt-bridge', () => ({
  mqttPublish: mocks.mqttPublish,
}))

vi.mock('@/lib/session/session-auto-title', () => ({
  maybeAutoTitleSessionFromFirstMessage: mocks.maybeAutoTitleSessionFromFirstMessage,
}))

vi.mock('@/lib/session/session-list-preview', () => ({
  bumpSessionListLastMessage: mocks.bumpSessionListLastMessage,
}))

vi.mock('@/stores/session-list-store', () => ({
  useSessionListStore: {
    getState: () => ({
      markSessionViewed: mocks.markSessionViewed,
    }),
  },
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock('@/lib/daemon/daemon-agent-admin', () => ({
  getLocalDaemonActorId: () => mocks.getLocalDaemonActorId(),
}))

vi.mock('@/lib/backend', () => {
  class BackendError extends Error {
    category: string
    operation: string

    constructor(args: { category: string; operation: string; message: string }) {
      super(args.message)
      this.name = 'BackendError'
      this.category = args.category
      this.operation = args.operation
    }
  }

  return {
    BackendError,
    getBackend: () => ({
      messages: {
        insertOutgoingMessage: mocks.insertOutgoingMessage,
      },
      sessionMembers: {
        listParticipants: (...args: unknown[]) => mocks.listParticipants(...args),
      },
    }),
  }
})

vi.mock('@/lib/teamclu/ensure-agent-runtime', () => ({
  ensureAgentRuntimesForSession: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/teamclu/resolve-runtime-start-workspace', () => ({
  resolveSessionWorkspaceHintForRuntimeStart: vi.fn().mockResolvedValue(''),
}))

vi.mock('@/lib/cache/local-cache', () => ({
  upsertOutbox: mocks.upsertOutbox,
  deleteOutbox: mocks.deleteOutbox,
  listAllOutbox: mocks.listAllOutbox,
}))

describe('outbox sender', () => {
  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    mocks.mqttPublish.mockResolvedValue(undefined)
    mocks.insertOutgoingMessage.mockResolvedValue({})
    mocks.upsertOutbox.mockResolvedValue(undefined)
    mocks.deleteOutbox.mockResolvedValue(undefined)
    mocks.listAllOutbox.mockResolvedValue([])
    mocks.isTauri.mockReturnValue(false)
    mocks.getLocalDaemonActorId.mockResolvedValue(null)
    mocks.listParticipants.mockResolvedValue([
      { id: 'agent-1', actor_type: 'agent' },
      { id: 'agent-local', actor_type: 'agent' },
    ])
  })

  afterEach(async () => {
    const { stopOutboxSender } = await import('../outbox-sender')
    stopOutboxSender()
  })

  it('persists the selected message model and does not publish on session/live', async () => {
    const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    useOutboxStore.setState({
      byId: {
        'msg-1': {
          messageId: 'msg-1',
          teamId: 'team-1',
          sessionId: 'sess-1',
          senderActorId: 'member-1',
          content: 'hello daemon',
          model: 'opencode/qwen3.6-plus-free',
          mentionActorIds: ['agent-1'],
          displayMentionActorIds: ['agent-1'],
          attachmentUrls: [],
          workspaceIdHint: 'ws-from-enqueue',
          state: 'pending',
          attemptCount: 0,
          lastAttemptAt: null,
          nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
          lastError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
    })

    startOutboxSender()

    await vi.waitFor(() => {
      expect(mocks.insertOutgoingMessage).toHaveBeenCalled()
    })

    expect(mocks.insertOutgoingMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'msg-1',
        teamId: 'team-1',
        sessionId: 'sess-1',
        senderActorId: 'member-1',
        content: 'hello daemon',
        model: 'opencode/qwen3.6-plus-free',
        metadata: expect.objectContaining({
          mention_actor_ids: ['agent-1'],
          display_mention_actor_ids: ['agent-1'],
        }),
      }),
    )
    expect(mocks.maybeAutoTitleSessionFromFirstMessage).toHaveBeenCalledWith(
      'sess-1',
      'hello daemon',
    )
    expect(mocks.bumpSessionListLastMessage).toHaveBeenCalledWith(
      'sess-1',
      'hello daemon',
      expect.objectContaining({ markUnread: false }),
    )
    expect(mocks.markSessionViewed).toHaveBeenCalledWith('sess-1', 'msg-1')

    // The member ACL denies clients PUB on session/live; FC publishes the row.
    expect(mocks.mqttPublish).not.toHaveBeenCalled()
    // Runtime ensure runs after the insert as a best-effort, non-blocking
    // cold-start, so wait for it rather than asserting synchronously.
    await vi.waitFor(() => {
      expect(ensureAgentRuntimesForSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          teamId: 'team-1',
          agentActorIds: ['agent-1'],
          workspaceIdHint: 'ws-from-enqueue',
          reason: 'outbox_send',
        }),
      )
    })
  })

  it('tells the daemon when the message asks for the team library', async () => {
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')
    const now = new Date().toISOString()
    const entry = (messageId: string, content: string) => ({
      messageId,
      teamId: 'team-1',
      sessionId: 'sess-1',
      senderActorId: 'member-1',
      content,
      mentionActorIds: [],
      attachmentUrls: [],
      state: 'pending' as const,
      attemptCount: 0,
      lastAttemptAt: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
      lastError: null,
      createdAt: now,
      updatedAt: now,
    })
    useOutboxStore.setState({
      byId: { a: entry('a', '@知识库 年假怎么请'), b: entry('b', '年假怎么请') },
    })
    startOutboxSender()
    await vi.waitFor(() => expect(mocks.insertOutgoingMessage).toHaveBeenCalledTimes(2))
    const sent = Object.fromEntries(
      mocks.insertOutgoingMessage.mock.calls.map(([row]) => [row.id, row.metadata]),
    )
    expect(sent.a).toMatchObject({ knowledge: { requested: true } })
    expect(sent.b).not.toHaveProperty('knowledge')
  })

  it('carries the session permission so a remote cold start can use it', async () => {
    const { setSessionPermissionMode } = await import('@/lib/session/session-permission-mode')
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')
    setSessionPermissionMode('sess-full', 'fullAccess')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-full',
      teamId: 'team-1',
      sessionId: 'sess-full',
      senderActorId: 'member-1',
      content: 'check the logs',
      model: null,
      mentionActorIds: ['agent-1'],
      attachmentUrls: [],
    })
    startOutboxSender()

    await vi.waitFor(() => {
      expect(mocks.insertOutgoingMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'msg-full',
          metadata: expect.objectContaining({ permission_mode: 'full_access' }),
        }),
      )
    })
  })

  it('re-reads the roster when a mentioned agent is missing from the shared one', async () => {
    // An agent added from another client can be absent from a roster read a
    // moment earlier; dropping the mention there means its runtime never starts.
    mocks.listParticipants.mockImplementation(async (_sessionId: unknown, options?: unknown) =>
      (options as { fresh?: boolean } | undefined)?.fresh
        ? [{ id: 'agent-new', actor_type: 'agent' }]
        : [{ id: 'agent-1', actor_type: 'agent' }],
    )
    const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-new-agent',
      teamId: 'team-1',
      sessionId: 'sess-new',
      senderActorId: 'member-1',
      content: '@New agent please look',
      model: null,
      mentionActorIds: ['agent-new'],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      expect(ensureAgentRuntimesForSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-new', agentActorIds: ['agent-new'] }),
      )
    })
    expect(mocks.listParticipants).toHaveBeenCalledWith('sess-new', { fresh: true })
  })

  it('delivers even when the mentioned daemon runtime cannot be ensured', async () => {
    // Daemon offline / errored: ensuring its runtime rejects. Delivering the
    // human's message (the Cloud insert, which FC fans out to other members)
    // must NOT depend on that.
    const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
    vi.mocked(ensureAgentRuntimesForSession).mockRejectedValueOnce(
      new Error('daemon offline'),
    )

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-offline-daemon',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: '@Agent are you there',
      model: null,
      mentionActorIds: ['agent-1'],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      expect(mocks.insertOutgoingMessage).toHaveBeenCalled()
    })

    // And the message is considered delivered — an unreachable daemon does not
    // mark the human's message as failed/stuck.
    await vi.waitFor(() => {
      const entry = useOutboxStore.getState().byId['msg-offline-daemon']
      expect(entry.state).toBe('delivered')
      expect(entry.lastError).toBeNull()
    })
  })

  it('persists the message before ensuring the agent runtime', async () => {
    // Daemon catch-up after runtimeStart reads the persisted rows.
    const order: string[] = []
    mocks.insertOutgoingMessage.mockImplementation(async () => {
      order.push('insert')
    })
    const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
    vi.mocked(ensureAgentRuntimesForSession).mockImplementation(async () => {
      order.push('ensure')
    })

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-order',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: '@Agent hi',
      model: null,
      mentionActorIds: ['agent-1'],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      expect(order).toContain('insert')
      expect(order).toContain('ensure')
    })
    expect(order.indexOf('insert')).toBeLessThan(order.indexOf('ensure'))
  })

  it('retries agent-mentioned messages when the Cloud insert fails', async () => {
    mocks.insertOutgoingMessage.mockRejectedValue(new Error('network down'))

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-1',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: '@Agent hello',
      model: null,
      mentionActorIds: ['agent-1'],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      const entry = useOutboxStore.getState().byId['msg-1']
      expect(entry.state).toBe('pending')
      expect(entry.attemptCount).toBe(1)
      expect(entry.lastError).toMatch(/network down/)
    })
  })

  it('treats backend conflicts as already delivered messages', async () => {
    const { BackendError } = await import('@/lib/backend')
    mocks.insertOutgoingMessage.mockRejectedValueOnce(new BackendError({
      category: 'Conflict',
      operation: 'messages.insertOutgoingMessage',
      message: 'duplicate key',
    }))

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-conflict',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: 'already persisted',
      model: null,
      mentionActorIds: [],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      const entry = useOutboxStore.getState().byId['msg-conflict']
      expect(entry.state).toBe('delivered')
      expect(entry.lastError).toBeNull()
    })
  })

  it('stops at once when the server refuses the message, instead of retrying a no', async () => {
    // A session whose roster lost the sender answers 403 for every attempt, so
    // the backoff only bought ten minutes of spinner before the same answer.
    const { CloudApiError } = await import('@/lib/backend/cloud-api/http')
    mocks.insertOutgoingMessage.mockRejectedValue(
      new CloudApiError(
        403,
        'forbidden',
        'new row violates row-level security policy for table "messages"',
        null,
      ),
    )

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-refused',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: 'Hi here',
      model: null,
      mentionActorIds: [],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      const entry = useOutboxStore.getState().byId['msg-refused']
      expect(entry.state).toBe('failed')
    })
    const entry = useOutboxStore.getState().byId['msg-refused']
    expect(entry.attemptCount).toBe(1)
    expect(entry.nextAttemptAt).toBeNull()
    // The reason, not the Postgres sentence the user cannot act on.
    expect(entry.lastError).toContain('你不在这个会话里')
    expect(mocks.insertOutgoingMessage).toHaveBeenCalledTimes(1)
  })

  it('gives the typed text back and names the agent when its use policy leaves the sender out', async () => {
    const { CloudApiError } = await import('@/lib/backend/cloud-api/http')
    mocks.insertOutgoingMessage.mockRejectedValue(
      new CloudApiError(403, 'agent_not_permitted', "You don't have permission to use 销售助手", null, {
        agentIds: ['agent-sales'],
        agentNames: ['销售助手'],
      }),
    )

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { useComposerDraftStore } = await import('@/stores/composer-draft-store')
    const { rememberSentDraft, useAgentNotPermittedStore } = await import('@/stores/agent-not-permitted-store')
    const { startOutboxSender } = await import('../outbox-sender')

    useComposerDraftStore.getState().clear('session-1')
    rememberSentDraft('msg-not-permitted', '@销售助手 帮我查一下本季度的单子')
    await useOutboxStore.getState().enqueue({
      messageId: 'msg-not-permitted',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: '@销售助手 帮我查一下本季度的单子\n\n[mention instructions]',
      model: null,
      mentionActorIds: ['agent-sales'],
      attachmentUrls: [],
    })

    startOutboxSender()

    await vi.waitFor(() => {
      expect(useOutboxStore.getState().byId['msg-not-permitted'].state).toBe('failed')
    })
    const entry = useOutboxStore.getState().byId['msg-not-permitted']
    expect(entry.nextAttemptAt).toBeNull()
    expect(entry.lastError).toContain('销售助手')
    expect(mocks.insertOutgoingMessage).toHaveBeenCalledTimes(1)
    expect(useComposerDraftStore.getState().text('session-1')).toBe('@销售助手 帮我查一下本季度的单子')
    expect(useAgentNotPermittedStore.getState().bySession['session-1']).toEqual({
      messageId: 'msg-not-permitted',
      agentIds: ['agent-sales'],
      agentNames: ['销售助手'],
    })
  })

  it('does not overwrite what the user typed after a refused send', async () => {
    const { CloudApiError } = await import('@/lib/backend/cloud-api/http')
    mocks.insertOutgoingMessage.mockRejectedValue(
      new CloudApiError(403, 'agent_not_permitted', 'denied', null, { agentIds: ['agent-sales'], agentNames: ['销售助手'] }),
    )
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { useComposerDraftStore } = await import('@/stores/composer-draft-store')
    const { rememberSentDraft } = await import('@/stores/agent-not-permitted-store')
    const { startOutboxSender } = await import('../outbox-sender')

    useComposerDraftStore.getState().setText('session-2', 'something new')
    rememberSentDraft('msg-not-permitted-2', 'the refused one')
    await useOutboxStore.getState().enqueue({
      messageId: 'msg-not-permitted-2',
      teamId: 'team-1',
      sessionId: 'session-2',
      senderActorId: 'member-1',
      content: 'the refused one',
      model: null,
      mentionActorIds: ['agent-sales'],
      attachmentUrls: [],
    })
    startOutboxSender()

    await vi.waitFor(() => {
      expect(useOutboxStore.getState().byId['msg-not-permitted-2'].state).toBe('failed')
    })
    expect(useComposerDraftStore.getState().text('session-2')).toBe('something new')
  })

  it('kickOutboxSender flushes a pending row without waiting for the interval', async () => {
    vi.useFakeTimers()
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender, kickOutboxSender } = await import('../outbox-sender')

    startOutboxSender()
    // Consume the immediate start tick so the next flush must come from kick.
    await vi.advanceTimersByTimeAsync(0)

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-kick',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: 'kick me',
      model: null,
      mentionActorIds: [],
      attachmentUrls: [],
    })

    expect(mocks.insertOutgoingMessage).not.toHaveBeenCalled()

    kickOutboxSender()
    await vi.advanceTimersByTimeAsync(0)

    await vi.waitFor(() => {
      expect(mocks.insertOutgoingMessage).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'msg-kick' }),
      )
    })

    // Interval has not fired yet (TICK_MS = 1000).
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    vi.useRealTimers()
  })

  it('resolves workspaceIdHint during ensure when enqueue left it empty', async () => {
    const { resolveSessionWorkspaceHintForRuntimeStart } = await import(
      '@/lib/teamclu/resolve-runtime-start-workspace'
    )
    vi.mocked(resolveSessionWorkspaceHintForRuntimeStart).mockResolvedValueOnce('ws-from-outbox')

    const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-no-hint',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: '@Agent hi',
      model: null,
      mentionActorIds: ['agent-1'],
      attachmentUrls: [],
      workspaceIdHint: null,
    })

    startOutboxSender()

    await vi.waitFor(() => {
      expect(ensureAgentRuntimesForSession).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceIdHint: 'ws-from-outbox',
          reason: 'outbox_send',
        }),
      )
    })
    expect(resolveSessionWorkspaceHintForRuntimeStart).toHaveBeenCalled()
  })

  it('prefetches participants and workspace hint in parallel with Cloud insert while ensuring runtime strictly after insert', async () => {
    let releaseInsert!: () => void
    const insertDone = new Promise<void>((resolve) => {
      releaseInsert = resolve
    })
    let ensureCalledBeforeInsert = false
    let insertResolved = false

    mocks.insertOutgoingMessage.mockImplementationOnce(async () => {
      await insertDone
      insertResolved = true
    })

    const { resolveSessionWorkspaceHintForRuntimeStart } = await import(
      '@/lib/teamclu/resolve-runtime-start-workspace'
    )
    vi.mocked(resolveSessionWorkspaceHintForRuntimeStart).mockResolvedValueOnce('ws-parallel')

    const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
    vi.mocked(ensureAgentRuntimesForSession).mockImplementationOnce(async () => {
      if (!insertResolved) ensureCalledBeforeInsert = true
    })

    const { useOutboxStore } = await import('@/stores/outbox-store')
    const { startOutboxSender } = await import('../outbox-sender')

    await useOutboxStore.getState().enqueue({
      messageId: 'msg-parallel',
      teamId: 'team-1',
      sessionId: 'session-1',
      senderActorId: 'member-1',
      content: '@Agent parallel',
      model: null,
      mentionActorIds: ['agent-1'],
      attachmentUrls: [],
      workspaceIdHint: null,
    })

    startOutboxSender()

    // While Cloud insert is still pending, participant + workspace-hint prefetch must already have started!
    await vi.waitFor(() => {
      expect(mocks.listParticipants).toHaveBeenCalledWith('session-1')
      expect(resolveSessionWorkspaceHintForRuntimeStart).toHaveBeenCalled()
    })
    expect(ensureAgentRuntimesForSession).not.toHaveBeenCalled()

    releaseInsert()

    await vi.waitFor(() => {
      expect(ensureAgentRuntimesForSession).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceIdHint: 'ws-parallel' }),
      )
    })
    expect(ensureCalledBeforeInsert).toBe(false)
  })
})
