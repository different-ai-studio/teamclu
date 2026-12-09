import { getBackend } from '@/lib/backend'
import { workspacePathsMatch } from '@/stores/session-utils'
import {
  rememberDefaultWorkspaceId,
} from '@/stores/agent-default-workspace-store'

/** Inputs for picking the cloud workspace id sent in runtimeStart. */
type AgentWorkspaceLookup = {
  /** Explicit hint from send/outbox — highest priority. */
  callerWorkspaceId?: string | null
  /** Latest `agent_runtimes.workspace_id` for this agent *in this session*. */
  sessionWorkspaceId?: string | null
  /** `agents.default_workspace_id` from actor directory. */
  defaultWorkspaceId?: string | null
  /** First non-archived `workspaces` row bound to this agent. */
  ownedWorkspaceId?: string | null
  /** Cloud returned a participant row for this agent (workspace_id may still be null). */
  participantSeen?: boolean
}

/**
 * Cloud workspace UUID to pass in `runtimeStart.workspaceId`.
 * Never returns a local filesystem path — the target daemon resolves `path`
 * from its own `workspaces.toml` via `remote_workspace_id`.
 *
 * Priority: caller hint (send/outbox) → this session's prior runtime → agent
 * default → agent-owned workspace. Team-wide cross-session hints are
 * intentionally excluded so a runtime in workspace A from another conversation
 * cannot leak into session B.
 */
