import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const api = vi.hoisted(() => ({
  listTeamDocumentTrash: vi.fn(),
  restoreTeamDocumentTrash: vi.fn(),
  purgeTeamDocumentTrash: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string }) =>
      typeof opts === 'string' ? opts : (opts?.defaultValue ?? key),
  }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ documentTrash: api }) }))
vi.mock('@/stores/oss-sync', () => ({ useOssSyncStore: (sel: any) => sel({ syncNow: vi.fn() }) }))
vi.mock('@/stores/workspace', () => ({ useWorkspaceStore: (sel: any) => sel({ refreshFileTree: vi.fn() }) }))

import { DocumentsRecycleBinDialog } from '../DocumentsRecycleBinDialog'

describe('DocumentsRecycleBinDialog', () => {
  beforeEach(() => {
    api.listTeamDocumentTrash.mockResolvedValue({
      retentionDays: 30,
      items: [
        {
          id: 't1',
          kind: 'file',
          path: 'documents/hr/a.pdf',
          name: 'a.pdf',
          size: 10,
          fileCount: 1,
          deletedAt: '2026-12-20T00:00:00Z',
          deletedBy: 'actor',
          expiresAt: '2027-01-20T00:00:00Z',
          fileIds: ['t1'],
        },
      ],
    })
    api.restoreTeamDocumentTrash.mockResolvedValue({
      restored: [{ id: 't1', originalPath: 'documents/hr/a.pdf', path: 'documents/hr/a.pdf', renamed: false }],
    })
    api.purgeTeamDocumentTrash.mockResolvedValue({ purged: 1 })
  })

  it('lists deleted items and restores one', async () => {
    render(<DocumentsRecycleBinDialog teamId="team-1" open onOpenChange={() => {}} />)
    expect(await screen.findByText('a.pdf')).toBeTruthy()
    fireEvent.click(screen.getByText('Restore'))
    await waitFor(() => {
      expect(api.restoreTeamDocumentTrash).toHaveBeenCalledWith('team-1', { ids: ['t1'] })
    })
  })

  it('empties the bin', async () => {
    render(<DocumentsRecycleBinDialog teamId="team-1" open onOpenChange={() => {}} />)
    await screen.findByText('a.pdf')
    fireEvent.click(screen.getByTestId('documents-recycle-bin-empty-action'))
    await waitFor(() => {
      expect(api.purgeTeamDocumentTrash).toHaveBeenCalledWith('team-1', { empty: true })
    })
  })
})
