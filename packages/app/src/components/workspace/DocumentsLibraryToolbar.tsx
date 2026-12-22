import { FolderInput, FolderPlus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * Icon-only add actions for the 资料库 tab. They sit in the column header
 * beside the open-folder and search buttons, so the tab row is only 资料库
 * and 知识库.
 *
 * The file tree stays `hideToolbar`. Drag-and-drop and the empty-pane
 * right-click still work; these buttons are the path that does not depend on
 * either, including on a scaled Windows display where a drop's coordinates
 * can miss the pane. The name lives on the tooltip and the accessible label.
 */
export function DocumentsLibraryToolbar({
  onUpload,
  onNewFolder,
  onOpenRecycleBin,
  className,
}: {
  onUpload: () => void
  onNewFolder: () => void
  onOpenRecycleBin?: () => void
  className?: string
}) {
  const { t } = useTranslation()
  const uploadLabel = t('fileExplorer.uploadFile', 'Upload file')
  const newFolderLabel = t('fileExplorer.newFolder', 'New Folder')
  const recycleLabel = t('fileExplorer.recycleBinTitle', 'Recycle bin')
  return (
    <div className={cn('flex shrink-0 items-center', className)} data-testid="documents-library-actions">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 text-muted-foreground hover:text-foreground"
        data-testid="documents-upload-file"
        onClick={onUpload}
        title={uploadLabel}
        aria-label={uploadLabel}
      >
        <FolderInput className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 text-muted-foreground hover:text-foreground"
        data-testid="documents-new-folder"
        onClick={onNewFolder}
        title={newFolderLabel}
        aria-label={newFolderLabel}
      >
        <FolderPlus className="h-4 w-4" />
      </Button>
      {onOpenRecycleBin ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          data-testid="documents-recycle-bin-open"
          onClick={onOpenRecycleBin}
          title={recycleLabel}
          aria-label={recycleLabel}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      ) : null}
    </div>
  )
}
