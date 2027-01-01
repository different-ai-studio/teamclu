import { getBackend } from '@/lib/backend'
import { getCurrentDaemonAgent } from '@/lib/daemon/daemon-agent-admin'

export interface DaemonWorkspace {
  id: string
  teamId: string
  agentId: string | null
  createdByMemberId: string | null
  name: string
  path: string | null
  archived: boolean
  createdAt: string
  updatedAt: string
}

export interface DaemonAgent {
  id: string
  displayName: string
  agentTypes: string[]
  defaultAgentType: string | null
  defaultWorkspaceId: string | null
  status: string | null
  lastActiveAt: string | null
}

function mapWorkspace(row: any): DaemonWorkspace {
  return {
    id: row.id,
    teamId: row.team_id,
    agentId: row.agent_id ?? null,
    createdByMemberId: row.created_by_member_id ?? null,
    name: row.name,
    path: row.path ?? null,
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getCurrentDaemonWorkspaceAgent(teamId: string): Promise<DaemonAgent | null> {
  const agent = await getCurrentDaemonAgent(teamId)
  if (!agent) return null
  return {
    id: agent.id,
    displayName: agent.displayName,
    agentTypes: agent.agentTypes,
    defaultAgentType: agent.defaultAgentType,
    defaultWorkspaceId: agent.defaultWorkspaceId,
    status: agent.status ?? null,
    lastActiveAt: agent.lastActiveAt,
  }
}

export async function listDaemonWorkspaces(teamId: string, agentId?: string | null): Promise<DaemonWorkspace[]> {
  const data = await getBackend().workspaces.listDaemonWorkspaces(teamId, agentId)
  return data.map(mapWorkspace)
}

/**
 * Register a folder as a workspace for `agentId`.
 *
 * For this machine's own agent the daemon does it (ADR-0017): it creates the
 * folder if needed, writes the cloud row with its own credentials, links the
 * team folders and prepares the runtime. The desktop never writes that row for
 * its own daemon any more — a row written from here named whatever path the
 * window had, which is how another machine's path became an agent's default
 * (#1579).
 *
 * A remote agent's folder is on a machine this one cannot reach, so for it the
 * row goes to the Cloud API and that agent's daemon resolves it from there.
 * So does `id` (filling in a row that already exists, e.g. an app's own
 * workspace): the daemon registers by path and cannot target a given row.
 */
export async function createDaemonWorkspace(input: {
  /** Fill in an existing row (the app's own workspace) instead of inserting. */
  id?: string
  teamId: string
  agentId: string
  createdByMemberId: string | null
  name: string
  path: string
}): Promise<DaemonWorkspace> {
  if (!input.id && (await isLocalDaemonAgent(input.agentId))) {
    const registered = await registerWithLocalDaemon(input.path)
    if (registered) {
      const now = new Date().toISOString()
      return {
        id: registered.id,
        teamId: input.teamId,
        agentId: input.agentId,
        createdByMemberId: input.createdByMemberId,
        name: registered.name || input.name,
        path: registered.path,
        archived: false,
        createdAt: now,
        updatedAt: now,
      }
    }
    throw new Error('The local daemon is not running; start it to add a workspace.')
  }
  const data = await getBackend().workspaces.createDaemonWorkspace(input)
  return mapWorkspace(data)
}

async function isLocalDaemonAgent(agentId: string): Promise<boolean> {
  const { isTauri } = await import('@/lib/utils')
  if (!isTauri()) return false
  try {
    const { getLocalDaemonActorId } = await import('@/lib/daemon/daemon-agent-admin')
    const local = (await getLocalDaemonActorId())?.trim()
    return !!local && local === agentId.trim()
  } catch {
    return false
  }
}

/** `POST /v1/workspaces` on the local daemon. `null` when its HTTP is down. */
async function registerWithLocalDaemon(
  path: string,
): Promise<{ id: string; path: string; name: string } | null> {
  const { invoke } = await import('@tauri-apps/api/core')
  const row = await invoke<{
    workspace_id?: string
    workspaceId?: string
    path: string
    display_name?: string
    displayName?: string
  } | null>('register_daemon_workspace', { workspacePath: path })
  if (!row) return null
  const id = (row.workspace_id ?? row.workspaceId ?? '').trim()
  if (!id) throw new Error('daemon registered the workspace but returned no id')
  const { invalidateEffectiveWorkspacePath } = await import('@/lib/workspace/effective-workspace')
  invalidateEffectiveWorkspacePath()
  return { id, path: row.path || path, name: row.display_name ?? row.displayName ?? '' }
}

// Archiving a workspace archives its sessions, and restoring it brings back the
// ones that archive took — both inside the Cloud API (PATCH /v1/workspaces/:id),
// stamped with one instant so the restore can tell them from sessions archived
// by hand. This used to archive them a second time from here, one PATCH per
// session with its own timestamp, which overwrote that instant and left the
// restore nothing to match. All that is left to do here is pull the change
// into the local cache and repaint the list.
async function refreshSessionsAfterWorkspaceChange(teamId: string): Promise<void> {
  const { syncSessionsForTeam } = await import('@/lib/sync/session-sync')
  await syncSessionsForTeam(teamId)
  const { useSessionListStore } = await import('@/stores/session-list-store')
  await useSessionListStore.getState().load()
}

export async function updateDaemonWorkspace(input: {
  workspaceId: string
  name: string
  path: string
  archived: boolean
}): Promise<DaemonWorkspace> {
  const data = await getBackend().workspaces.updateDaemonWorkspace(input)
  const workspace = mapWorkspace(data)

  // Everything that remembers which folder a new chat runs in. A binding
  // prefetched before an archive makes the first send fail with "workspace
  // archived".
  const [{ invalidateEffectiveWorkspacePath }, { invalidateViewerWorkspaceContext }, { invalidateWorkspaceBindingPrefetch }] =
    await Promise.all([
      import('@/lib/workspace/effective-workspace'),
      import('@/lib/session/session-viewer-workspace'),
      import('@/lib/session/session-create'),
    ])
  invalidateEffectiveWorkspacePath()
  invalidateViewerWorkspaceContext(workspace.teamId || undefined)
  invalidateWorkspaceBindingPrefetch()

  if (workspace.teamId) {
    void refreshSessionsAfterWorkspaceChange(workspace.teamId).catch((err) => {
      console.warn('[daemon-workspaces] failed to refresh sessions after workspace change:', err)
    })
  }

  return workspace
}

export async function setAgentDefaultWorkspace(
  agentId: string,
  workspaceId: string,
  opts?: { workspacePath?: string | null },
): Promise<void> {
  await getBackend().actors.updateAgentDefaults({
    agentId,
    defaultWorkspaceId: workspaceId,
  })
  // Draft catalog / readiness read the cached daemon default. Switching the
  // cloud default without refreshing that cache left new-chat showing the old
  // folder's models while the first send bound the new seat.
  const path = opts?.workspacePath?.trim() || ''
  const { rememberEffectiveWorkspacePath, invalidateEffectiveWorkspacePath } = await import(
    '@/lib/workspace/effective-workspace'
  )
  if (path) {
    rememberEffectiveWorkspacePath(path)
    const { ensureLocalDaemonCatalog } = await import('@/stores/local-daemon-catalog-store')
    ensureLocalDaemonCatalog(path, undefined, { force: true })
  } else {
    invalidateEffectiveWorkspacePath()
  }
  // Drop draft-scoped picks so the pill re-pins against the new catalog
  // (MRU-if-offered, else available[0]) instead of carrying an old-folder pick.
  const { useAgentModelPickStore, DRAFT_SESSION_PICK_KEY } = await import(
    '@/stores/agent-model-pick-store'
  )
  useAgentModelPickStore.getState().clearSession(DRAFT_SESSION_PICK_KEY)
}
