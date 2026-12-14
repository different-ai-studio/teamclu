import { beforeEach, describe, expect, test, vi } from 'vitest'

/**
 * Capability packs install onto this machine's daemon. The skills column's
 * agent picker is not on the packs page, so a missing or remote selection
 * must not refuse the install.
 */

const getLocalDaemonActorId = vi.hoisted(() => vi.fn())
const getKnownLocalDaemonActorId = vi.hoisted(() => vi.fn(() => null as string | null))
const installManagedConnector = vi.hoisted(() => vi.fn(async () => ({
  version: '1.3.4',
  registry: 'https://registry.npmjs.org',
  alreadyPresent: false,
})))
const recordInstall = vi.hoisted(() => vi.fn(async () => ({ slug: 'wecom' })))
const presence = vi.hoisted(() => vi.fn(() => 'online' as const))

vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@/lib/workspace/effective-workspace', () => ({
  effectiveWorkspacePath: async () => null,
}))
vi.mock('@/lib/daemon/daemon-agent-admin', () => ({ getLocalDaemonActorId }))
vi.mock('@/lib/daemon/local-daemon-identity', () => ({
  getKnownLocalDaemonActorId,
  noteLocalDaemonActorId: vi.fn(),
}))
vi.mock('@/lib/daemon/capability-connectors', () => ({
  installManagedConnector,
  removeManagedConnector: vi.fn(),
}))
vi.mock('@/lib/agent/agent-device-reachability', () => ({
  resolveAgentDevicePresenceSync: presence,
}))
vi.mock('@/lib/backend/provider', () => ({
  getBackend: () => ({
    capabilityPacks: {
      installCapabilityPack: recordInstall,
      listCapabilityPacks: async () => [],
      getCapabilityPack: async () => {
        throw new Error('catalog read should use the row already on screen')
      },
    },
    teamSkills: { listTeamSkills: async () => [] },
    actors: { createAgentManagementGrant: async () => ({ grant: 'g', nonce: 'n' }) },
  }),
}))
vi.mock('@/lib/daemon/teamclu-rpc', () => ({ manageAgentCapability: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))

import { useTeamShareBrowserStore } from '../team-share-browser'
import { useCurrentTeamStore } from '../current-team'

const wecom = {
  id: 'pack-1',
  teamId: 'team-1',
  slug: 'wecom',
  displayName: '企业微信',
  summary: '',
  skills: [],
  connectors: [{
    key: 'wecom-cli',
    npmPackage: '@wecom/cli',
    lockedVersion: '1.3.4',
    detectBin: 'wecom-cli',
    detectArgs: ['--version'],
    minVersion: '1.2.1',
    loginCheckArgs: ['auth', 'show', '--status'],
    loginArgs: ['auth', 'init', '--noninteractive', '--output-qrcode'],
    source: 'npm' as const,
    registryUrl: null,
  }],
  installed: false,
  createdBy: null,
  updatedBy: null,
  createdAt: null,
  updatedAt: null,
}

describe('installing a capability pack', () => {
  beforeEach(() => {
    getLocalDaemonActorId.mockReset()
    getKnownLocalDaemonActorId.mockReset()
    getKnownLocalDaemonActorId.mockReturnValue(null)
    installManagedConnector.mockClear()
    recordInstall.mockClear()
    presence.mockReturnValue('online')
    useCurrentTeamStore.setState({ team: { id: 'team-1' } } as never)
    useTeamShareBrowserStore.setState({
      subjectActorId: 'remote-agent',
      packs: { items: [wecom], loading: false, loaded: true, error: null },
    })
  })

  test('installs on this machine when no local agent is selected on the page', async () => {
    getLocalDaemonActorId.mockResolvedValue('local-agent')
    await useTeamShareBrowserStore.getState().installCapabilityPack('wecom')
    expect(recordInstall).toHaveBeenCalledWith('team-1', 'wecom')
    expect(installManagedConnector).toHaveBeenCalledWith(wecom.connectors[0])
  })

  test('says the local agent is not ready when the daemon cannot be identified', async () => {
    getLocalDaemonActorId.mockResolvedValue(null)
    await expect(useTeamShareBrowserStore.getState().installCapabilityPack('wecom')).rejects.toThrow(/not ready|还没就绪/)
    expect(installManagedConnector).not.toHaveBeenCalled()
  })
})
