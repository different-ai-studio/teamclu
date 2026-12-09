import { resolveSessionWorkspaceForViewer } from "@/lib/session/session-viewer-workspace";
import { workspacePathsMatch } from "@/stores/session-utils";
import { workspacePathAvailableHere } from "@/lib/workspace/path-available-here";

/**
 * Viewer-scoped local path for a session. Only adopts workspaces tied to the
 * current member's agents and registered on this machine — never a foreign path.
 */
export async function resolveSessionWorkspacePath(
  teamId: string,
  sessionId: string,
): Promise<string | null> {
  return resolveSessionWorkspaceForViewer(teamId, sessionId);
}

/** True when this session is bound to `workspacePath` for the current viewer. */
export async function sessionBelongsToWorkspace(
  teamId: string,
  sessionId: string,
  workspacePath: string,
): Promise<boolean> {
  const targetPath = await resolveSessionWorkspacePath(teamId, sessionId);
  if (!targetPath) return false;
  return workspacePathsMatch(targetPath, workspacePath);
}

/**
 * Show the folder a session is bound to when it is opened.
 *
 * Only a folder that exists here. A session's bound path is whatever machine
 * created it; opening a teammate's session must not point this window at
 * *their* path. The window's folder is only what it is viewing — nothing
 * downstream resolves workspaces from it any more (ADR-0017) — but a foreign
 * path would still give an empty, failing file panel. See #1579 for what the
 * stored window path used to cause.
 */
export async function switchToSessionWorkspaceIfNeeded(
  teamId: string,
  sessionId: string,
): Promise<void> {
  const targetPath = await resolveSessionWorkspacePath(teamId, sessionId);
  if (!targetPath) return;

  const { useWorkspaceStore } = await import("@/stores/workspace");
  const currentPath = useWorkspaceStore.getState().workspacePath;
  if (currentPath && workspacePathsMatch(currentPath, targetPath)) return;

  if (!(await workspacePathAvailableHere(targetPath))) {
    console.info(
      "[session] session workspace is not on this machine; staying put:",
      targetPath,
    );
    return;
  }

  await useWorkspaceStore.getState().setWorkspace(targetPath);
}
