import { FolderInput, FolderPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

/**
 * Clickable add actions for the 资料库 tab.
 *
 * The file tree stays `hideToolbar`. Drag-and-drop and the empty-pane
 * right-click still work; these buttons are the path that does not depend on
 * either, including on a scaled Windows display where a drop's coordinates
 * can miss the pane.
 */
export function DocumentsLibraryToolbar({
  onUpload,
  onNewFolder,
}: {
  onUpload: () => void
  onNewFolder: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 items-center gap-1" data-testid="documents-library-actions">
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
