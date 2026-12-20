import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockProbeDaemonHttp = vi.fn()
const mockProbeAgentRpcReachability = vi.fn()
const mockPingAgentLiveness = vi.fn()

vi.mock('@/lib/daemon/daemon-local-client', () => ({
  probeDaemonHttp: (...args: unknown[]) => mockProbeDaemonHttp(...args),
}))

vi.mock('@/lib/daemon/teamclu-rpc', () => ({
  probeAgentRpcReachability: (...args: unknown[]) => mockProbeAgentRpcReachability(...args),
  pingAgentLiveness: (...args: unknown[]) => mockPingAgentLiveness(...args),
}))

describe('probeAgentReachability', () => {
  beforeEach(() => {
    mockProbeDaemonHttp.mockReset()
    mockProbeAgentRpcReachability.mockReset()
    mockPingAgentLiveness.mockReset()
  })

  it('uses HTTP health for the local daemon actor', async () => {
    mockProbeDaemonHttp.mockResolvedValue({ ok: true, baseUrl: 'http://127.0.0.1:1' })
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'local-agent',
        localDaemonActorId: 'local-agent',
      }),
    ).resolves.toBe('reachable')
    expect(mockProbeAgentRpcReachability).not.toHaveBeenCalled()
    expect(mockPingAgentLiveness).not.toHaveBeenCalled()
  })

  it('marks local daemon unreachable when HTTP probe fails', async () => {
    mockProbeDaemonHttp.mockResolvedValue({ ok: false, reason: 'not_running' })
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'local-agent',
        localDaemonActorId: 'local-agent',
      }),
    ).resolves.toBe('unreachable')
  })

  it('uses short RPC for remote agent actors', async () => {
    mockProbeAgentRpcReachability.mockResolvedValue('reachable')
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'remote-agent',
        localDaemonActorId: 'local-agent',
      }),
    ).resolves.toBe('reachable')
    expect(mockProbeAgentRpcReachability).toHaveBeenCalledWith({
      targetActorId: 'remote-agent',
      timeoutMs: 3_000,
    })
    expect(mockPingAgentLiveness).not.toHaveBeenCalled()
  })

  it('pings a remote daemon that advertises fast liveness', async () => {
    mockPingAgentLiveness.mockResolvedValue('reachable')
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'remote-agent',
        localDaemonActorId: 'local-agent',
        fastLiveness: true,
      }),
    ).resolves.toBe('reachable')
    expect(mockPingAgentLiveness).toHaveBeenCalledWith({
      targetActorId: 'remote-agent',
      timeoutMs: 3_000,
    })
    expect(mockProbeAgentRpcReachability).not.toHaveBeenCalled()
  })

  it('marks a fast-liveness remote daemon unreachable when ping times out', async () => {
    mockPingAgentLiveness.mockResolvedValue('unreachable')
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'remote-agent',
        localDaemonActorId: 'local-agent',
        fastLiveness: true,
      }),
    ).resolves.toBe('unreachable')
  })

  it('marks remote agent unreachable when RPC fails', async () => {
    mockProbeAgentRpcReachability.mockResolvedValue('unreachable')
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'old-macpro',
        localDaemonActorId: 'new-local',
      }),
    ).resolves.toBe('unreachable')
  })

  it('keeps local transport setup failures indeterminate', async () => {
    mockProbeAgentRpcReachability.mockResolvedValue('indeterminate')
    const { probeAgentReachability } = await import('@/lib/agent/agent-reachability-probe')
    await expect(
      probeAgentReachability({
        agentActorId: 'old-macpro',
        localDaemonActorId: 'new-local',
      }),
    ).resolves.toBe('indeterminate')
  })
})
