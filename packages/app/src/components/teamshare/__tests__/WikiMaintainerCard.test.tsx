import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { WikiMaintainerCard } from '../WikiMaintainerCard'
import { useCurrentTeamStore } from '@/stores/current-team'

let canManageTeam = false

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key),
  }),
}))

vi.mock('@/lib/team/team-permissions', () => ({
  useTeamPermissions: () => ({
    role: canManageTeam ? 'admin' : 'member',
    isOwner: false,
    canManageTeam,
    canEditFiles: canManageTeam,
  }),
}))

const loadWikiSourceChanges = vi.hoisted(() =>
  vi.fn(async (): Promise<unknown> => null),
)

const hasUnselectedSessionConclusions = vi.hoisted(() => vi.fn(async () => false))

vi.mock('../WikiMaintainerRunSheet', () => ({
  WikiMaintainerRunSheet: ({ open }: { open: boolean }) =>
    open ? <div role="dialog">Maintain wiki dialog</div> : null,
}))

vi.mock('@/lib/knowledge/wiki-maintainer-client', () => ({
  discoverWikiSourceDirectories: () =>
    Promise.resolve({
      directories: [{ path: 'documents/handbook/', label: 'handbook' }],
      unsupported: [],
    }),
  loadWikiCompilerModels: () =>
    Promise.resolve([{ id: 'glm-4.6', name: '标准' }]),
  adoptExistingWiki: vi.fn(),
  hasUnselectedSessionConclusions,
  loadWikiSourceChanges,
  loadWikiMaintenanceBootstrap: () =>
    Promise.resolve({
      sourceDirectories: [],
      compilerModel: '',
      checkpointModel: '',
      needsAdopt: false,
      recoveredSummary: null,
    }),
  pickSavedCompilerModel: (saved: string, models: { id: string }[]) =>
    (saved && models.some((model) => model.id === saved) ? saved : models[0]?.id) ?? '',
  prepareWikiMaintenance: vi.fn(),
  publishWikiMaintenance: vi.fn(),
  cancelWikiMaintenance: vi.fn(),
}))

describe('WikiMaintainerCard', () => {
  it('shows members a read-only explanation without maintenance controls', () => {
    canManageTeam = false
    useCurrentTeamStore.setState({
      team: { id: '11111111-1111-4111-8111-111111111111', name: 't', slug: 't' },
    } as never)

    render(<WikiMaintainerCard />)
    expect(screen.getByText('LLM Wiki')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Maintain Wiki' })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('guides an admin to Documents when no Wiki has been published', () => {
    canManageTeam = true
    useCurrentTeamStore.setState({
      team: { id: '11111111-1111-4111-8111-111111111111', name: 't', slug: 't' },
    } as never)

    render(<WikiMaintainerCard published={false} />)
    expect(screen.getByTestId('wiki-maintainer-hint')).toHaveTextContent(
      'No Wiki yet. Put policies, processes and FAQs into folders under Documents, then use Maintain Wiki to compile and publish.',
    )
    expect(screen.getByRole('button', { name: 'Maintain Wiki' })).toBeTruthy()
  })

  it('tells a member the Wiki is not published yet', () => {
    canManageTeam = false
    useCurrentTeamStore.setState({
      team: { id: '11111111-1111-4111-8111-111111111111', name: 't', slug: 't' },
    } as never)

    render(<WikiMaintainerCard published={false} />)
    expect(screen.getByTestId('wiki-maintainer-hint')).toHaveTextContent(
      'The team has not published a Wiki yet. It appears under wiki/ once an owner or admin compiles it from Documents.',
    )
  })

  it('keeps the usual hint once a Wiki is published', () => {
    canManageTeam = true
    useCurrentTeamStore.setState({
      team: { id: '11111111-1111-4111-8111-111111111111', name: 't', slug: 't' },
    } as never)

    render(<WikiMaintainerCard published />)
    expect(screen.getByTestId('wiki-maintainer-hint')).toHaveTextContent(
      'Choose folders or files, review the result, then publish. Wiki pages stay read-only.',
    )
  })

  it('lets an owner or admin open the single maintenance flow', async () => {
    canManageTeam = true
    useCurrentTeamStore.setState({
      team: { id: '11111111-1111-4111-8111-111111111111', name: 't', slug: 't' },
    } as never)

    render(<WikiMaintainerCard />)
    fireEvent.click(screen.getByRole('button', { name: 'Maintain Wiki' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Maintain wiki dialog')
    expect(screen.queryByTestId('wiki-maintainer-toggle')).toBeNull()
  })

  it('tells a maintainer that the documents moved on since the last compile', async () => {
    canManageTeam = true
    loadWikiSourceChanges.mockResolvedValueOnce({ added: 0, changed: 2, deleted: 1 })
    render(<WikiMaintainerCard published />)
    expect(await screen.findByTestId('wiki-source-changes')).toBeTruthy()
  })

  it('points out session conclusions the Wiki is not compiled from', async () => {
    canManageTeam = true
    hasUnselectedSessionConclusions.mockResolvedValueOnce(true)
    render(<WikiMaintainerCard published />)
    expect(await screen.findByTestId('wiki-conclusions-left-out')).toBeTruthy()
  })

  it('does not compare sources for members', () => {
    canManageTeam = false
    loadWikiSourceChanges.mockClear()
    render(<WikiMaintainerCard published />)
    expect(loadWikiSourceChanges).not.toHaveBeenCalled()
  })
})