export function resolveAgentRuntimeWorkspaceId(lookup: AgentWorkspaceLookup): string {
  for (const candidate of [
    lookup.callerWorkspaceId,
    lookup.sessionWorkspaceId,
    lookup.defaultWorkspaceId,
    lookup.ownedWorkspaceId,
  ]) {
    const trimmed = candidate?.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/**
 * runtimeStart payload. The daemon resolves `workspaceId` -> path itself and
 * only falls back to `worktree` when that yields nothing — which is exactly
 * what happens for an app session, whose cloud workspace row carries no path:
 * the daemon then spawned in the onboarded default workspace and the agent ran
 * against the wrong directory.
 *
 * `worktree` is a path on THIS machine, so pass it only when the target agent
 * is the local daemon. Sending it to a remote daemon would name a directory
 * that does not exist there (or, worse, a different one that does).
 */
export function runtimeStartWorkspaceArgs(
  workspaceId: string,
  localWorktree = '',
): {
  workspaceId: string
  worktree: string
} {
  return { workspaceId, worktree: localWorktree.trim() }
}

/**
 * Batch-load workspace hints for a set of agents in one session. Safe to call
 * once per startAgentRuntimesAsync fanout.
 */
export async function loadAgentWorkspaceLookups(
  teamId: string,
  sessionId: string,
  agentActorIds: string[],
): Promise<Map<string, AgentWorkspaceLookup>> {
  const ids = [...new Set(agentActorIds.map((id) => id.trim()).filter(Boolean))]
  const out = new Map<string, AgentWorkspaceLookup>()
  if (ids.length === 0) return out

  const backend = getBackend()
  const [actorRows, workspaceRows] = await Promise.all([
    backend.actors.listActorDirectoryByIds(ids).catch(() => []),
    backend.workspaces.listDaemonWorkspaces(teamId).catch(() => []),
  ])

  for (const id of ids) {
    out.set(id, {})
  }

  if (sessionId.trim()) {
    // The participant row owns this agent's workspace for this session
    // (ADR-0005) — one call for the whole session instead of one per agent
    // against a team-wide runtime table.
    try {
      const participants = await backend.sessions.getSessionParticipants(sessionId)
      for (const row of participants) {
        const existing = out.get(row.actor_id)
        if (!existing) continue
        existing.participantSeen = true
        const workspaceId = row.workspaceId?.trim()
        if (workspaceId) existing.sessionWorkspaceId = workspaceId
      }
    } catch {
      // offline — fall through to defaults.
    }
  }

  for (const row of actorRows) {
    const agentId = row.id?.trim()
    if (!agentId || !out.has(agentId)) continue
    const existing = out.get(agentId)!
    if (!existing.defaultWorkspaceId && row.default_workspace_id?.trim()) {
      existing.defaultWorkspaceId = row.default_workspace_id
    }
  }

  for (const row of workspaceRows) {
    if (row.archived) continue
    const agentId = row.agent_id?.trim()
    if (!agentId || !out.has(agentId)) continue
    const existing = out.get(agentId)!
    if (!existing.ownedWorkspaceId && row.id?.trim()) {
      existing.ownedWorkspaceId = row.id
    }
  }

  return out
}

/** Path key used for exact window-root matching (no realpath). */
export function workspacePathKey(path: string | null | undefined): string | null {
  if (path == null) return null
  const trimmed = path.trim().replace(/\\/g, '/')
  if (!trimmed) return null
  const isAbs = trimmed.startsWith('/')
  const parts: string[] = []
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(seg)
  }
  const joined = parts.join('/')
  if (isAbs) return joined ? `/${joined}` : '/'
  return joined || null
}

/**
 * Map the desktop user's local workspace folder to a cloud workspace UUID by
 * matching `workspaces.path` on the team.
 */
export async function resolveCloudWorkspaceIdForLocalPath(
  teamId: string,
  localWorkspacePath: string,
  opts?: { agentActorId?: string | null },
): Promise<string | null> {
  const trimmedTeam = teamId.trim()
  const trimmedPath = localWorkspacePath.trim()
  const agentFilter = opts?.agentActorId?.trim() || null
  if (!trimmedTeam || !trimmedPath) return null

  const wanted = workspacePathKey(trimmedPath)
  if (!wanted) return null

  const rows = await getBackend().workspaces.listDaemonWorkspaces(trimmedTeam).catch(() => [])
  const matches: { id: string; agentId: string }[] = []
  for (const row of rows) {
    if (row.archived) continue
    const cloudId = row.id?.trim()
    const daemonPath = row.path?.trim()
    if (!cloudId || !daemonPath) continue
    const key = workspacePathKey(daemonPath)
    if (key === wanted || workspacePathsMatch(trimmedPath, daemonPath)) {
      matches.push({ id: cloudId, agentId: row.agent_id?.trim() || '' })
    }
  }
  if (matches.length === 0) return null
  if (agentFilter) {
    const owned = matches.find((row) => row.agentId === agentFilter)
    if (owned) return owned.id
  }
  return matches[0]!.id
}

/**
 * Existing-session only: `session_participants.workspace_id`. Never creates,
 * never reads the window path, never uses the device default cache.
 */
export async function resolveBoundWorkspaceForExistingSession(args: {
  teamId: string
  sessionId: string
  agentActorId: string
}): Promise<string> {
  const agentActorId = args.agentActorId.trim()
  const sessionId = args.sessionId.trim()
  if (!agentActorId || !sessionId || !args.teamId.trim()) return ''
  const lookups = await loadAgentWorkspaceLookups(args.teamId, sessionId, [agentActorId]).catch(
    () => new Map<string, AgentWorkspaceLookup>(),
  )
  return lookups.get(agentActorId)?.sessionWorkspaceId?.trim() || ''
}

/**
 * Best-effort workspace hint for runtimeStart on the outbox/send path: the
 * session's own seat, else per-agent backend lookups. Never the folder the
 * window shows — with nothing bound, the daemon picks (ADR-0017).
 */
export async function resolveSessionWorkspaceHintForRuntimeStart(args: {
  teamId: string
  sessionId?: string
  agentActorIds?: string[]
  /** When set, local-path matching only considers workspaces bound to this agent. */
  localDaemonActorId?: string | null
}): Promise<string> {
  const agentActorIds = [...new Set((args.agentActorIds ?? []).map((id) => id.trim()).filter(Boolean))]
  const sessionId = args.sessionId?.trim() ?? ''
  const localDaemonActorId = args.localDaemonActorId?.trim()
  if (sessionId) {
    const agentId = localDaemonActorId || agentActorIds[0] || ''
    if (!agentId) return ''
    return resolveBoundWorkspaceForExistingSession({
      teamId: args.teamId,
      sessionId,
      agentActorId: agentId,
    })
  }

  const live = await resolveLiveWorkspaceHint(args, agentActorIds)
  if (live) {
    rememberDefaultWorkspaceId(agentActorIds, live)
    return live
  }
  return ''
}

/** Session binding → per-agent lookups. */
async function resolveLiveWorkspaceHint(
  args: {
    teamId: string
    sessionId?: string
    localDaemonActorId?: string | null
  },
  agentActorIds: string[],
): Promise<string> {

  const localDaemonActorId = args.localDaemonActorId?.trim()

  // The session's own workspace binding is the only local answer.
  if (localDaemonActorId && args.sessionId?.trim()) {
    const { resolveSessionWorkspacePath } = await import('@/lib/session/session-by-workspace')
    const bound = (
      await resolveSessionWorkspacePath(args.teamId, args.sessionId.trim()).catch(() => null)
    )?.trim()
    if (bound) {
      const fromSession = await resolveCloudWorkspaceIdForLocalPath(args.teamId, bound, {
        agentActorId: localDaemonActorId,
      })
      if (fromSession) return fromSession
    }
  }

  const sessionId = args.sessionId?.trim() ?? ''
  if (sessionId && agentActorIds.length > 0) {
    const lookups = await loadAgentWorkspaceLookups(args.teamId, sessionId, agentActorIds).catch(
      () => new Map<string, AgentWorkspaceLookup>(),
    )
    for (const agentId of agentActorIds) {
      const bound = lookups.get(agentId)?.sessionWorkspaceId?.trim()
      if (bound) return bound
    }
  }

  return ''
}
