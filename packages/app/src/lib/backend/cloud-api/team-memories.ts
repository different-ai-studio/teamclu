import type { CloudApiClient } from './http'

export type MemoryScope = 'team' | 'personal' | 'role'
export type MemoryCategory = 'rule' | 'glossary' | 'context' | 'pitfall' | 'preference'
export type MemoryStatus = 'active' | 'superseded' | 'archived'
export type CandidateTriggerSource =
  | 'explicit'
  | 'correction_agent'
  | 'correction_feedback'
  | 'manual_message'
  | 'dreaming'

export interface RedactionWarning {
  kind: string
  label: string
  count: number
}

export interface MemoryItem {
  id: string
  teamId: string
  scope: MemoryScope
  scopeTargetId: string | null
  category: MemoryCategory
  content: string
  status: MemoryStatus
  pinned: boolean
  validFrom: string
  validUntil: string | null
  supersededById: string | null
  provenance: {
    sourceSessionId: string | null
    sourceMessageId: string | null
    evidenceQuote?: string | null
    proposedByActorId: string
    confirmedByActorId: string | null
  }
  stats: {
    hitCount: number
    lastUsedAt: string | null
  }
  createdAt: string
  updatedAt: string
}

export interface MemoryCandidate {
  id: string
  teamId: string
  sessionId: string | null
  messageId: string | null
  triggerSource: CandidateTriggerSource
  scope: MemoryScope
  scopeTargetId: string | null
  category: MemoryCategory
  content: string
  evidenceQuote: string | null
  confidence: number | null
  suggestedSupersedeId: string | null
  suggestedSupersede: MemoryItem | null
  redactionWarnings: RedactionWarning[]
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  proposedByActorId: string
  reviewedByActorId: string | null
  committedMemoryId: string | null
  expiresAt: string
  createdAt: string
  updatedAt: string
}

export interface CoreMemoryBudget {
  pinnedTokenUsage: number
  tokenCount: number
  tokenBudget: number
  etag: string
}

export interface TeamMemoryListResponse {
  items: MemoryItem[]
  coreBudget: CoreMemoryBudget
}

export interface MemoryProposeInput {
  content: string
  scope?: 'team' | 'personal'
  category?: MemoryCategory
  triggerSource?: CandidateTriggerSource
  sessionId?: string | null
  messageId?: string | null
  evidenceQuote?: string | null
  confidence?: number | null
  reusable?: boolean
  autoApprove?: boolean
  pinned?: boolean
  suggestedSupersedeId?: string | null
}

export interface MemoryProposeResponse {
  action: 'noop' | 'committed' | 'candidate_created' | 'candidate_update'
  reason?: string
  matchedMemoryId?: string
  memory?: MemoryItem
  candidate: MemoryCandidate | null
  similarMemories: Array<{
    id: string
    content: string
    category: MemoryCategory
    scope: MemoryScope
    updatedAt: string
    similarity: number
  }>
}

export interface MemoryApproveInput {
  content?: string
  scope?: 'team' | 'personal'
  category?: MemoryCategory
  pinned?: boolean
  supersedeMemoryId?: string | null
  keepAsNew?: boolean
}

