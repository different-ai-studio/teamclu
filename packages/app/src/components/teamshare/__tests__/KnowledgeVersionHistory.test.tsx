/**
 * Version history is addressed by sync key (`knowledge/<rel>`), never by the
 * absolute path the tab carries. Asking the daemon for anything else returns
 * nothing, which looks like "this file has no history". The key is worked out
 * by the real function here: a mocked one hid a wrong root.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const { invoke, toastError } = vi.hoisted(() => ({ invoke: vi.fn(), toastError: vi.fn() }))
const SYNC_ROOT = '/home/u/.amuxd/teams/t1/shared/team-sync'

vi.mock('react-i18next', () => {
  const t = (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key)
  return { useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) }
})
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/components/version/use-local-file-text', () => ({ useLocalFileText: () => 'now' }))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: { team: { id: string } }) => unknown) => sel({ team: { id: 'team-1' } }),
}))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: { workspacePath: string }) => unknown) =>
    sel({ workspacePath: '/work' }),
}))
vi.mock('@/lib/team/team-skill-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/team/team-skill-paths')>()),
  globalTeamSyncShareRoot: async () => SYNC_ROOT,
  globalTeamKnowledgeShareDir: async () => `${SYNC_ROOT}/knowledge`,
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
    currentContent,
    notice,
    onRestore,
    hasSelection,
  }: {
    content: string | null
    currentContent?: string | null
    notice?: string | null
    onRestore: () => void
    hasSelection: boolean
  }) => (
    <div>
      <div data-testid="preview">{hasSelection ? (notice ?? content) : 'none'}</div>
      <div data-testid="current">{currentContent}</div>
      {hasSelection ? (
        <button type="button" onClick={onRestore}>
          restore
        </button>
      ) : null}
    </div>
  ),
}))

import { KnowledgeVersionHistory } from '../KnowledgeVersionHistory'

const NOTE = `${SYNC_ROOT}/knowledge/guides/setup.md`
const KEY = 'knowledge/guides/setup.md'

function answer(over: Record<string, (args: { path: string; ref?: string }) => unknown> = {}) {
  invoke.mockImplementation(async (cmd: string, args: { path: string; ref?: string }) => {
    if (over[cmd]) return over[cmd](args)
    if (cmd === 'team_file_versions') return { versions: [{ ref: 'v2' }, { ref: 'v1' }] }
    if (cmd === 'team_file_content') return { content: `text of ${args.ref}` }
    return undefined
  })
}

beforeEach(() => {
  invoke.mockReset()
  toastError.mockReset()
  answer()
})

describe('KnowledgeVersionHistory', () => {
  it.each([
    [NOTE, KEY],
    [`${SYNC_ROOT}/documents/hr/a.md`, 'documents/hr/a.md'],
    ['C:\\work\\main.ts', null],
  ])('asks for %s by its sync key', async (path, key) => {
    render(<KnowledgeVersionHistory path={path} />)
    if (key) {
      expect(await screen.findByText('v2')).toBeTruthy()
      expect(invoke).toHaveBeenCalledWith('team_file_versions', { teamId: 'team-1', path: key })
    } else {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(invoke).not.toHaveBeenCalled()
    }
  })

  it('shows the selected version, and restores it by sync key', async () => {
    render(<KnowledgeVersionHistory path={NOTE} />)
    fireEvent.click(await screen.findByText('v2'))
    await waitFor(() => expect(screen.getByTestId('preview')).toHaveTextContent('text of v2'))
    expect(screen.getByTestId('current')).toHaveTextContent('now')

    fireEvent.click(screen.getByRole('button', { name: 'restore' }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('team_restore_file_version', {
        teamId: 'team-1',
        path: KEY,
        ref: 'v2',
      }),
    )
  })

  it('drops a slow list that belongs to the document shown before', async () => {
    let answerFirst: (value: unknown) => void = () => {}
    answer({
      team_file_versions: ({ path }) =>
        path === KEY
          ? new Promise((resolve) => { answerFirst = resolve })
          : { versions: [{ ref: 'other' }] },
    })
    const view = render(<KnowledgeVersionHistory path={NOTE} />)
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    view.rerender(<KnowledgeVersionHistory path={`${SYNC_ROOT}/knowledge/b.md`} />)
    expect(await screen.findByText('other')).toBeTruthy()
    answerFirst({ versions: [{ ref: 'stale' }] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByText('stale')).toBeNull()
    expect(screen.getByText('other')).toBeTruthy()
  })

  it('says when the list, a version or a restore fails', async () => {
    const fail = () => { throw new Error('offline') }
    answer({ team_file_versions: fail })
    const view = render(<KnowledgeVersionHistory path={NOTE} />)
    expect(await screen.findByText(/Could not load the version history/)).toBeTruthy()
    view.unmount()

    answer({ team_file_content: fail, team_restore_file_version: fail })
    render(<KnowledgeVersionHistory path={NOTE} />)
    fireEvent.click(await screen.findByText('v2'))
    await waitFor(() =>
      expect(screen.getByTestId('preview')).toHaveTextContent('Could not load this version'),
    )
    fireEvent.click(screen.getByRole('button', { name: 'restore' }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
  })
})
