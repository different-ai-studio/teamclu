import * as React from 'react'
import { FileText, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  searchDocuments,
  type DocumentsSearchHit,
} from '@/lib/daemon/daemon-local-client'
import { documentsSearchAbsPath, highlightSnippet } from '@/lib/knowledge/documents-search'
import { materializeDocument } from '@/lib/knowledge/materialize-document'
import { cn } from '@/lib/utils'
import { useWorkspaceStore } from '@/stores/workspace'

export function DocumentsSearchResults({
  teamId,
  documentsRoot,
  query,
}: {
  teamId: string | null
  documentsRoot: string
  query: string
}) {
  const { t } = useTranslation()
  const selectFile = useWorkspaceStore((s) => s.selectFile)
  const [hits, setHits] = React.useState<DocumentsSearchHit[]>([])
  const [loading, setLoading] = React.useState(false)
  const [indexing, setIndexing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [opening, setOpening] = React.useState<string | null>(null)

  React.useEffect(() => {
    const trimmed = query.trim()
    if (!teamId || !trimmed) {
      setHits([])
      setIndexing(false)
      setError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    const timer = window.setTimeout(() => {
      void searchDocuments(teamId, trimmed)
        .then((response) => {
          if (cancelled) return
          setHits(response.results ?? [])
          setIndexing(response.indexing === true)
          setError(null)
        })
        .catch((err: unknown) => {
          if (cancelled) return
          setHits([])
          setError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [teamId, query])

  const openHit = async (hit: DocumentsSearchHit) => {
    const abs = documentsSearchAbsPath(documentsRoot, hit.path)
    if (!abs || !teamId) return
    setOpening(hit.path)
    try {
      if (!hit.materialized && !(await materializeDocument(teamId, hit.path, abs))) {
        toast.error(t('fileExplorer.downloadFailedToast', '下载失败，请检查网络'))
        return
      }
      await selectFile(abs)
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t('fileExplorer.downloadFailedToast', '下载失败，请检查网络'),
      )
    } finally {
      setOpening(null)
    }
  }

  if (loading && hits.length === 0) {
    return (
      <div
        className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted-foreground"
        data-testid="documents-search-loading"
      >
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('documentsSearch.searching', '正在搜索资料库…')}
      </div>
    )
  }

  if (error) {
    return (
      <div className="px-4 py-8 text-center text-[13px] text-muted-foreground" data-testid="documents-search-error">
        {t('documentsSearch.failed', '资料库搜索失败')}
      </div>
    )
  }

  const indexingNote = indexing ? (
    <div className="px-4 py-2 text-[12px] text-faint" data-testid="documents-search-indexing">
      {t('documentsSearch.indexing', '正在读取文件正文，结果可能不全，稍后再搜一次')}
    </div>
  ) : null

  if (hits.length === 0) {
    if (indexingNote) return indexingNote
    return (
      <div className="px-4 py-8 text-center text-[13px] text-muted-foreground" data-testid="documents-search-empty">
        {t('documentsSearch.empty', '没有匹配的资料')}
      </div>
    )
  }

  return (
    <>
      {indexingNote}
      <ul className="flex flex-col gap-0.5 px-1.5 py-1.5" data-testid="documents-search-results">
        {hits.map((hit) => (
          <li key={hit.path}>
            <button
              type="button"
              className={cn(
                'flex w-full flex-col gap-0.5 rounded-[8px] px-2.5 py-2 text-left hover:bg-black/[0.03] dark:hover:bg-white/[0.04]',
                opening === hit.path && 'opacity-70',
              )}
              data-testid="documents-search-hit"
              onClick={() => void openHit(hit)}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate text-[13px] font-medium text-foreground">{hit.name}</span>
                {!hit.materialized && (
                  <span className="shrink-0 rounded-[4px] border border-border px-1 py-px text-[10.5px] text-faint">
                    {t('fileExplorer.notDownloaded', '未下载')}
                  </span>
                )}
              </span>
              <span className="truncate pl-5 font-mono text-[11px] text-faint">{hit.folder}</span>
              {hit.snippet ? (
                <span className="line-clamp-2 pl-5 text-[12px] leading-[1.5] text-muted-foreground">
                  {highlightSnippet(hit.snippet, query).map((part, index) =>
                    part.hit ? (
                      <mark
                        key={`${hit.path}-${index}`}
                        className="rounded-[2px] bg-selected px-0.5 text-foreground"
                      >
                        {part.text}
                      </mark>
                    ) : (
                      <span key={`${hit.path}-${index}`}>{part.text}</span>
                    ),
                  )}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}
