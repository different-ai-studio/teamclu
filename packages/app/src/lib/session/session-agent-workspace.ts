/**
 * Give this machine's agent a folder in a session it is already seated in.
 *
 * An agent pulled into an existing session is seated with no workspace:
 * `POST …/participants` never names one, and only session creation stamps the
 * seat. The file tree, runtime-start and the daemon all read the agent's folder
 * from that seat (ADR-0005), so the files pane had nothing to show and the agent
 * ran wherever the fallbacks put it. This is how the pane binds one.
 */
import { getBackend } from '@/lib/backend'
import { upsertSessionWorkspacesBatch } from '@/lib/cache/local-cache'
import { createDaemonWorkspace } from '@/lib/daemon/daemon-workspaces'
import { invalidateViewerWorkspaceContext } from '@/lib/session/session-viewer-workspace'
import { noteSessionWorkspaceRebound } from '@/lib/session/session-workspace-rebind'
import { resolveCloudWorkspaceIdForLocalPath } from '@/lib/teamclu/resolve-runtime-start-workspace'
import { workspaceNameFromPath } from '@/lib/workspace/shorten-path'

/**
 * Whether the files pane may offer to bind a folder for the agent: its seat in
 * the session is confirmed to hold no workspace, or one there is nothing to run
 * in any more.
 *
 * All the pane knows is that the session resolved to no folder, and a failed
 * participant read or a workspace missing from this machine's list ends there
 * too. A pick made then would overwrite a seat that is bound, so anything short
 * of a confirmed answer is false — and a failed read throws.
 */
export async function localSeatNeedsWorkspace(args: {
  teamId: string
  sessionId: string
  agentId: string
}): Promise<boolean> {
  const backend = getBackend()
  const participants = await backend.sessions.getSessionParticipants(args.sessionId)
  const seat = participants.find((p) => p.actor_id === args.agentId)
  if (!seat) return false
  const workspaceId = seat.workspaceId?.trim()
  if (!workspaceId) return true

  const [row] = await backend.workspaces.listWorkspacesByIds(args.teamId, [workspaceId])
  // Gone, archived, or never given a directory. `archived` is missing from an
  // older Cloud API; missing counts as live.
  return !row || row.archived === true || !row.path
}

/**
 * The team's live workspace for `path`, registering the folder when there is none.
 *
 * It may be a row another agent registered. A workspace is one per (team, path),
 * so machines whose folders share a path share its row, and a seat can take it.
 * The row is looked up before anything is posted: `POST /v1/workspaces` finds
 * the same row but renames it and puts the caller down as its creator, which
 * the workspaces update policy refuses when someone else created it.
 */
export async function ensureAgentWorkspaceForPath(args: {
  teamId: string
  agentId: string
  memberId: string | null
  path: string
}): Promise<{ id: string; path: string }> {
  const existingId = await resolveCloudWorkspaceIdForLocalPath(args.teamId, args.path, {
    agentActorId: args.agentId,
  })
  if (existingId) return { id: existingId, path: args.path }

  const saved = await createDaemonWorkspace({
    teamId: args.teamId,
    agentId: args.agentId,
    createdByMemberId: args.memberId,
    name: workspaceNameFromPath(args.path),
    path: args.path,
  })
  return { id: saved.id, path: saved.path ?? args.path }
}

/**
 * Move the agent's seat onto `workspace`, then bring what follows the seat
 * along: this viewer's local binding, the files pane, the window, the runtime.
 *
 * Throws only when the seat itself could not be written. Everything after it
 * is best-effort and self-heals on the next open or send.
 */
