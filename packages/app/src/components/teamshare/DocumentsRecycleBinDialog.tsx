import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { getBackend } from '@/lib/backend'
import type { TeamDocumentTrashItem } from '@/lib/backend/cloud-api/document-trash'
import { useOssSyncStore } from '@/stores/oss-sync'
import { useWorkspaceStore } from '@/stores/workspace'

export function DocumentsRecycleBinDialog({
  teamId,
  open,
  onOpenChange,
}: {
  teamId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const [items, setItems] = useState<TeamDocumentTrashItem[]>([])
  const [retentionDays, setRetentionDays] = useState(30)
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const syncNow = useOssSyncStore((s) => s.syncNow)
  const refreshFileTree = useWorkspaceStore((s) => s.refreshFileTree)

  const reload = useCallback(async () => {
    if (!teamId) return
    setLoading(true)
    try {
      const out = await getBackend().documentTrash.listTeamDocumentTrash(teamId)
      setItems(out.items)
      setRetentionDays(out.retentionDays)
    } catch (error) {
      toast.error(t('fileExplorer.recycleBinLoadFailed', 'Could not open the recycle bin'))
      console.error('[DocumentsRecycleBin]', error)
    } finally {
      setLoading(false)
    }
  }, [teamId, t])

  useEffect(() => {
    if (open) void reload()
  }, [open, reload])

  const afterChange = async () => {
    await syncNow()
    await refreshFileTree()
    await reload()
  }

  const restore = async (item: TeamDocumentTrashItem) => {
    if (!teamId) return
    setBusyId(item.id)
    try {
      const out = await getBackend().documentTrash.restoreTeamDocumentTrash(teamId, { ids: [item.id] })
      const renamed = out.restored.find((row) => row.renamed)
      toast.success(
        renamed
          ? t('fileExplorer.recycleBinRestoredRenamed', 'Restored as {{name}}', { name: renamed.path })
          : t('fileExplorer.recycleBinRestored', 'Restored'),
      )
      await afterChange()
    } catch (error) {
      toast.error(t('fileExplorer.recycleBinRestoreFailed', 'Could not restore this item'))
      console.error('[DocumentsRecycleBin] restore', error)
    } finally {
      setBusyId(null)
    }
  }

  const purge = async (item: TeamDocumentTrashItem) => {
    if (!teamId) return
    setBusyId(item.id)
    try {
      await getBackend().documentTrash.purgeTeamDocumentTrash(teamId, { ids: [item.id] })
      toast.success(t('fileExplorer.recycleBinPurged', 'Permanently deleted'))
      await reload()
    } catch (error) {
      toast.error(t('fileExplorer.recycleBinPurgeFailed', 'Could not permanently delete this item'))
      console.error('[DocumentsRecycleBin] purge', error)
    } finally {
      setBusyId(null)
    }
  }

  const empty = async () => {
    if (!teamId) return
    setBusyId('empty')
    try {
      await getBackend().documentTrash.purgeTeamDocumentTrash(teamId, { empty: true })
      toast.success(t('fileExplorer.recycleBinEmptied', 'Recycle bin emptied'))
      await reload()
    } catch (error) {
      toast.error(t('fileExplorer.recycleBinEmptyFailed', 'Could not empty the recycle bin'))
      console.error('[DocumentsRecycleBin] empty', error)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg bg-paper" data-testid="documents-recycle-bin">
        <DialogHeader>
          <DialogTitle>{t('fileExplorer.recycleBinTitle', 'Recycle bin')}</DialogTitle>
          <DialogDescription>
            {t(
              'fileExplorer.recycleBinDescription',
              'Deleted 资料库 files stay here for {{days}} days. Restore puts them back at the original path.',
              { days: retentionDays },
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[360px] overflow-auto rounded-[8px] border border-border">
          {loading ? (
            <p className="px-3 py-6 text-[12.5px] text-muted-foreground">
              {t('common.loading', 'Loading…')}
            </p>
          ) : items.length === 0 ? (
            <p className="px-3 py-6 text-[12.5px] text-muted-foreground" data-testid="documents-recycle-bin-empty">
              {t('fileExplorer.recycleBinEmpty', 'The recycle bin is empty')}
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border-soft)]">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-3 px-3 py-2"
                  data-testid={`documents-recycle-bin-item-${item.id}`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-semibold text-foreground">{item.name}</div>
                    <div className="truncate font-mono text-[11px] text-faint">{item.path}</div>
                    <div className="text-[11.5px] text-muted-foreground">
                      {item.kind === 'folder'
                        ? t('fileExplorer.recycleBinFolderMeta', '{{count}} files', { count: item.fileCount })
                        : t('fileExplorer.recycleBinFileMeta', 'File')}
                      {' · '}
                      {new Date(item.deletedAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={() => void restore(item)}
                    >
                      {t('fileExplorer.recycleBinRestore', 'Restore')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={() => void purge(item)}
                    >
                      {t('fileExplorer.recycleBinDeleteForever', 'Delete forever')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={items.length === 0 || busyId !== null}
            onClick={() => void empty()}
            data-testid="documents-recycle-bin-empty-action"
          >
            {t('fileExplorer.recycleBinEmptyAction', 'Empty recycle bin')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
