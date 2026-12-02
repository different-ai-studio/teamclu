import { FolderOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ObsidianIcon } from '@/components/workspace/ObsidianIcon'
import { openWithDefaultApp } from '@/components/workspace/file-tree-operations'
import { openFolderInFileManagerLabel } from '@/lib/platform-labels'

/**
 * The 文档 column header's quick-open slot. It follows the tab: 资料库 is plain
 * files of every kind, so it opens in the OS file manager; 知识库 is the
 * Obsidian vault, so it opens there.
 *
 * The sync button that used to live in this slot was a duplicate: the column's
 * bottom bar both reports sync state and runs a sync.
 */
export function KnowledgeOpenButton({
  tab,
  documentsRoot,
  obsidianInstalled,
  canOpenObsidian,
  onOpenObsidian,
}: {
  tab: 'documents' | 'knowledge'
  /** `<syncRoot>/documents`, or null before the team directory exists. */
  documentsRoot: string | null
  obsidianInstalled: boolean
  /** False until the knowledge directory exists. */
  canOpenObsidian: boolean
  onOpenObsidian: () => void
}) {
  const { t } = useTranslation()

  if (tab === 'documents') {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 text-muted-foreground hover:text-foreground"
        disabled={!documentsRoot}
        // Opens *into* the folder (a default-app open of a directory) rather
        // than revealing it selected in its parent.
        onClick={() => {
          if (documentsRoot) void openWithDefaultApp(documentsRoot)
        }}
        title={openFolderInFileManagerLabel(t)}
        data-testid="teamshare-open-documents-folder"
      >
        <FolderOpen className="h-4 w-4" />
      </Button>
    )
  }

  // 知识库 IS a vault — `.obsidian/` just never syncs (see
  // docs/architecture/obsidian-compatible-knowledge.md).
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="h-7 w-7 text-muted-foreground hover:text-foreground"
      disabled={!obsidianInstalled || !canOpenObsidian}
      onClick={onOpenObsidian}
      title={
        obsidianInstalled
          ? t('teamShare.openInObsidian', 'Open in Obsidian')
          : t('teamShare.obsidianNotInstalled', 'Obsidian is not installed on this machine')
      }
      data-testid="teamshare-open-obsidian"
    >
      <ObsidianIcon
        className="h-4 w-4"
        // Obsidian's own purple when it is there to be opened; the inherited
        // muted grey when it is not, so "installed" reads at a glance and not
        // only from the tooltip.
        style={obsidianInstalled ? { color: '#7C3AED' } : undefined}
      />
    </Button>
  )
}
