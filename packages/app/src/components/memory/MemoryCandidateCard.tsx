import * as React from 'react'
import { Check, Pin, RotateCcw, ShieldAlert, X } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import type {
  MemoryCandidate,
  MemoryCategory,
  MemoryItem,
} from '@/lib/backend/cloud-api/team-memories'
import { useTeamMemoryStore } from '@/stores/team-memory-store'
import { openTeamMemory } from '@/lib/tabs/knowledge-tabs'
import { MEMORY_CATEGORY_LABELS, MEMORY_CATEGORY_ORDER } from './labels'

export interface MemoryCandidateCardProps {
  teamId: string
  candidate: MemoryCandidate
  onDismissed?: () => void
  className?: string
}

/**
 * Editorial Calm 1-second confirmation card anchored beneath an Agent reply
 * (33px gutter aligned). Uses paper/panel/foreground ink tokens only — NO coral.
 */
export function MemoryCandidateCard({
  teamId,
  candidate,
  onDismissed,
  className,
}: MemoryCandidateCardProps) {
  const approveCandidate = useTeamMemoryStore((s) => s.approveCandidate)
  const rejectCandidate = useTeamMemoryStore((s) => s.rejectCandidate)
  const undoApproved = useTeamMemoryStore((s) => s.undoApproved)

  const [content, setContent] = React.useState(candidate.content)
  const [category, setCategory] = React.useState<MemoryCategory>(candidate.category)
  const [scope, setScope] = React.useState<'team' | 'personal'>(
    candidate.scope === 'personal' ? 'personal' : 'team',
  )
  const [pinned, setPinned] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [receipt, setReceipt] = React.useState<{
    memory: MemoryItem
    supersededId: string | null
    undoUntil: number
  } | null>(null)
  const [dismissed, setDismissed] = React.useState(false)

  const isUpdate = Boolean(candidate.suggestedSupersede)

  const handleApprove = async (keepAsNew = false) => {
    const trimmed = content.trim()
    if (trimmed.length < 6) {
      toast.error('记忆内容至少需要 6 个字符')
      return
    }
    setSubmitting(true)
    try {
      const res = await approveCandidate(teamId, candidate.id, {
        content: trimmed,
        category,
        scope,
        pinned,
        keepAsNew,
        supersedeMemoryId: keepAsNew ? null : candidate.suggestedSupersedeId,
      })
      setReceipt({
        memory: res.memory,
        supersededId: res.supersededMemory?.id ?? null,
        undoUntil: Date.now() + 5_000,
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '写入记忆失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleReject = async () => {
    setSubmitting(true)
    try {
      await rejectCandidate(teamId, candidate.id, candidate.sessionId)
      setDismissed(true)
      onDismissed?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '忽略失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleUndo = async () => {
    if (!receipt) return
    setSubmitting(true)
    try {
      await undoApproved(teamId, receipt.memory.id, receipt.supersededId)
      toast.success('已撤销本次写入')
      setDismissed(true)
      onDismissed?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '撤销失败')
    } finally {
      setSubmitting(false)
    }
  }

  if (dismissed) return null

  if (receipt) {
    const canUndo = Date.now() <= receipt.undoUntil
    return (
      <div
        data-testid="memory-candidate-receipt"
        className={cn(
          'mt-1.5 flex items-center gap-2 text-[12px] text-faint',
          className,
        )}
      >
        <Check className="h-3.5 w-3.5 text-emerald-600" />
        <span>
          已写入{receipt.memory.scope === 'personal' ? '个人' : '团队'}记忆 ·{' '}
          {MEMORY_CATEGORY_LABELS[receipt.memory.category]}
        </span>
        <button
          type="button"
          className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          onClick={() =>
            openTeamMemory(
              receipt.memory.id,
              receipt.memory.content.slice(0, 20),
            )
          }
        >
          查看
        </button>
        {canUndo && (
          <button
            type="button"
            disabled={submitting}
            className="inline-flex items-center gap-0.5 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => void handleUndo()}
          >
            <RotateCcw className="h-3 w-3" />
            撤销
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      data-testid="memory-candidate-card"
      className={cn(
        'mt-2 max-w-[560px] rounded-[10px] border border-border bg-paper px-3 py-2.5 text-[12.5px] text-foreground',
        className,
      )}
    >
      {/* Header strip */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[11.5px] font-semibold text-ink-2">
            {isUpdate ? '更新已有记忆' : '记忆建议'}
          </span>
          <span className="text-faint">·</span>
          <select
            aria-label="记忆分类"
            value={category}
            onChange={(e) => setCategory(e.target.value as MemoryCategory)}
            className="rounded-[6px] border border-border bg-panel px-1.5 py-0.5 text-[11px] text-ink-2 outline-none"
          >
            {MEMORY_CATEGORY_ORDER.map((cat) => (
              <option key={cat} value={cat}>
                {MEMORY_CATEGORY_LABELS[cat]}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="作用域"
            value={scope}
            onChange={(e) => setScope(e.target.value as 'team' | 'personal')}
            className="rounded-[6px] border border-border bg-panel px-1.5 py-0.5 text-[11px] text-ink-2 outline-none"
          >
            <option value="team">全团队</option>
            <option value="personal">仅自己</option>
          </select>
          <button
            type="button"
            aria-label="忽略"
            disabled={submitting}
            onClick={() => void handleReject()}
            className="rounded p-0.5 text-faint hover:bg-panel hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Redaction notice if PII was masked */}
      {candidate.redactionWarnings.length > 0 && (
        <div className="mt-2 flex items-center gap-1.5 rounded-[7px] bg-panel px-2 py-1 text-[11.5px] text-muted-foreground">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" />
          <span>
            已自动脱敏：
            {candidate.redactionWarnings.map((w) => `${w.label}(${w.count})`).join('、')}
            ，请核对后确认。
          </span>
        </div>
      )}

      {/* Body: diff mode vs single editable statement */}
      <div className="mt-2 space-y-1.5">
        {candidate.suggestedSupersede && (
          <div className="flex items-baseline gap-2 text-[12px] text-faint">
            <span className="shrink-0 font-mono text-[10.5px]">旧</span>
            <span className="line-through">{candidate.suggestedSupersede.content}</span>
          </div>
        )}

        <div className="flex items-baseline gap-2">
          {isUpdate && (
            <span className="shrink-0 font-mono text-[10.5px] font-semibold text-ink-2">
              新
            </span>
          )}
          {editing ? (
            <textarea
              autoFocus
              rows={2}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onBlur={() => setEditing(false)}
              aria-label="编辑记忆内容"
              className="w-full resize-none rounded-[7px] border border-border bg-background px-2 py-1 text-[13px] leading-[1.55] text-foreground outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              title="点击原地编辑"
              className="w-full rounded-[6px] text-left text-[13px] leading-[1.55] text-foreground hover:bg-background/80"
            >
              {content}
            </button>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <input
            type="checkbox"
            checked={pinned}
            onChange={(e) => setPinned(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border accent-foreground"
          />
          <Pin className="h-3 w-3 text-faint" />
          <span>置顶为常驻规则</span>
        </label>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleReject()}
            className="rounded-[7px] px-2.5 py-1 text-[12px] text-muted-foreground hover:bg-panel hover:text-foreground"
          >
            忽略
          </button>
          {isUpdate && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleApprove(true)}
              className="rounded-[7px] border border-border bg-paper px-2.5 py-1 text-[12px] text-ink-2 hover:bg-panel"
            >
              另存新条
            </button>
          )}
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleApprove(false)}
            className="rounded-[7px] bg-foreground px-3 py-1 text-[12px] font-semibold text-paper hover:opacity-90 disabled:opacity-40"
          >
            {isUpdate
              ? '覆盖更新'
              : scope === 'personal'
                ? '写入个人记忆'
                : '写入团队记忆'}
          </button>
        </div>
      </div>
    </div>
  )
}
