import { FilePlus, FolderInput, FolderOpen, FolderPlus, Mail } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

/**
 * What a right-click on an empty library offers.
 *
 * 资料库 takes files from elsewhere, including a mailbox as one folder.
 * 知识库 is written here, so it only creates a note or a folder.
 */
export function LibraryAddDialog({
  open,
  onOpenChange,
  mode,
  onAddFiles,
  onAddFolder,
  onAddEmailFolder,
  onNewFile,
  onNewFolder,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: 'documents' | 'knowledge'
  onAddFiles?: () => void
  onAddFolder?: () => void
  onAddEmailFolder?: () => void
  onNewFile?: () => void
  onNewFolder?: () => void
}) {
  const { t } = useTranslation()
  const documents = mode === 'documents'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {documents
              ? t('fileExplorer.addToLibraryTitle', 'Add to library')
              : t('fileExplorer.addToKnowledgeTitle', 'Add to knowledge')}
          </DialogTitle>
          <DialogDescription>
            {documents
              ? t(
                  'fileExplorer.addToLibraryDescription',
                  'Copy files or a folder into the library. An email folder is added as one folder of messages, on macOS, Windows, and Linux.',
                )
              : t(
                  'fileExplorer.addToKnowledgeDescription',
                  'Create a note or a folder.',
                )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          {documents && (
            <>
              <Button type="button" variant="outline" className="justify-start" onClick={onAddFiles}>
                <FolderInput className="h-4 w-4" />
                {t('fileExplorer.importLocal', 'Add files…')}
              </Button>
              <Button type="button" variant="outline" className="justify-start" onClick={onAddFolder}>
                <FolderOpen className="h-4 w-4" />
                {t('fileExplorer.importFolder', 'Add folder…')}
              </Button>
              <Button type="button" variant="outline" className="justify-start" onClick={onAddEmailFolder}>
                <Mail className="h-4 w-4" />
                {t('fileExplorer.importEmailFolder', 'Add email folder…')}
              </Button>
            </>
          )}
          {onNewFile && (
            <Button type="button" variant="outline" className="justify-start" onClick={onNewFile}>
              <FilePlus className="h-4 w-4" />
              {t('fileExplorer.newFile', 'New File')}
            </Button>
          )}
          {onNewFolder && (
            <Button type="button" variant="outline" className="justify-start" onClick={onNewFolder}>
              <FolderPlus className="h-4 w-4" />
              {t('fileExplorer.newFolder', 'New Folder')}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
