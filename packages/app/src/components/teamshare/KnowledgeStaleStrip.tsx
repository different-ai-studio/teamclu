import * as React from 'react'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { joinPathLike } from '@/lib/fs-path'
import { getKnowledgeHealth, type KnowledgeHealth } from '@/lib/knowledge/inbox-client'
import { cn } from '@/lib/utils'
import { useWorkspaceStore } from '@/stores/workspace'

/** Vault pages whose own date is past the freshness window. Collapsed by default. */
export function KnowledgeStaleStrip({ vaultRoot }: { vaultRoot: string }) {
  const { t } = useTranslation()
  const selectFile = useWorkspaceStore((s) => s.selectFile)
  const [health, setHealth] = React.useState<KnowledgeHealth | null>(null)
  const [open, setOpen] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setHealth(null)
    getKnowledgeHealth()
      .then((next) => {
        if (!cancelled) setHealth(next)
      })
      .catch((error) => {
        // An older daemon has no such route; the tree below still works.
        console.warn('[KnowledgeStaleStrip] load failed:', error)
      })
    return () => {
      cancelled = true
    }
  }, [vaultRoot])

  const count = health ? health.staleRunbooks + health.staleUpdatedPages : 0
  if (!health || count === 0) return null
  const hidden = count - health.stalePages.length

  return (
    <div className="shrink-0 border-b border-border-soft px-2 py-1.5" data-testid="knowledge-stale">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1 rounded-[8px] px-2 py-1 text-left text-[11.5px] text-muted-foreground hover:bg-selected"
      >
        <ChevronRight
          className={cn('h-3 w-3 shrink-0 transition-transform', open && 'rotate-90')}
          aria-hidden
        />
        {t('knowledgeStale.title', '可能过期 · {{count}}', { count })}
      </button>
      {open ? (
        <div className="max-h-56 overflow-y-auto">
          {health.stalePages.map((page) => (
            <button
              key={page.path}
              type="button"
              title={page.path}
              onClick={() => void selectFile(joinPathLike(vaultRoot, page.path))}
              className="flex w-full items-baseline gap-2 rounded-[8px] px-2 py-1 text-left hover:bg-selected"
            >
              <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
                {page.title}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-faint">{page.date}</span>
            </button>
          ))}
          {hidden > 0 ? (
            <div className="px-2 py-1 text-[11.5px] text-faint">
              {t('knowledgeStale.more', '还有 {{count}} 页', { count: hidden })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
