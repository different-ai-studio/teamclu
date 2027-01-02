import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const h = vi.hoisted(() => ({
  searchDocuments: vi.fn(),
  fetchDocuments: vi.fn(),
  selectFile: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: unknown) => (typeof fallback === 'string' ? fallback : _key),
  }),
}))
const toastError = vi.fn()
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: (...args: unknown[]) => toastError(...args) },
}))
vi.mock('@/lib/daemon/daemon-local-client', () => ({
  searchDocuments: h.searchDocuments,
  fetchDocuments: h.fetchDocuments,
}))
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: vi.fn(async () => false) }))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: { selectFile: typeof h.selectFile }) => unknown) =>
    sel({ selectFile: h.selectFile }),
}))

import { DocumentsSearchResults } from '../DocumentsSearchResults'

describe('DocumentsSearchResults', () => {
  beforeEach(() => {
    h.searchDocuments.mockReset()
    h.fetchDocuments.mockReset()
    h.selectFile.mockReset()
    toastError.mockReset()
  })

  it('renders snippets and opens a materialized hit', async () => {
    h.searchDocuments.mockResolvedValue({
      results: [
        {
          path: 'documents/手册/leave.md',
          name: 'leave.md',
          folder: 'documents/手册',
          snippet: '请假需要提前三天申请',
          matchKind: 'content',
          materialized: true,
          score: 40,
        },
      ],
      indexed: 1,
      query: '请假',
    })
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="请假" />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('documents-search-hit')).toBeTruthy()
    })
    expect(screen.getByText('leave.md')).toBeTruthy()
    expect(screen.getByText('请假')).toBeTruthy()
    fireEvent.click(screen.getByTestId('documents-search-hit'))
    await waitFor(() => {
      expect(h.selectFile).toHaveBeenCalledWith('/sync/documents/手册/leave.md')
    })
    expect(h.fetchDocuments).not.toHaveBeenCalled()
  })

  it('downloads a lazy hit before opening it', async () => {
    h.searchDocuments.mockResolvedValue({
      results: [
        {
          path: 'documents/hr/合同.pdf',
          name: '合同.pdf',
          folder: 'documents/hr',
          snippet: 'documents/hr/合同.pdf · 未下载',
          matchKind: 'filename',
          materialized: false,
          score: 80,
        },
      ],
      indexed: 1,
      query: '合同',
    })
    h.fetchDocuments.mockResolvedValue(1)
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="合同" />,
    )
    await waitFor(() => {
      expect(screen.getByText('未下载')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('documents-search-hit'))
    await waitFor(() => {
      expect(h.fetchDocuments).toHaveBeenCalledWith('team-1', ['documents/hr/合同.pdf'])
      expect(h.selectFile).toHaveBeenCalledWith('/sync/documents/hr/合同.pdf')
    })
  })

  it('shows an empty state when nothing matches', async () => {
    h.searchDocuments.mockResolvedValue({ results: [], indexed: 3, query: '没有' })
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="没有" />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('documents-search-empty')).toBeTruthy()
    })
  })

  it('does not claim there is no match while files are still being read', async () => {
    h.searchDocuments.mockResolvedValue({ results: [], indexed: 3, indexing: true, query: '没有' })
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="没有" />,
    )
    expect(await screen.findByTestId('documents-search-indexing')).toBeTruthy()
    expect(screen.queryByTestId('documents-search-empty')).toBeNull()
  })

  it('shows an error state when search fails', async () => {
    h.searchDocuments.mockRejectedValue(new Error('daemon offline'))
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="请假" />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('documents-search-error')).toBeTruthy()
    })
  })

  // The daemon answers 200 with a count of zero when the pull itself failed.
  it('does not open a lazy hit that did not arrive', async () => {
    h.searchDocuments.mockResolvedValue({
      results: [
        {
          path: 'documents/hr/合同.pdf',
          name: '合同.pdf',
          folder: 'documents/hr',
          snippet: '',
          matchKind: 'filename',
          materialized: false,
          score: 80,
        },
      ],
      indexed: 1,
      query: '合同',
    })
    h.fetchDocuments.mockResolvedValue(0)
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="合同" />,
    )
    fireEvent.click(await screen.findByTestId('documents-search-hit'))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(h.selectFile).not.toHaveBeenCalled()
  })

  it('does not open a lazy hit when download fails', async () => {
    h.searchDocuments.mockResolvedValue({
      results: [
        {
          path: 'documents/hr/合同.pdf',
          name: '合同.pdf',
          folder: 'documents/hr',
          snippet: 'documents/hr/合同.pdf · 未下载',
          matchKind: 'filename',
          materialized: false,
          score: 80,
        },
      ],
      indexed: 1,
      query: '合同',
    })
    h.fetchDocuments.mockRejectedValue(new Error('offline'))
    render(
      <DocumentsSearchResults teamId="team-1" documentsRoot="/sync/documents" query="合同" />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('documents-search-hit')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('documents-search-hit'))
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled()
    })
    expect(h.selectFile).not.toHaveBeenCalled()
  })
})
