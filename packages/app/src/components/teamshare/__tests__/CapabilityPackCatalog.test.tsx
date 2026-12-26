import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import type { CapabilityPack } from '@/lib/backend/cloud-api/capability-packs'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const permissions = vi.hoisted(() => ({ canManageTeam: false }))
vi.mock('@/lib/team/team-permissions', () => ({
  useTeamPermissions: () => permissions,
}))

const storeState = vi.hoisted(() => ({
  packs: {
    items: [] as CapabilityPack[],
    loading: false,
    loaded: true,
    error: null as string | null,
  },
  skillRegistry: [] as { slug: string; latestVersion: number | null }[],
  loadSection: vi.fn(),
  openDetail: vi.fn(),
  createCapabilityPack: vi.fn(),
}))

vi.mock('@/stores/team-share-browser', () => ({
  useTeamShareBrowserStore: (selector: (state: typeof storeState) => unknown) => selector(storeState),
}))

import { CapabilityPackCatalog } from '../CapabilityPackCatalog'

function catalogPack(slug: string, displayName: string): CapabilityPack {
  return {
    id: `id-${slug}`,
    teamId: 'team-1',
    slug,
    displayName,
    summary: 'summary',
    skills: [],
    connectors: [],
    installed: false,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
  }
}

describe('CapabilityPackCatalog', () => {
  beforeEach(() => {
    permissions.canManageTeam = false
    storeState.packs = { items: [], loading: false, loaded: true, error: null }
    storeState.loadSection.mockReset()
    storeState.openDetail.mockReset()
    storeState.createCapabilityPack.mockReset()
  })

  it('shows the empty hero to a member when the team has no packs', () => {
    render(<CapabilityPackCatalog />)
    expect(screen.getByTestId('packs-empty')).toBeInTheDocument()
    expect(screen.queryByText('飞书')).not.toBeInTheDocument()
    expect(screen.queryByText('Add to team')).not.toBeInTheDocument()
  })

  it('lets a member open a pack already in the team, and hides official packs that are not', () => {
    storeState.packs.items = [catalogPack('custom', '自定义包')]
    render(<CapabilityPackCatalog />)
    expect(screen.getByText('自定义包')).toBeInTheDocument()
    expect(screen.queryByText('飞书')).not.toBeInTheDocument()
    expect(screen.queryByTestId('packs-empty')).not.toBeInTheDocument()
  })

  it('lets an admin add an official pack that is not in the team yet', () => {
    permissions.canManageTeam = true
    render(<CapabilityPackCatalog />)
    expect(screen.getByText('飞书')).toBeInTheDocument()
    expect(screen.getAllByText('Add to team').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('packs-empty')).not.toBeInTheDocument()
  })

  it('explains the steps until a pack is installed on this machine', () => {
    permissions.canManageTeam = true
    const { unmount } = render(<CapabilityPackCatalog />)
    expect(screen.getByTestId('packs-steps')).toBeInTheDocument()
    unmount()

    storeState.packs.items = [{ ...catalogPack('feishu', '飞书'), installed: true }]
    render(<CapabilityPackCatalog />)
    expect(screen.queryByTestId('packs-steps')).not.toBeInTheDocument()
    expect(screen.getByText('Installed')).toBeInTheDocument()
  })

  it('adds a pack from its card without opening it', async () => {
    permissions.canManageTeam = true
    render(<CapabilityPackCatalog />)
    fireEvent.click(screen.getAllByText('Add to team')[0]!)
    await waitFor(() => expect(storeState.createCapabilityPack).toHaveBeenCalledTimes(1))
    expect(storeState.openDetail).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('飞书'))
    expect(storeState.openDetail).toHaveBeenCalledWith({ kind: 'pack', slug: 'feishu' })
  })
})
