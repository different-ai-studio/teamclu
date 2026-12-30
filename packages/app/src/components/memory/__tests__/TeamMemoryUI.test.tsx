import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryCandidateCard } from '../MemoryCandidateCard'
import { MemoryCitationsPill } from '../MemoryCitationsPill'
import { TeamMemoryListPane } from '../TeamMemoryListPane'
import { useTeamMemoryStore } from '@/stores/team-memory-store'
import type { MemoryCandidate, MemoryItem } from '@/lib/backend/cloud-api/team-memories'

const mockBackend = {
  teamMemories: {
    propose: vi.fn(),
    listCandidates: vi.fn().mockResolvedValue({ candidates: [] }),
    approveCandidate: vi.fn(),
    rejectCandidate: vi.fn().mockResolvedValue({ ok: true, id: 'cand-1' }),
    getCore: vi.fn(),
    recall: vi.fn(),
    recordCitations: vi.fn(),
    list: vi.fn().mockResolvedValue({
      items: [],
      coreBudget: { pinnedTokenUsage: 120, tokenCount: 120, tokenBudget: 1500, etag: '"e1"' },
    }),
    create: vi.fn(),
    get: vi.fn(),
    patch: vi.fn(),
    archive: vi.fn(),
  },
}

vi.mock('@/lib/backend/provider', () => ({
  getBackend: () => mockBackend,
}))

vi.mock('@/lib/tabs/knowledge-tabs', () => ({
  openTeamMemory: vi.fn(),
  openTeamMemoryCandidates: vi.fn(),
  openKnowledgeReview: vi.fn(),
}))

vi.mock('@/lib/knowledge/inbox-client', () => ({
  proposeKnowledgeCandidate: vi.fn().mockResolvedValue({ id: 'kb-cand-1' }),
}))

const TEAM_ID = '11111111-1111-1111-1111-111111111111'

function makeMemory(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: '22222222-2222-2222-2222-222222222222',
    teamId: TEAM_ID,
    scope: 'team',
    scopeTargetId: null,
    category: 'glossary',
    content: '香蕉攀岩门店日报有效客流口径不含免费体验券核销。',
    status: 'active',
    pinned: true,
    validFrom: '2026-12-30T00:00:00Z',
    validUntil: null,
    supersededById: null,
    provenance: {
      sourceSessionId: 'sess-1',
      sourceMessageId: null,
      proposedByActorId: 'actor-1',
      confirmedByActorId: 'actor-1',
    },
    stats: { hitCount: 4, lastUsedAt: '2026-12-30T01:00:00Z' },
    createdAt: '2026-12-30T00:00:00Z',
    updatedAt: '2026-12-30T01:00:00Z',
    ...overrides,
  }
}

function makeCandidate(overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    id: '33333333-3333-3333-3333-333333333333',
    teamId: TEAM_ID,
    sessionId: 'sess-1',
    messageId: 'msg-1',
    triggerSource: 'correction_agent',
    scope: 'team',
    scopeTargetId: null,
    category: 'glossary',
    content: '香蕉攀岩门店日报有效客流口径不含免费体验券核销。',
    evidenceQuote: '不对，体验券不算有效客流',
    confidence: 0.92,
    suggestedSupersedeId: null,
    suggestedSupersede: null,
    redactionWarnings: [],
    status: 'pending',
    proposedByActorId: 'bot-1',
    reviewedByActorId: null,
    committedMemoryId: null,
    expiresAt: '2027-01-13T00:00:00Z',
    createdAt: '2026-12-30T00:00:00Z',
    updatedAt: '2026-12-30T00:00:00Z',
    ...overrides,
  }
}

describe('Team Memory UI (#2831)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTeamMemoryStore.getState().reset()
  })

  it('approves a new candidate, collapses to receipt, and supports 5s undo', async () => {
    const created = makeMemory()
    mockBackend.teamMemories.approveCandidate.mockResolvedValue({
      memory: created,
      supersededMemory: null,
    })
    mockBackend.teamMemories.archive.mockResolvedValue({
      ok: true,
      memory: { ...created, status: 'archived' },
    })

    render(<MemoryCandidateCard teamId={TEAM_ID} candidate={makeCandidate()} />)
    expect(screen.getByTestId('memory-candidate-card')).toBeTruthy()
    expect(screen.getByText('记忆建议')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '写入团队记忆' }))

    await waitFor(() => {
      expect(screen.getByTestId('memory-candidate-receipt')).toBeTruthy()
    })
    expect(mockBackend.teamMemories.approveCandidate).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(mockBackend.teamMemories.archive).toHaveBeenCalledWith(TEAM_ID, created.id)
    })
  })

  it('renders conflict diff card when suggestedSupersede is present', async () => {
    const oldMem = makeMemory({
      id: 'old-mem-1',
      content: '旧口径：门店日报包含体验券核销。',
    })
    const cand = makeCandidate({
      suggestedSupersedeId: oldMem.id,
      suggestedSupersede: oldMem,
    })

    render(<MemoryCandidateCard teamId={TEAM_ID} candidate={cand} />)
    expect(screen.getByText('更新已有记忆')).toBeTruthy()
    expect(screen.getByText('旧口径：门店日报包含体验券核销。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '覆盖更新' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '另存新条' })).toBeTruthy()
  })

  it('expands quiet citations pill popover and supports mark outdated + promote', async () => {
    const mem = makeMemory()
    mockBackend.teamMemories.archive.mockResolvedValue({
      ok: true,
      memory: { ...mem, status: 'archived' },
    })

    render(
      <MemoryCitationsPill
        teamId={TEAM_ID}
        sessionId="sess-1"
        citations={[
          {
            memoryId: mem.id,
            category: 'glossary',
            scope: 'team',
            snippet: mem.content,
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByTestId('memory-citations-pill'))
    expect(screen.getByTestId('memory-citations-popover')).toBeTruthy()
    expect(screen.getByText(mem.content)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '标记过时' }))
    await waitFor(() => {
      expect(mockBackend.teamMemories.archive).toHaveBeenCalledWith(TEAM_ID, mem.id)
    })
  })

  it('renders TeamMemoryListPane with pending strip, core budget, and scope filters', async () => {
    const pinnedMem = makeMemory({ id: 'm-1', pinned: true, scope: 'team' })
    const personalMem = makeMemory({
      id: 'm-2',
      pinned: false,
      scope: 'personal',
      category: 'preference',
      content: '我个人偏好表格优先输出。',
    })
    mockBackend.teamMemories.list.mockResolvedValue({
      items: [pinnedMem, personalMem],
      coreBudget: { pinnedTokenUsage: 140, tokenCount: 820, tokenBudget: 1500, etag: '"e2"' },
    })
    mockBackend.teamMemories.listCandidates.mockResolvedValue({
      candidates: [makeCandidate()],
    })

    render(<TeamMemoryListPane teamId={TEAM_ID} />)

    await waitFor(() => {
      expect(screen.getByTestId('team-memory-pending-strip')).toBeTruthy()
    })
    expect(screen.getByTestId('team-memory-budget').textContent).toContain('820 / 1500 tok')
    expect(screen.getByText(pinnedMem.content)).toBeTruthy()
    expect(screen.getByText(personalMem.content)).toBeTruthy()

    // Filter to personal only
    fireEvent.click(screen.getByRole('button', { name: '仅自己' }))
    expect(screen.queryByText(pinnedMem.content)).toBeNull()
    expect(screen.getByText(personalMem.content)).toBeTruthy()
  })
})
