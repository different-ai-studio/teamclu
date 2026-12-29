import * as React from 'react'
import { BookOpen, FileText } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  isDocumentSource,
  openKnowledgeSource,
  type KnowledgeSource,
} from '@/lib/knowledge/knowledge-sources'

/** The team-library pages an answer was built from. */
export function KnowledgeSources({ sources }: { sources: KnowledgeSource[] }) {
  const { t } = useTranslation()
  const [opening, setOpening] = React.useState<string | null>(null)

  if (sources.length === 0) return null

  const open = async (source: KnowledgeSource) => {
    if (opening) return
    setOpening(source.sourceRef)
    try {
      const result = await openKnowledgeSource(source)
      if (result === 'missing') {
        toast.error(
          t('chat.knowledgeSources.missing', '本地没有这份知识，等同步完成后再打开'),
        )
      } else if (result === 'changed') {
        toast.info(
          t('chat.knowledgeSources.changed', '回答引用的是当时内容，当前文件已更新'),
        )
      }
    } catch (error) {
      console.error('[KnowledgeSources] open failed:', error)
      toast.error(t('chat.knowledgeSources.openFailed', '打不开这份知识'), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setOpening(null)
    }
  }

  return (
    <div
      className="mt-3 flex max-w-[min(720px,100%)] flex-col gap-1.5"
      data-testid="knowledge-sources"
    >
      <div className="text-[11.5px] text-faint">
        {t('chat.knowledgeSources.heading', '参考来源 · {{count}}', { count: sources.length })}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {sources.map((source) => {
          const Icon = isDocumentSource(source) ? FileText : BookOpen
          return (
            <button
              key={source.sourceRef}
              type="button"
              title={source.path}
              disabled={opening === source.sourceRef}
              onClick={() => void open(source)}
              className="flex max-w-full items-center gap-1.5 rounded-[8px] border border-border-soft bg-paper px-2.5 py-1.5 text-left text-[12px] text-foreground hover:bg-selected disabled:opacity-60"
              data-testid="knowledge-source"
            >
              <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate font-medium">{source.title}</span>
              {source.heading && source.heading !== source.title ? (
                <span className="truncate text-muted-foreground">{source.heading}</span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}
