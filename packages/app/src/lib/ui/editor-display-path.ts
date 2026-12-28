import { useEffect, useState } from 'react'
import { relativePathUnder } from '@/lib/fs-path'
import {
  globalTeamSyncShareRoot,
  teamSyncKeyForPath,
} from '@/lib/team/team-skill-paths'
import { useWorkspaceStore } from '@/stores/workspace'

/**
 * Path shown in a file header. Workspace files stay relative to the open
 * folder. Team library files sit outside that folder, so they show the sync
 * key (`documents/…`, `knowledge/…`) instead of the home-directory absolute
 * path.
 */
export function editorDisplayPath(
  filePath: string,
  opts: { workspacePath?: string | null; syncRoot?: string | null } = {},
): string {
  if (opts.workspacePath) {
    const underWorkspace = relativePathUnder(filePath, opts.workspacePath)
    if (underWorkspace) return underWorkspace
  }
  return teamSyncKeyForPath(filePath, opts) ?? filePath
}

export function useEditorDisplayPath(filePath: string | null | undefined): string {
  const workspacePath = useWorkspaceStore((s) => s.workspacePath)
  const [syncRoot, setSyncRoot] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void globalTeamSyncShareRoot()
      .then((root) => {
        if (!cancelled) setSyncRoot(root)
      })
      .catch(() => {
        if (!cancelled) setSyncRoot(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!filePath) return ''
  return editorDisplayPath(filePath, { workspacePath, syncRoot })
}