export async function bindSessionAgentWorkspace(args: {
  teamId: string
  sessionId: string
  agentId: string
  viewerMemberId: string | null
  workspace: { id: string; path: string }
}): Promise<void> {
  const { teamId, sessionId, agentId, workspace } = args
  await getBackend().sessionMembers.setParticipantWorkspace(sessionId, agentId, workspace.id)

  // The session list groups by this row, and the outbox fast path starts the
  // runtime from it.
  if (args.viewerMemberId) {
    try {
      await upsertSessionWorkspacesBatch([
        {
          sessionId,
          teamId,
          viewerMemberId: args.viewerMemberId,
          agentId,
          workspaceId: workspace.id,
          workspacePath: workspace.path,
          updatedAt: new Date().toISOString(),
        },
      ])
    } catch (e) {
      console.warn('[session-agent-workspace] local binding write failed (non-fatal):', e)
    }
  }

  // A folder registered a moment ago is not in the cached id → path map yet.
  invalidateViewerWorkspaceContext(teamId)
  noteSessionWorkspaceRebound(sessionId)

  // The user may have moved on while the seat was written; only the session on
  // screen gets to move the window.
  const { useSessionSelectionStore } = await import('@/stores/session-selection-store')
  if (useSessionSelectionStore.getState().currentSessionId === sessionId) {
    const { switchToSessionWorkspaceIfNeeded } = await import('@/lib/session/session-by-workspace')
    await switchToSessionWorkspaceIfNeeded(teamId, sessionId).catch((e) =>
      console.warn('[session-agent-workspace] window did not follow the new folder (non-fatal):', e),
    )
  }

  // A runtime the fallbacks started elsewhere is superseded by a start in the
  // seat's folder; with none running this starts one, as adding the agent does.
  // An ensure still running from opening the session read the seat before it
  // moved, so this one waits for it and starts again rather than joining it.
  const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
  void ensureAgentRuntimesForSession({
    sessionId,
    teamId,
    agentActorIds: [agentId],
    workspaceIdHint: workspace.id,
    reason: 'session_workspace_bound',
    afterInFlight: true,
  }).catch((e) => console.warn('[session-agent-workspace] runtime start failed (non-fatal):', e))
}

/**
 * Give the open session a folder when it has none, using the daemon's default.
 *
 * A session that already resolves to a folder on this machine is only switched
 * to. Binding runs only when this machine's agent is seated and that seat is
 * confirmed empty — anything else would overwrite a workspace that is already
 * there. Returns the folder the window should treat as the session's, or null
 * when there is still nothing to bind.
 */
export async function adoptDefaultSessionWorkspace(): Promise<string | null> {
  const { useWorkspaceStore } = await import('@/stores/workspace')
  const open = useWorkspaceStore.getState().workspacePath?.trim()
  if (open) return open

  const { useSessionSelectionStore } = await import('@/stores/session-selection-store')
  const { useCurrentTeamStore } = await import('@/stores/current-team')
  const sessionId = useSessionSelectionStore.getState().currentSessionId
  const team = useCurrentTeamStore.getState()
  const teamId = team.team?.id
  if (!sessionId || !teamId) return null

  const { resolveSessionWorkspacePath, switchToSessionWorkspaceIfNeeded } = await import(
    '@/lib/session/session-by-workspace'
  )
  const bound = (await resolveSessionWorkspacePath(teamId, sessionId).catch(() => null))?.trim() || null
  if (bound) {
    await switchToSessionWorkspaceIfNeeded(teamId, sessionId).catch((e) =>
      console.warn('[session-agent-workspace] window did not follow the session folder (non-fatal):', e),
    )
    return useWorkspaceStore.getState().workspacePath?.trim() || bound
  }

  const { getLocalDaemonActorId } = await import('@/lib/daemon/daemon-agent-admin')
  let agentId: string | null = null
  try {
    agentId = (await getLocalDaemonActorId())?.trim() || null
  } catch {
    agentId = null
  }
  if (!agentId) return null
  if (!(await localSeatNeedsWorkspace({ teamId, sessionId, agentId }))) return null

  const { ensureDaemonDefaultWorkspace } = await import('@/lib/daemon/local-daemon-workspaces')
  const row = await ensureDaemonDefaultWorkspace()
  const path = row?.path?.trim()
  const id = row?.workspaceId?.trim()
  if (!path || !id) return null

  await bindSessionAgentWorkspace({
    teamId,
    sessionId,
    agentId,
    viewerMemberId: team.currentMember?.id ?? null,
    workspace: { id, path },
  })
  return useWorkspaceStore.getState().workspacePath?.trim() || path
}
