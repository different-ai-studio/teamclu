import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { KnowledgeReviewTab } from '../KnowledgeReviewTab'

const getKnowledgeCandidate = vi.fn()
const publishKnowledgeCandidate = vi.fn()
const isAlreadyExistsError = vi.fn(() => false)
const isNotDownloadedError = vi.fn(() => false)
const selectFile = vi.fn()
const openExternalRoot = vi.fn()
const workspaceState = {
  selectFile,
  openExternalRoot,
  externalTrees: {} as Record<string, unknown>,
}
const closeWhere = vi.fn()
const inboxLoad = vi.fn()
const inboxRemove = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}))

vi.mock('@/lib/knowledge/inbox-client', () => ({
  getKnowledgeCandidate: (...args: unknown[]) => getKnowledgeCandidate(...args),
  publishKnowledgeCandidate: (...args: unknown[]) => publishKnowledgeCandidate(...args),
  isAlreadyExistsError: (...args: unknown[]) => isAlreadyExistsError(...args),
  isNotDownloadedError: (...args: unknown[]) => isNotDownloadedError(...args),
}))

vi.mock('@/stores/tabs', () => ({
  useTabsStore: (sel: (s: { closeWhere: typeof closeWhere }) => unknown) =>
    sel({ closeWhere }),
}))

vi.mock('@/stores/knowledge-inbox', () => ({
  useKnowledgeInboxStore: {
    getState: () => ({ load: inboxLoad, remove: inboxRemove }),
  },
}))

vi.mock('@/stores/team-share-browser', () => ({
  useTeamShareBrowserStore: { getState: () => ({ syncRoot: '/sync' }) },
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: { getState: () => workspaceState },
}))

