import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import React from 'react'
import type { CapabilityPack } from '@/lib/backend/cloud-api/capability-packs'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'zh-CN' },
  }),
}))

const permissions = vi.hoisted(() => ({ canManageTeam: false }))
vi.mock('@/lib/team/team-permissions', () => ({
  useTeamPermissions: () => permissions,
}))

vi.mock('@/lib/daemon/capability-connectors', () => ({
  probeManagedConnector: vi.fn(async () => ({
    status: 'not_installed',
    installedVersion: null,
    updateAvailable: false,
    detail: null,
  })),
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
  installCapabilityPack: vi.fn(),
  uninstallCapabilityPack: vi.fn(),
  deleteCapabilityPack: vi.fn(),
  updateCapabilityPack: vi.fn(),
  createCapabilityPack: vi.fn(),
}))

vi.mock('@/stores/team-share-browser', () => ({
  useTeamShareBrowserStore: (selector: (state: typeof storeState) => unknown) => selector(storeState),
}))

vi.mock('@/stores/capability-pack-auth', () => ({
  EMPTY_PROBES: {},
  useCapabilityPackAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      noteProbes: vi.fn(),
      open: vi.fn(),
      probesByPack: {},
    }),
}))

import { CapabilityPackDetail } from '../CapabilityPacks'

describe('CapabilityPackDetail visibility', () => {
  beforeEach(() => {
    permissions.canManageTeam = false
    storeState.packs = { items: [], loading: false, loaded: true, error: null }
  })

  it('does not show a member an official pack the team has not added', () => {
    render(<CapabilityPackDetail slug="feishu" />)
    expect(screen.getByText('This capability pack is not in the catalog.')).toBeInTheDocument()
    expect(screen.queryByText('Add to team')).not.toBeInTheDocument()
  })

  it('lets an admin open an official pack that is not in the team yet', () => {
    permissions.canManageTeam = true
    render(<CapabilityPackDetail slug="feishu" />)
    expect(screen.getByText('飞书')).toBeInTheDocument()
    expect(screen.getByText('Add to team')).toBeInTheDocument()
  })
})
