import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { History } from 'lucide-react'
import { toast } from 'sonner'
import type { FileVersion } from '@/stores/version-history'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useWorkspaceStore } from '@/stores/workspace'
import { basenameOf } from '@/lib/fs-path'
import { globalTeamSyncShareRoot, teamSyncKeyForPath } from '@/lib/team/team-skill-paths'
import { useLocalFileText } from '@/components/version/use-local-file-text'
import { VersionList } from '@/components/version/VersionList'
import { VersionPreview } from '@/components/version/VersionPreview'

/**
 * Version history for one document, as its own tab.
 *
 * Drops the file list that the browse-everything view carries: the user
 * right-clicked a specific document, so asking them to pick one again would be
 * re-asking a question they already answered.
 */
export function KnowledgeVersionHistory({ path }: { path: string }) {
  const { t } = useTranslation()
  const teamId = useCurrentTeamStore((s) => s.team?.id)
  const workspacePath = useWorkspaceStore((s) => s.workspacePath)

  // The daemon addresses versions by sync key (`knowledge/<rel>`), never by an
  // absolute path — the tab carries the absolute one because that is what
  // identifies the document on this machine. The root is the one both libraries
  // share: against `knowledge/` itself the key would lose its first segment, and
  // a 资料库 file would have none at all.
  const [syncRoot, setSyncRoot] = React.useState<string | null>(null)
  React.useEffect(() => {
    let cancelled = false
    globalTeamSyncShareRoot()
      .then((dir) => { if (!cancelled) setSyncRoot(dir) })
      .catch(() => { if (!cancelled) setSyncRoot(null) })
    return () => { cancelled = true }
  }, [])
  const syncKey = React.useMemo(
    () => teamSyncKeyForPath(path, { syncRoot, workspacePath }),
    [path, syncRoot, workspacePath],
  )

  // Component-local, for the reason given in KnowledgeCloudVersion: the shared
  // version-history store holds one list for the whole app, so a slow answer for
  // another document landed here — and restoring from it wrote that document's
  // text into this one, since blobs are addressed by content.
  const [fileVersions, setFileVersions] = React.useState<FileVersion[]>([])
  const [selectedRef, setSelectedRef] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [listFailed, setListFailed] = React.useState(false)
  const [versionContent, setVersionContent] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [restoring, setRestoring] = React.useState(false)
  const [restoredCount, setRestoredCount] = React.useState(0)
  const currentContent = useLocalFileText(path, restoredCount)

  const name = basenameOf(path)

  React.useEffect(() => {
    let cancelled = false
    setFileVersions([])
    setSelectedRef(null)
    setListFailed(false)
    setLoading(false)
    if (!teamId || !syncKey) return
    setLoading(true)
    void (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const res = await invoke<{ versions: FileVersion[] }>('team_file_versions', {
          teamId,
          path: syncKey,
        })
        if (!cancelled) setFileVersions(res.versions ?? [])
      } catch (e) {
        console.error('[KnowledgeVersionHistory] load failed:', e)
        if (!cancelled) setListFailed(true)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [teamId, syncKey])

  React.useEffect(() => {
    let cancelled = false
    // The previous version's text must not stay under the new selection.
    setVersionContent(null)
    setNotice(null)
    if (!teamId || !syncKey || !selectedRef) return
    void (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const res = await invoke<{ content: string | null }>('team_file_content', {
          teamId,
          path: syncKey,
          ref: selectedRef,
        })
        if (cancelled) return
        setVersionContent(res.content ?? null)
        if (res.content == null) {
          setNotice(t('versionHistory.notText', 'This version is not text, so it cannot be shown here.'))
        }
      } catch {
        if (!cancelled) {
          setNotice(t('versionHistory.contentFailed', 'Could not load this version. Select it again to retry.'))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [teamId, syncKey, selectedRef, t])

  const handleRestore = React.useCallback(async () => {
    if (!teamId || !syncKey || !selectedRef) return
    setRestoring(true)
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('team_restore_file_version', { teamId, path: syncKey, ref: selectedRef })
      setRestoredCount((n) => n + 1)
      toast.success(t('versionHistory.restored', 'This version was restored'))
    } catch (e) {
      toast.error(t('versionHistory.restoreFailed', 'Could not restore: {{msg}}', { msg: String(e) }))
    } finally {
      setRestoring(false)
    }
  }, [teamId, syncKey, selectedRef, t])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3" data-tauri-drag-region="deep">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-faint">
            <History className="h-3 w-3" />
            {t('versionHistory.title', 'Version history')}
          </div>
          <div className="truncate text-[15px] font-bold text-foreground">{name}</div>
        </div>
        {loading && (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {t('common.loading', 'Loading...')}
          </span>
        )}
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex w-[200px] shrink-0 flex-col overflow-hidden border-r border-border">
          {listFailed ? (
            <p className="px-3 py-4 text-xs text-destructive">
              {t('versionHistory.loadFailed', 'Could not load the version history. Close this tab and open it again to retry.')}
            </p>
          ) : (
            <VersionList
              versions={fileVersions}
              selectedRef={selectedRef}
              onSelect={setSelectedRef}
            />
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <VersionPreview
            hasSelection={selectedRef !== null}
            content={versionContent}
            currentContent={currentContent}
            notice={notice}
            canRestore={selectedRef !== null}
            onRestore={handleRestore}
            restoring={restoring}
          />
        </div>
      </div>
    </div>
  )
}
