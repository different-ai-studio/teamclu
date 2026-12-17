import { FolderInput, FolderPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * Clickable add actions for the 资料库 tab.
 *
 * The file tree stays `hideToolbar`. Drag-and-drop and the empty-pane
 * right-click still work; these buttons are the path that does not depend on
 * either, including on a scaled Windows display where a drop's coordinates
 * can miss the pane.
 *
 * `max-w-full flex-wrap` stacks the two buttons when the column is narrower
 * than the pair. The labels stay whole — they are not squeezed into the tabs.
 */
export function DocumentsLibraryToolbar({
  onUpload,
  onNewFolder,
  className,
}: {
  onUpload: () => void
  onNewFolder: () => void
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <div
      className={cn('flex max-w-full shrink-0 flex-wrap items-center gap-1', className)}
      data-testid="documents-library-actions"
    >
      <Button
        type="button"
        variant="outline"
        className="h-6 gap-1 rounded-[7px] bg-paper px-2 text-[12px] font-medium shadow-none"
        data-testid="documents-upload-file"
        onClick={onUpload}
      >
        <FolderInput className="size-3.5" />
        {t('fileExplorer.uploadFile', 'Upload file')}
      </Button>
      <Button
        type="button"
        variant="outline"
        className="h-6 gap-1 rounded-[7px] bg-paper px-2 text-[12px] font-medium shadow-none"
        data-testid="documents-new-folder"
        onClick={onNewFolder}
      >
        <FolderPlus className="size-3.5" />
        {t('fileExplorer.newFolder', 'New Folder')}
      </Button>
    </div>
  )
}
