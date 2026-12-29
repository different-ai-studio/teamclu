/**
 * Version history is addressed by sync key (`knowledge/<rel>`), never by the
 * absolute path the tab carries. Asking the daemon for the absolute path
 * returns nothing, which looks like "this file has no history".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const selectFile = vi.fn()
const selectVersion = vi.fn()
const loadFileVersions = vi.fn()
const fetchVersionContent = vi.fn()
const restoreFileVersion = vi.fn()
const globalTeamKnowledgeShareDir = vi.fn()
const teamSyncKeyForPath = vi.fn()

let fileVersions: Array<{ ref: string; author: string | null; timestamp: string; deleted: boolean; message: string | null }> = []
let selectedRef: string | null = null
let loading = false

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'zh-CN' },
  }),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: { team: { id: string } }) => unknown) => sel({ team: { id: 'team-1' } }),
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: { workspacePath: string }) => unknown) =>
    sel({ workspacePath: '/work' }),
}))

vi.mock('@/lib/team/team-skill-paths', () => ({
  globalTeamKnowledgeShareDir: () => globalTeamKnowledgeShareDir(),
  teamSyncKeyForPath: (...args: unknown[]) => teamSyncKeyForPath(...args),
}))

vi.mock('@/stores/version-history', () => ({
  useVersionHistoryStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      fileVersions,
      selectedRef,
      loading,
      selectFile,
      selectVersion,
      loadFileVersions,
      fetchVersionContent,
      restoreFileVersion,
    }),
}))

vi.mock('@/components/version/VersionList', () => ({
  VersionList: ({
    versions,
    onSelect,
  }: {
    versions: Array<{ ref: string }>
    onSelect: (ref: string) => void
  }) => (
    <div>
      {versions.map((version) => (
        <button key={version.ref} type="button" onClick={() => onSelect(version.ref)}>
          {version.ref}
        </button>
      ))}
    </div>
  ),
}))

vi.mock('@/components/version/VersionPreview', () => ({
  VersionPreview: ({
    content,
    onRestore,
    hasSelection,
  }: {
    content: string | null
    onRestore: () => void
    hasSelection: boolean
  }) => (
    <div>
      <div data-testid="preview">{hasSelection ? content : 'none'}</div>
      {hasSelection ? (
        <button type="button" onClick={onRestore}>
          restore
        </button>
      ) : null}
    </div>
  ),
}))

import { KnowledgeVersionHistory } from '../KnowledgeVersionHistory'

const ABS = '/home/u/.amuxd/teams/t1/shared/team-sync/knowledge/guides/setup.md'

beforeEach(() => {
  selectFile.mockReset()
  selectVersion.mockReset()
  loadFileVersions.mockReset()
  fetchVersionContent.mockReset()
  restoreFileVersion.mockReset()
  globalTeamKnowledgeShareDir.mockReset()
  teamSyncKeyForPath.mockReset()
  fileVersions = [
    {
      ref: 'v2',
      author: 'alice',
      timestamp: '2026-12-22T00:00:00Z',
      deleted: false,
      message: null,
    },
  ]
  selectedRef = null
  loading = false
  globalTeamKnowledgeShareDir.mockResolvedValue(
    '/home/u/.amuxd/teams/t1/shared/team-sync/knowledge',
  )
  teamSyncKeyForPath.mockReturnValue('knowledge/guides/setup.md')
  loadFileVersions.mockResolvedValue(undefined)
  fetchVersionContent.mockResolvedValue('# 旧版\n')
  restoreFileVersion.mockResolvedValue(undefined)
})

describe('KnowledgeVersionHistory', () => {
  it('loads history by sync key once the knowledge root is known', async () => {
    render(<KnowledgeVersionHistory path={ABS} />)
    expect(screen.getByText('setup.md')).toBeTruthy()
    await waitFor(() =>
      expect(loadFileVersions).toHaveBeenCalledWith('team-1', 'knowledge/guides/setup.md'),
    )
    expect(selectFile).toHaveBeenCalledWith(ABS)
    expect(teamSyncKeyForPath).toHaveBeenCalledWith(
      ABS,
      expect.objectContaining({
        syncRoot: '/home/u/.amuxd/teams/t1/shared/team-sync/knowledge',
        workspacePath: '/work',
      }),
    )
  })

  it('does not ask the daemon for versions when the path is not a sync key', async () => {
    teamSyncKeyForPath.mockReturnValue(null)
    render(<KnowledgeVersionHistory path="/work/src/main.ts" />)
    await waitFor(() => expect(globalTeamKnowledgeShareDir).toHaveBeenCalled())
    expect(loadFileVersions).not.toHaveBeenCalled()
  })

  it('fetches the selected version and restores it by sync key', async () => {
    selectedRef = 'v2'
    render(<KnowledgeVersionHistory path={ABS} />)
    await waitFor(() =>
      expect(fetchVersionContent).toHaveBeenCalledWith(
        'team-1',
        'knowledge/guides/setup.md',
        'v2',
      ),
    )
    expect(await screen.findByTestId('preview')).toHaveTextContent('# 旧版')

    fireEvent.click(screen.getByRole('button', { name: 'restore' }))
    await waitFor(() =>
      expect(restoreFileVersion).toHaveBeenCalledWith(
        'team-1',
        'knowledge/guides/setup.md',
        'v2',
      ),
    )
  })
})
