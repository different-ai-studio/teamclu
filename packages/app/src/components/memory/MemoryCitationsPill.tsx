import * as React from 'react'
import { ArrowUpRight, BookOpen, Brain, Check, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { useTeamMemoryStore } from '@/stores/team-memory-store'
import { openTeamMemory } from '@/lib/tabs/knowledge-tabs'
import type { MemoryCategory } from '@/lib/backend/cloud-api/team-memories'
import { MEMORY_CATEGORY_LABELS, promoteMemoryToKnowledgeDraft } from './labels'

export interface CitedMemoryRef {
  memoryId: string
  category: string
  scope: string
  snippet: string
}

export interface MemoryCitationsPillProps {
  teamId: string
  citations: CitedMemoryRef[]
  sessionId?: string
  className?: string
}

/**
 * Quiet "团队记忆 · N" pill anchored below an Agent note (33px gutter aligned).
 * Clicking opens an inline popover to edit, mark outdated, or promote to Knowledge Inbox.
 */
export function MemoryCitationsPill({
  teamId,
  citations,
  sessionId,
  className,
}: MemoryCitationsPillProps) {
  const [open, setOpen] = React.useState(false)
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [draftText, setDraftText] = React.useState('')
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [archivedIds, setArchivedIds] = React.useState<Set<string>>(() => new Set())
  const [editedTextById, setEditedTextById] = React.useState<Record<string, string>>({})

  const updateMemory = useTeamMemoryStore((s) => s.updateMemory)
  const archiveMemory = useTeamMemoryStore((s) => s.archiveMemory)
  const pinnedCount = useTeamMemoryStore(
    (s) => s.items.filter((m) => m.pinned && m.status === 'active').length,
  )

  if (!citations.length) return null

  const startEdit = (cite: CitedMemoryRef) => {
    setEditingId(cite.memoryId)
    setDraftText(editedTextById[cite.memoryId] ?? cite.snippet)
  }

  const saveEdit = async (memoryId: string) => {
    const trimmed = draftText.trim()
    if (trimmed.length < 6) {
      toast.error('记忆内容至少需要 6 个字符')
      return
    }
    setBusyId(memoryId)
    try {
      await updateMemory(teamId, memoryId, { content: trimmed })
      setEditedTextById((prev) => ({ ...prev, [memoryId]: trimmed }))
      setEditingId(null)
      toast.success('已更新团队记忆')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新失败')
    } finally {
      setBusyId(null)
    }
  }

  const handleArchive = async (memoryId: string) => {
    setBusyId(memoryId)
    try {
      await archiveMemory(teamId, memoryId)
      setArchivedIds((prev) => new Set(prev).add(memoryId))
      toast.success('已标记过时并归档，后续会话不再召回')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '归档失败')
    } finally {
      setBusyId(null)
    }
  }

  const handlePromote = async (cite: CitedMemoryRef) => {
    setBusyId(cite.memoryId)
    try {
      await promoteMemoryToKnowledgeDraft({
        id: cite.memoryId,
        category: cite.category,
        content: editedTextById[cite.memoryId] ?? cite.snippet,
        sourceSessionId: sessionId,
      })
      toast.success('已生成知识库草稿并打开审稿页')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '升级到知识库失败')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className={cn('relative mt-1.5', className)}>
      <button
        type="button"
        data-testid="memory-citations-pill"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-[7px] border border-border bg-paper px-2.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-panel hover:text-foreground"
      >
        <Brain className="h-3.5 w-3.5 text-faint" />
        <span>团队记忆 · {citations.length}</span>
      </button>

      {open && (
        <div
          data-testid="memory-citations-popover"
          className="mt-1.5 w-full max-w-[420px] rounded-[10px] border border-border bg-paper p-2.5 text-[12.5px] shadow-sm"
        >
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-faint">
            <span>本次显式召回的团队记忆</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-muted-foreground hover:text-foreground"
            >
              收起
            </button>
          </div>

          <div className="space-y-2">
            {citations.map((cite) => {
              const isArchived = archivedIds.has(cite.memoryId)
              const displayText = editedTextById[cite.memoryId] ?? cite.snippet
              const catLabel =
                MEMORY_CATEGORY_LABELS[cite.category as MemoryCategory] ?? cite.category

              return (
                <div
                  key={cite.memoryId}
                  className={cn(
                    'rounded-[8px] border border-border-soft bg-background/60 px-2.5 py-2',
                    isArchived && 'opacity-50',
                  )}
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="rounded bg-panel px-1.5 py-0.5 text-[10.5px] text-ink-2">
                      {catLabel} · {cite.scope === 'personal' ? '仅自己' : '团队'}
                    </span>
                    <button
                      type="button"
                      onClick={() => openTeamMemory(cite.memoryId, displayText.slice(0, 18))}
                      className="inline-flex items-center gap-0.5 text-[11px] text-faint hover:text-foreground"
                    >
                      详情
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  </div>

                  {editingId === cite.memoryId ? (
                    <div className="space-y-1.5">
                      <textarea
                        rows={2}
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        aria-label="修正记忆"
                        className="w-full resize-none rounded border border-border bg-paper px-2 py-1 text-[12.5px] text-foreground outline-none"
                      />
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="rounded px-2 py-0.5 text-[11.5px] text-muted-foreground hover:bg-panel"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={busyId === cite.memoryId}
                          onClick={() => void saveEdit(cite.memoryId)}
                          className="inline-flex items-center gap-1 rounded bg-foreground px-2 py-0.5 text-[11.5px] font-medium text-paper"
                        >
                          <Check className="h-3 w-3" />
                          保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p
                      className={cn(
                        'text-[12.5px] leading-[1.55] text-ink-2',
                        isArchived && 'line-through',
                      )}
                    >
                      {displayText}
                    </p>
                  )}

                  {!isArchived && editingId !== cite.memoryId && (
                    <div className="mt-1.5 flex items-center gap-3 text-[11.5px] text-muted-foreground">
                      <button
                        type="button"
                        disabled={busyId === cite.memoryId}
                        onClick={() => startEdit(cite)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        <Pencil className="h-3 w-3" />
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={busyId === cite.memoryId}
                        onClick={() => void handleArchive(cite.memoryId)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        <Trash2 className="h-3 w-3" />
                        标记过时
                      </button>
                      <button
                        type="button"
                        disabled={busyId === cite.memoryId}
                        onClick={() => void handlePromote(cite)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        <BookOpen className="h-3 w-3" />
                        升级为知识库
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {pinnedCount > 0 && (
            <div className="mt-2 border-t border-border-soft pt-1.5 font-mono text-[11px] text-faint">
              另有 {pinnedCount} 条常驻团队规则在本会话生效
            </div>
          )}
        </div>
      )}
    </div>
  )
}
