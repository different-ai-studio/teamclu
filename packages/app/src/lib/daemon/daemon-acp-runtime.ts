/**
 * Local agent runtime switcher & ACP status client (`/v1/acp/status` + `/v1/config/*`).
 *
 * Keeps the desktop settings pane aligned with `amuxd`:
 *  - Level 1: `pi` (managed runtime) vs `acp` (generic ACP v1 stdio runtime)
 *  - Level 2 (when `acp`): `antigravity` | `claude` | `codex` | `cursor` | `custom`
 */

import { invoke } from '@tauri-apps/api/core'
import {
  daemonRequest,
  invalidateDaemonConnection,
  probeDaemonHttp,
} from '@/lib/daemon/daemon-local-client'
import { isTauri } from '@/lib/utils'

export type LocalRuntimeKind = 'pi' | 'acp'

export interface AcpPresetInfo {
  id: string
  displayName: string
  defaultCommand: string
  defaultArgs: string[]
  loginHint: string
  description: string
}

export interface AcpCapabilitiesSummary {
  loadSession: boolean
  resumeSession: boolean
  closeSession: boolean
  forkSession: boolean
  mcpHttp: boolean
  promptImage: boolean
  systemPromptAppend: boolean
}

export interface AcpAuthMethodInfo {
  id: string
  name: string
  description: string
}

export interface AcpTierInfo {
  id?: string
  name?: string
  upgradeUri?: string
}

export interface AcpStatusDetails {
  provider: string
  providerName: string
  command: string
  args: string[]
  binaryFound: boolean
  resolvedPath?: string | null
  loginHint: string
  agentName?: string | null
  agentVersion?: string | null
  capabilities?: AcpCapabilitiesSummary | null
  authMethods?: AcpAuthMethodInfo[]
  tier?: AcpTierInfo | null
  modelCount?: number
  error?: string | null
}

export interface AcpRuntimeStatus {
  activeRuntime: LocalRuntimeKind
  configuredRuntime: LocalRuntimeKind
  acp: AcpStatusDetails
  presets: AcpPresetInfo[]
}

export const FALLBACK_ACP_PRESETS: AcpPresetInfo[] = [
  {
    id: 'antigravity',
    displayName: 'Antigravity (agy)',
    defaultCommand: 'agy',
    defaultArgs: ['acp', '--stdio', '--dangerously-skip-permissions=false'],
    loginHint: 'agy login',
    description: 'Google Antigravity CLI native ACP server (Gemini & Claude subscriptions)',
  },
  {
    id: 'claude',
    displayName: 'Claude Code (ACP)',
    defaultCommand: 'claude-agent-acp',
    defaultArgs: [],
    loginHint: 'claude /login',
    description: 'Claude Code via @zed-industries/claude-agent-acp stdio adapter',
  },
  {
    id: 'codex',
    displayName: 'Codex (ACP)',
    defaultCommand: 'codex-acp',
    defaultArgs: [],
    loginHint: 'codex login',
    description: 'OpenAI Codex via @zed-industries/codex-acp stdio adapter',
  },
  {
    id: 'cursor',
    displayName: 'Cursor (ACP)',
    defaultCommand: 'cursor-agent',
    defaultArgs: ['acp'],
    loginHint: 'cursor-agent login',
    description: 'Cursor CLI ACP server',
  },
  {
    id: 'custom',
    displayName: 'Custom ACP',
    defaultCommand: '',
    defaultArgs: [],
    loginHint: '',
    description: 'Any ACP v1 stdio-compatible CLI command and arguments',
  },
]

export async function getAcpRuntimeStatus(
  workspaceId?: string | null,
  opts?: { refresh?: boolean },
): Promise<AcpRuntimeStatus> {
  const params = new URLSearchParams()
  if (workspaceId) params.set('workspaceId', workspaceId)
  if (opts?.refresh) params.set('refresh', 'true')
  const qs = params.toString()
  return daemonRequest<AcpRuntimeStatus>(`/v1/acp/status${qs ? `?${qs}` : ''}`)
}

async function putConfigKey(key: string, value: unknown): Promise<void> {
  await daemonRequest(`/v1/config/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ value }),
  })
}

async function deleteConfigKeyIfPresent(key: string): Promise<void> {
  try {
    await daemonRequest(`/v1/config/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Missing key returns 404 — clearing an unset override is already a no-op.
    if (/404|not.?found|missing key/i.test(msg)) return
    throw err
  }
}

export interface SaveLocalRuntimeInput {
  runtime: LocalRuntimeKind
  provider?: string
  /** Non-empty string overrides the preset default; empty/null clears override. */
  command?: string | null
  /** Array overrides the preset default; null clears override. */
  args?: string[] | null
}

/**
 * Persist `[agents] runtime` and `[agents.acp]` keys into `daemon.toml`.
 * Changes take effect after restarting `amuxd` (ADR-0002).
 */
export async function saveLocalRuntimeConfig(input: SaveLocalRuntimeInput): Promise<void> {
  await putConfigKey('agents.runtime', input.runtime)
  if (input.runtime !== 'acp') {
    return
  }
  const provider = (input.provider ?? 'antigravity').trim() || 'antigravity'
  await putConfigKey('agents.acp.provider', provider)

  const cmd = input.command?.trim() ?? ''
  if (cmd) {
    await putConfigKey('agents.acp.command', cmd)
  } else {
    await deleteConfigKeyIfPresent('agents.acp.command')
  }

  if (input.args !== undefined && input.args !== null) {
    await putConfigKey('agents.acp.args', input.args)
  } else {
    await deleteConfigKeyIfPresent('agents.acp.args')
  }
}

/**
 * Restart the desktop-managed `amuxd` daemon and wait until its new loopback
 * HTTP port responds to `/v1/healthz`.
 */
export async function restartLocalDaemon(): Promise<void> {
  if (!isTauri()) return
  await invoke('daemon_restart_managed')
  invalidateDaemonConnection()

  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 350))
    const probe = await probeDaemonHttp()
    if (probe.ok) return
  }
}

/** Parse a shell-like argument string into tokens (supports quoted args). */
export function parseArgsInput(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        out.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) out.push(current)
  return out
}

export function formatArgsInput(args: string[]): string {
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(' ')
}