export interface TeamMemoriesBackend {
  propose(teamId: string, input: MemoryProposeInput): Promise<MemoryProposeResponse>
  listCandidates(
    teamId: string,
    query?: { sessionId?: string; status?: string },
  ): Promise<{ candidates: MemoryCandidate[] }>
  approveCandidate(
    teamId: string,
    candidateId: string,
    input?: MemoryApproveInput,
  ): Promise<{ memory: MemoryItem; supersededMemory: MemoryItem | null }>
  rejectCandidate(teamId: string, candidateId: string): Promise<{ ok: boolean; id: string }>
  getCore(
    teamId: string,
    query?: { maxTokens?: number; includePersonal?: boolean },
  ): Promise<{
    teamId: string
    etag: string
    text: string
    tokenCount: number
    pinnedTokenUsage: number
    tokenBudget: number
    totalActiveCount: number
    items: MemoryItem[]
  }>
  recall(
    teamId: string,
    input: {
      query: string
      sessionId?: string | null
      categories?: MemoryCategory[]
      limit?: number
      maxTokens?: number
    },
  ): Promise<{
    query: string
    personalIncluded: boolean
    tokenCount: number
    hits: Array<MemoryItem & { score: number }>
  }>
  recordCitations(
    teamId: string,
    input: { sessionId?: string | null; messageId?: string | null; memoryIds: string[] },
  ): Promise<{ ok: boolean; updated: number }>
  list(
    teamId: string,
    query?: {
      scope?: 'team' | 'personal'
      category?: MemoryCategory
      status?: MemoryStatus | 'all'
      pinned?: boolean
      q?: string
      limit?: number
    },
  ): Promise<TeamMemoryListResponse>
  create(
    teamId: string,
    input: {
      content: string
      scope?: 'team' | 'personal'
      category?: MemoryCategory
      pinned?: boolean
      sourceSessionId?: string | null
      sourceMessageId?: string | null
    },
  ): Promise<{ memory: MemoryItem; redactionWarnings: RedactionWarning[] }>
  get(
    teamId: string,
    memoryId: string,
  ): Promise<{
    memory: MemoryItem
    replaces: MemoryItem[]
    supersededBy: MemoryItem | null
  }>
  patch(
    teamId: string,
    memoryId: string,
    input: {
      content?: string
      scope?: 'team' | 'personal'
      category?: MemoryCategory
      pinned?: boolean
      status?: MemoryStatus
    },
  ): Promise<{ memory: MemoryItem }>
  archive(teamId: string, memoryId: string): Promise<{ ok: boolean; memory: MemoryItem }>
}

export function createTeamMemoriesModule(client: CloudApiClient): TeamMemoriesBackend {
  const base = (teamId: string) =>
    `/v1/teams/${encodeURIComponent(teamId)}/memories`

  return {
    propose: (teamId, input) => client.post(`${base(teamId)}/propose`, input),
    listCandidates: (teamId, query) => {
      const params = new URLSearchParams()
      if (query?.sessionId) params.set('sessionId', query.sessionId)
      if (query?.status) params.set('status', query.status)
      const qs = params.toString()
      return client.get(`${base(teamId)}/candidates${qs ? `?${qs}` : ''}`)
    },
    approveCandidate: (teamId, candidateId, input = {}) =>
      client.post(
        `${base(teamId)}/candidates/${encodeURIComponent(candidateId)}/approve`,
        input,
      ),
    rejectCandidate: (teamId, candidateId) =>
      client.post(
        `${base(teamId)}/candidates/${encodeURIComponent(candidateId)}/reject`,
        {},
      ),
    getCore: (teamId, query) => {
      const params = new URLSearchParams()
      if (query?.maxTokens) params.set('maxTokens', String(query.maxTokens))
      if (query?.includePersonal) params.set('includePersonal', 'true')
      const qs = params.toString()
      return client.get(`${base(teamId)}/core${qs ? `?${qs}` : ''}`)
    },
    recall: (teamId, input) => client.post(`${base(teamId)}/recall`, input),
    recordCitations: (teamId, input) => client.post(`${base(teamId)}/citations`, input),
    list: (teamId, query) => {
      const params = new URLSearchParams()
      if (query?.scope) params.set('scope', query.scope)
      if (query?.category) params.set('category', query.category)
      if (query?.status) params.set('status', query.status)
      if (query?.pinned !== undefined) params.set('pinned', String(query.pinned))
      if (query?.q) params.set('q', query.q)
      if (query?.limit) params.set('limit', String(query.limit))
      const qs = params.toString()
      return client.get(`${base(teamId)}${qs ? `?${qs}` : ''}`)
    },
    create: (teamId, input) => client.post(base(teamId), input),
    get: (teamId, memoryId) =>
      client.get(`${base(teamId)}/${encodeURIComponent(memoryId)}`),
    patch: (teamId, memoryId, input) =>
      client.patch(`${base(teamId)}/${encodeURIComponent(memoryId)}`, input),
    archive: (teamId, memoryId) =>
      client.delete(`${base(teamId)}/${encodeURIComponent(memoryId)}`),
  }
}
