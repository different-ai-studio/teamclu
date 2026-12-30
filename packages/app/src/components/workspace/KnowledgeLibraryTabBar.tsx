import { useTranslation } from 'react-i18next'

import { QuickFilterChips } from '@/components/ui/quick-filter-chips'

/**
 * 资料库 / 知识库.
 *
 * Upload and new-folder live in the column header as icons. This row is only
 * the two tabs, so a 280px documents column does not have to share its width
 * with labeled actions. The chips stay one line and refuse to shrink: a
 * Chinese label's min-content width is one character, and a chip that shrinks
 * wraps inside its own background.
 */
export function KnowledgeLibraryTabBar({
  tab,
  onTabChange,
}: {
  tab: 'documents' | 'knowledge' | 'memory'
  onTabChange: (tab: 'documents' | 'knowledge' | 'memory') => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className="flex min-w-0 shrink-0 items-center border-b border-border px-3 py-2"
      data-testid="knowledge-library-tabbar"
    >
      <QuickFilterChips
        value={tab}
        onChange={onTabChange}
        ariaLabel={t('teamShare.knowledgeTabs', '资料库、知识库与记忆')}
        testIdPrefix="knowledge-tab"
        className="shrink-0 flex-nowrap"
        // No counts: 资料库 lists what the manifest knows as well as what
        // is on disk, and a number from the disk alone would undercount.
        chips={[
          { value: 'documents' as const, label: t('teamShare.documentsTab', '资料库') },
          { value: 'knowledge' as const, label: t('teamShare.knowledgeTab', '知识库') },
          { value: 'memory' as const, label: t('teamShare.memoryTab', '记忆') },
        ]}
      />
    </div>
  )
}