describe('KnowledgeReviewTab', () => {
  beforeEach(() => {
    getKnowledgeCandidate.mockReset()
    publishKnowledgeCandidate.mockReset()
    isAlreadyExistsError.mockReset()
    isAlreadyExistsError.mockReturnValue(false)
    isNotDownloadedError.mockReset()
    isNotDownloadedError.mockReturnValue(false)
    selectFile.mockReset()
    openExternalRoot.mockReset()
    openExternalRoot.mockImplementation(async (root: string) => {
      workspaceState.externalTrees[root] = []
    })
    workspaceState.externalTrees = {}
    closeWhere.mockReset()
    inboxLoad.mockReset()
    inboxRemove.mockReset()
    vi.mocked(toast.success).mockReset()
    vi.mocked(toast.error).mockReset()
    vi.mocked(toast.message).mockReset()
    getKnowledgeCandidate.mockResolvedValue({
      id: 'cand-1',
      teamId: 't',
      sessionId: 'sess-1',
      title: '对账口径',
      body: '以渠道单号为准\n\n## 结论\n\n- 以渠道单号为准\n\n## 后续\n\n- 补一条 runbook',
      suggestedPath: '20-domains/对账口径.md',
      source: 'session-header',
      createdAt: '2026-09-11T00:00:00Z',
      status: 'pending',
      summary: '以渠道单号为准',
      suggestions: [
        { id: 'd-1', kind: 'decision', text: '以渠道单号为准' },
        { id: 'f-1', kind: 'followup', text: '补一条 runbook' },
      ],
    })
  })

  it('lets the reviewer uncheck a suggestion and drops it from the body', async () => {
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    await screen.findByText('补一条 runbook')
    const boxes = screen.getAllByRole('checkbox')
    const followup = boxes.find((el) =>
      el.parentElement?.textContent?.includes('补一条 runbook'),
    )
    expect(followup).toBeTruthy()
    fireEvent.click(followup!)
    await waitFor(() => {
      expect((screen.getByRole('textbox', { name: '正文' }) as HTMLTextAreaElement).value).not.toContain(
        '补一条 runbook',
      )
    })
  })

  it('shows the 资料库 path when the candidate came from a document', async () => {
    getKnowledgeCandidate.mockResolvedValue({
      id: 'cand-1',
      teamId: 't',
      sessionId: '',
      title: '合同',
      body: '来自资料库 documents/hr/合同.pdf',
      suggestedPath: '20-domains/合同.md',
      source: 'document',
      documentPath: 'documents/hr/合同.pdf',
      createdAt: '2026-09-11T00:00:00Z',
      status: 'pending',
      summary: '来自资料库 documents/hr/合同.pdf',
      suggestions: [],
    })
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    expect(await screen.findByText('来自资料 {{path}}')).toBeTruthy()
  })

  it('does not overwrite a hand-edited body until rewrite is clicked', async () => {
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    const textarea = (await screen.findByRole('textbox', { name: '正文' })) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '人手改过的正文' } })
    const followup = screen.getAllByRole('checkbox').find((el) =>
      el.parentElement?.textContent?.includes('补一条 runbook'),
    )
    fireEvent.click(followup!)
    expect(textarea.value).toBe('人手改过的正文')
    fireEvent.click(screen.getByRole('button', { name: '按所选建议重写正文' }))
    expect(textarea.value).not.toContain('人手改过的正文')
    expect(textarea.value).not.toContain('补一条 runbook')
    expect(textarea.value).toContain('以渠道单号为准')
  })

  it('publishes the reviewed title, body, and path, then reloads the inbox', async () => {
    publishKnowledgeCandidate.mockResolvedValue({ path: 'documents/会话结论/对账口径.md' })
    inboxLoad.mockResolvedValue(undefined)
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    await screen.findByDisplayValue('对账口径')

    fireEvent.click(screen.getByRole('button', { name: '存进资料库' }))
    await waitFor(() => expect(publishKnowledgeCandidate).toHaveBeenCalledTimes(1))
    expect(publishKnowledgeCandidate).toHaveBeenCalledWith(
      'cand-1',
      expect.objectContaining({
        title: '对账口径',
        path: 'documents/会话结论/对账口径.md',
        overwrite: false,
      }),
    )
    expect(openExternalRoot).toHaveBeenCalledTimes(1)
    expect(openExternalRoot).toHaveBeenCalledWith('/sync/documents')
    expect(selectFile).toHaveBeenCalledWith('/sync/documents/会话结论/对账口径.md')
    expect(openExternalRoot.mock.invocationCallOrder[0]).toBeLessThan(
      selectFile.mock.invocationCallOrder[0],
    )
    expect(inboxLoad).toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalled()
    expect(closeWhere).toHaveBeenCalled()
  })

  it('does not register the documents root again when it is already open', async () => {
    workspaceState.externalTrees = { '/sync/documents': [] }
    publishKnowledgeCandidate.mockResolvedValue({ path: 'documents/会话结论/对账口径.md' })
    inboxLoad.mockResolvedValue(undefined)
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    fireEvent.click(await screen.findByRole('button', { name: '存进资料库' }))
    await waitFor(() =>
      expect(selectFile).toHaveBeenCalledWith('/sync/documents/会话结论/对账口径.md'),
    )
    expect(openExternalRoot).not.toHaveBeenCalled()
  })

  it('refuses to publish when the path is blank', async () => {
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    const path = await screen.findByDisplayValue('documents/会话结论/对账口径.md')
    fireEvent.change(path, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: '存进资料库' }))
    expect(publishKnowledgeCandidate).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })

  it('refuses a session conclusion outside a library folder', async () => {
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    const path = await screen.findByDisplayValue('documents/会话结论/对账口径.md')
    for (const value of ['对账口径.md', 'documents/对账口径.md']) {
      fireEvent.change(path, { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: '存进资料库' }))
    }
    expect(publishKnowledgeCandidate).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(2)
  })

  it('still writes a draft distilled from a document into the vault', async () => {
    getKnowledgeCandidate.mockResolvedValue({
      id: 'cand-1',
      teamId: 't',
      sessionId: '',
      title: '合同',
      body: '要点',
      suggestedPath: '合同.md',
      source: 'document',
      createdAt: '2026-09-11T00:00:00Z',
      status: 'pending',
    })
    publishKnowledgeCandidate.mockResolvedValue({ path: '合同.md' })
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    fireEvent.click(await screen.findByRole('button', { name: '写入知识库' }))
    await waitFor(() => expect(selectFile).toHaveBeenCalledWith('/sync/knowledge/合同.md'))
    expect(openExternalRoot).toHaveBeenCalledTimes(1)
    expect(openExternalRoot).toHaveBeenCalledWith('/sync/knowledge')
    expect(publishKnowledgeCandidate).toHaveBeenCalledWith(
      'cand-1',
      expect.objectContaining({ path: '合同.md' }),
    )
  })

  it('says so when the name is taken by a file that is only in the cloud', async () => {
    publishKnowledgeCandidate.mockRejectedValue(new Error('not downloaded'))
    isNotDownloadedError.mockReturnValue(true)
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    fireEvent.click(await screen.findByRole('button', { name: '存进资料库' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('还没下载到本机')),
    )
    expect(closeWhere).not.toHaveBeenCalled()
  })

  it('asks the reviewer to tick overwrite when the target page already exists', async () => {
    publishKnowledgeCandidate.mockRejectedValue(new Error('already exists'))
    isAlreadyExistsError.mockReturnValue(true)
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    await screen.findByDisplayValue('对账口径')
    fireEvent.click(screen.getByRole('button', { name: '存进资料库' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(closeWhere).not.toHaveBeenCalled()
    expect(inboxLoad).not.toHaveBeenCalled()
  })

  it('discards the candidate and closes the tab', async () => {
    inboxRemove.mockResolvedValue(undefined)
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    await screen.findByDisplayValue('对账口径')
    fireEvent.click(screen.getByRole('button', { name: '丢弃' }))
    await waitFor(() => expect(inboxRemove).toHaveBeenCalledWith('cand-1'))
    expect(closeWhere).toHaveBeenCalled()
  })

  it('later closes the tab without discarding the draft', async () => {
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    await screen.findByDisplayValue('对账口径')
    fireEvent.click(screen.getByRole('button', { name: '稍后' }))
    expect(closeWhere).toHaveBeenCalled()
    expect(inboxRemove).not.toHaveBeenCalled()
    expect(publishKnowledgeCandidate).not.toHaveBeenCalled()
  })

  it('tells the reviewer when the page stayed local because team storage is full', async () => {
    publishKnowledgeCandidate.mockResolvedValue({
      path: '20-domains/对账口径.md',
      teamSync: 'quota-exceeded',
      teamSyncNote: 'team storage is full',
    })
    inboxLoad.mockResolvedValue(undefined)
    render(<KnowledgeReviewTab candidateId="cand-1" />)
    await screen.findByDisplayValue('对账口径')
    fireEvent.click(screen.getByRole('button', { name: '存进资料库' }))
    await waitFor(() => expect(toast.message).toHaveBeenCalled())
    expect(toast.success).not.toHaveBeenCalled()
  })
})
