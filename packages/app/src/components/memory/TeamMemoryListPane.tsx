import * as React from 'react'
import { ChevronRight, Clock, Loader2, Pin, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { useTeamMemoryStore } from '@/stores/team-memory-store'
import { openTeamMemory, openTeamMemoryCandidates } from '@/lib/tabs/knowledge-tabs'
import type { MemoryCategory, MemoryItem } from '@/lib/backend/cloud-api/team-memories'
import {
  MEMORY_CATEGORY_LABELS,
  MEMORY_CATEGORY_ORDER,
  previewMemoryTitle,
} from './labels'

export interface TeamMemoryListPaneProps {
  teamId: string
  filterText?: string
}

/**
 * Second-column Team Memory list embedded inside TeamShareListColumn's
 * 3-way segmented tabs (`资料库 | 知识库 | 记忆`).
 */
export function TeamMemoryListPane({ teamId, filterText = '' }: TeamMemoryListPaneProps) {
  const items = useTeamMemoryStore((s) => s.items)
  const candidates = useTeamMemoryStore((s) => s.candidates)
  const coreBudget = useTeamMemoryStore((s) => s.coreBudget)
  const loading = useTeamMemoryStore((s) => s.loading)
  const error = useTeamMemoryStore((s) => s.error)
  const refresh = useTeamMemoryStore((s) => s.refresh)
  const refreshCandidates = useTeamMemoryStore((s) => s.refreshCandidates)
  const createMemory = useTeamMemoryStore((s) => s.createMemory)

  const [scopeFilter, setScopeFilter] = React.useState<'all' | 'team' | 'personal'>('all')
  const [creating, setCreating] = React.useState(false)
  const [newContent, setNewContent] = React.useState('')
  const [newCategory, setNewCategory] = React.useState<MemoryCategory>('rule')
  const [newScope, setNewScope] = React.useState<'team' | 'personal'>('team')
  const [newPinned, setNewPinned] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (!teamId) return
    void refresh(teamId)
    void refreshCandidates(teamId)
  }, [teamId, refresh, refreshCandidates])

  const filtered = React.useMemo(() => {
    const q = filterText.trim().toLowerCase()
    return items.filter((item) => {
      if (item.status !== 'active') return false
      if (scopeFilter !== 'all' && item.scope !== scopeFilter) return false
      if (q && !item.content.toLowerCase().includes(q)) return false
      return true
    })
  }, [items, scopeFilter, filterText])

  const pinnedItems = React.useMemo(
    () => filtered.filter((m) => m.pinned),
    [filtered],
  )
  const unpinnedByCategory = React.useMemo(() => {
    const map = new Map<MemoryCategory, MemoryItem[]>()
    for (const cat of MEMORY_CATEGORY_ORDER) map.set(cat, [])
    for (const item of filtered) {
      if (item.pinned) continue
      const bucket = map.get(item.category) ?? []
      bucket.push(item)
      map.set(item.category, bucket)
    }
    return map
  }, [filtered])

  const pendingCount = candidates.filter((c) => c.status === 'pending').length
  const nearBudgetCap =
    coreBudget.tokenBudget > 0 &&
    coreBudget.tokenCount / coreBudget.tokenBudget >= 0.85

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = newContent.trim()
    if (trimmed.length < 6) {
      toast.error('记忆内容至少需要 6 个字符')
      return
    }
    setSubmitting(true)
    try {
      const created = await createMemory(teamId, {
        content: trimmed,
        category: newCategory,
        scope: newScope,
        pinned: newPinned,
      })
      setNewContent('')
      setNewPinned(false)
      setCreating(false)
      toast.success('已添加记忆')
      openTeamMemory(created.id, previewMemoryTitle(created))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '新建记忆失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div data-testid="team-memory-list-pane" className="flex flex-col pb-4">
      {/* Scope filter + New button */}
      <div className="flex items-center justify-between gap-2 border-b border-border-soft px-3 py-2">
        <div className="flex items-center gap-1 text-[12px]">
          {(
            [
              ['all', '全部'],
              ['team', '团队'],
              ['personal', '仅自己'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setScopeFilter(key)}
              className={cn(
                'rounded-[6px] px-2 py-0.5 transition-colors',
                scopeFilter === key
                  ? 'bg-selected font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-panel/70 hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <button
          type="button"
          data-testid="team-memory-new-btn"
          onClick={() => setCreating((v) => !v)}
          className="inline-flex items-center gap-1 rounded-[7px] border border-border bg-paper px-2 py-0.5 text-[11.5px] font-medium text-ink-2 hover:bg-panel"
        >
          <Plus className="h-3 w-3" />
          新建
        </button>
      </div>

      {/* Inline quick-create form */}
      {creating && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="mx-3 mt-2 rounded-[10px] border border-border bg-paper p-2.5 text-[12px]"
        >
          <textarea
            rows={2}
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
            placeholder="写一句可复用的团队口径、规则或踩坑经验…"
            className="w-full resize-none rounded-[7px] border border-border bg-background px-2 py-1.5 text-[12.5px] text-foreground outline-none"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <select
                aria-label="新建记忆分类"
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
                className="rounded border border-border bg-panel px-1.5 py-0.5 text-[11px] text-ink-2"
              >
                {MEMORY_CATEGORY_ORDER.map((c) => (
                  <option key={c} value={c}>
                    {MEMORY_CATEGORY_LABELS[c]}
                  </option>
                ))}
              </select>
              <select
                aria-label="新建记忆作用域"
                value={newScope}
                onChange={(e) => setNewScope(e.target.value as 'team' | 'personal')}
                className="rounded border border-border bg-panel px-1.5 py-0.5 text-[11px] text-ink-2"
              >
                <option value="team">全团队</option>
                <option value="personal">仅自己</option>
              </select>
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground">
                <input
                  type="checkbox"
                  checked={newPinned}
                  onChange={(e) => setNewPinned(e.target.checked)}
                />
                常驻
              </label>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="rounded px-2 py-0.5 text-[11.5px] text-muted-foreground hover:bg-panel"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-[6px] bg-foreground px-2.5 py-0.5 text-[11.5px] font-semibold text-paper disabled:opacity-40"
              >
                保存
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Pending candidates strip — mirrors KnowledgeInboxStrip */}
      {pendingCount > 0 && (
        <button
          type="button"
          data-testid="team-memory-pending-strip"
          onClick={() => openTeamMemoryCandidates(`待确认记忆 · ${pendingCount}`)}
          className="mx-2 mt-2 flex items-center justify-between rounded-[8px] border border-border bg-paper px-3 py-2 text-left transition-colors hover:bg-selected/60"
        >
          <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-foreground">
            <Clock className="h-3.5 w-3.5 text-faint" />
            待确认 · <span className="font-mono text-[11.5px]">{pendingCount}</span>
          </span>
          <ChevronRight className="h-3.5 w-3.5 text-faint" />
        </button>
      )}

      {/* Loading / Error / Empty */}
      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          加载中…
        </div>
      ) : error ? (
        <div className="px-4 py-8 text-center text-[12.5px] text-muted-foreground">
          {error}
        </div>
      ) : filtered.length === 0 ? (
        <div className="px-5 py-10 text-center text-[12.5px] leading-[1.6] text-muted-foreground">
          还没有沉淀的团队记忆。
          <br />
          在对话中说「记住：…」，或点击消息上的「记入记忆」即可快速沉淀。
        </div>
      ) : (
        <div className="mt-2 space-y-3">
          {/* Core / Pinned section with token budget bar */}
          <div>
            <div className="flex items-center justify-between px-3 py-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-wide text-faint">
                常驻核心 · <span className="font-mono">{pinnedItems.length}</span>
              </span>
              <span
                data-testid="team-memory-budget"
                className={cn(
                  'font-mono text-[11px]',
                  nearBudgetCap ? 'text-amber-700' : 'text-faint',
                )}
              >
                {coreBudget.tokenCount} / {coreBudget.tokenBudget} tok
              </span>
            </div>
            {nearBudgetCap && (
              <div className="mx-3 mb-1 rounded-[6px] bg-panel px-2 py-1 text-[11px] text-muted-foreground">
                已接近常驻上限，建议取消不常用置顶（仍可通过检索命中）。
              </div>
            )}
            {pinnedItems.length === 0 ? (
              <div className="px-3 py-1 text-[11.5px] text-faint">
                置顶高频硬规则后，每次新会话将自动注入生效。
              </div>
            ) : (
              pinnedItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openTeamMemory(item.id, previewMemoryTitle(item))}
                  className="flex w-full items-start gap-2 px-3 py-1.5 text-left transition-colors hover:bg-panel/70"
                >
                  <Pin className="mt-0.5 h-3 w-3 shrink-0 text-faint" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-foreground">
                      {item.content}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-faint">
                      <span>{MEMORY_CATEGORY_LABELS[item.category]}</span>
                      {item.scope === 'personal' && <span>· 仅自己</span>}
                      {item.stats.hitCount > 0 && <span>· 命中 {item.stats.hitCount}</span>}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>

          {/* Unpinned grouped by category */}
          {MEMORY_CATEGORY_ORDER.map((cat) => {
            const group = unpinnedByCategory.get(cat) ?? []
            if (group.length === 0) return null
            return (
              <div key={cat}>
                <div className="px-3 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
                  {MEMORY_CATEGORY_LABELS[cat]} ·{' '}
                  <span className="font-mono">{group.length}</span>
                </div>
                {group.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => openTeamMemory(item.id, previewMemoryTitle(item))}
                    className="flex w-full items-start gap-2 px-3 py-1.5 text-left transition-colors hover:bg-panel/70"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="line-clamp-2 text-[12.5px] leading-[1.45] text-ink-2">
                        {item.content}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-faint">
                        {item.scope === 'personal' ? <span>仅自己</span> : <span>团队</span>}
                        {item.stats.hitCount > 0 && <span>· 命中 {item.stats.hitCount}</span>}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
