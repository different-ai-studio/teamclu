import { useTranslation } from 'react-i18next'

import { QuickFilterChips } from '@/components/ui/quick-filter-chips'
import { DocumentsLibraryToolbar } from '@/components/workspace/DocumentsLibraryToolbar'

/**
 * 资料库 / 知识库, and the add actions that belong to 资料库.
 *
 * The documents column is 280px. Labeled 「上传文件」 and 「新建文件夹」 do not
 * fit beside the two tabs, and a chip that shrinks to make room wraps a
 * Chinese label one character at a time — the selected fill then covers only
 * part of the word. The tabs stay one line and keep their width. When the row
 * cannot hold both groups, the actions wrap onto the next line, still labeled.
 * A row wide enough for everything (the narrow-layout sheet) keeps a single
 * line, tabs at the start and actions at the end.
 */
export function KnowledgeLibraryTabBar({
  tab,
  onTabChange,
  onUpload,
  onNewFolder,
}: {
  tab: 'documents' | 'knowledge'
  onTabChange: (tab: 'documents' | 'knowledge') => void
  onUpload: () => void
  onNewFolder: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-border px-3 py-2"
      data-testid="knowledge-library-tabbar"
    >
      <QuickFilterChips
        value={tab}
        onChange={onTabChange}
        ariaLabel={t('teamShare.knowledgeTabs', '资料库与知识库')}
        testIdPrefix="knowledge-tab"
        className="shrink-0 flex-nowrap"
        // No counts: 资料库 lists what the manifest knows as well as what
        // is on disk, and a number from the disk alone would undercount.
        chips={[
          { value: 'documents' as const, label: t('teamShare.documentsTab', '资料库') },
          { value: 'knowledge' as const, label: t('teamShare.knowledgeTab', '知识库') },
        ]}
      />
      {tab === 'documents' && (
        <DocumentsLibraryToolbar onUpload={onUpload} onNewFolder={onNewFolder} />
      )}
    </div>
  )
}
