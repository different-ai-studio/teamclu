import * as React from 'react'
import { BookOpen, Check, Loader2, Pin, RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend/provider'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useTeamMemoryStore } from '@/stores/team-memory-store'
import { openTeamMemory } from '@/lib/tabs/knowledge-tabs'
import type { MemoryCategory, MemoryItem } from '@/lib/backend/cloud-api/team-memories'
import {
  formatRelativeTimeShort,
  MEMORY_CATEGORY_LABELS,
  MEMORY_CATEGORY_ORDER,
  promoteMemoryToKnowledgeDraft,
} from './labels'
import { MemoryCandidateCard } from './MemoryCandidateCard'

export function TeamMemoryDetailTab({ memoryId }: { memoryId: string }) {
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? null)
  const updateMemory = useTeamMemoryStore((s) => s.updateMemory)
  const archiveMemory = useTeamMemoryStore((s) => s.archiveMemory)

  const [loading, setLoading] = React.useState(true)
  const [memory, setMemory] = React.useState<MemoryItem | null>(null)
  const [replaces, setReplaces] = React.useState<MemoryItem[]>([])
  const [supersededBy, setSupersededBy] = React.useState<MemoryItem | null>(null)
  const [content, setContent] = React.useState('')
  const [category, setCategory] = React.useState<MemoryCategory>('rule')
  const [scope, setScope] = React.useState<'team' | 'personal'>('team')
  const [pinned, setPinned] = React.useState(false)
  const [saving, setSaving] = React.useState(false)

  const load = React.useCallback(async () => {
    if (!teamId) return
    setLoading(true)
    try {
      const api = getBackend().teamMemories
      if (!api) throw new Error('团队记忆接口未配置')
      const res = await api.get(teamId, memoryId)
      setMemory(res.memory)
      setReplaces(res.replaces ?? [])
      setSupersededBy(res.supersededBy ?? null)
      setContent(res.memory.content)
      setCategory(res.memory.category)
      setScope(res.memory.scope === 'personal' ? 'personal' : 'team')
      setPinned(res.memory.pinned)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载记忆失败')
    } finally {
      setLoading(false)
    }
  }, [teamId, memoryId])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleSave = async () => {
    if (!teamId || !memory) return
    setSaving(true)
    try {
      const updated = await updateMemory(teamId, memory.id, {
        content: content.trim(),
        category,
        scope,
        pinned,
      })
      setMemory(updated)
      toast.success('已保存记忆修改')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleArchive = async () => {
    if (!teamId || !memory) return
    setSaving(true)
    try {
      const updated = await archiveMemory(teamId, memory.id)
      setMemory(updated)
      toast.success('已归档，后续会话不再召回')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '归档失败')
    } finally {
      setSaving(false)
    }
  }

  const handleRestore = async () => {
    if (!teamId || !memory) return
    setSaving(true)
    try {
      const updated = await updateMemory(teamId, memory.id, { status: 'active' })
      setMemory(updated)
      toast.success('已恢复为生效状态')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '恢复失败')
    } finally {
      setSaving(false)
    }
  }

  const handlePromote = async () => {
    if (!memory) return
    setSaving(true)
    try {
      await promoteMemoryToKnowledgeDraft({
        id: memory.id,
        category: memory.category,
        content: memory.content,
        sourceSessionId: memory.provenance.sourceSessionId,
      })
      toast.success('已生成知识库草稿并打开审稿页')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '升级失败')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 bg-background text-[13px] text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        加载记忆详情…
      </div>
    )
  }

  if (!memory) {
    return (
      <div className="flex h-full items-center justify-center bg-background text-[13px] text-muted-foreground">
        未找到该记忆条目。
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto bg-background px-8 py-6">
      <div className="mx-auto max-w-[680px] space-y-5">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-faint">
            团队记忆 · {memory.status === 'active' ? '生效中' : memory.status === 'superseded' ? '已被新口径覆盖' : '已归档'}
          </div>
          <h1 className="mt-1 text-[16px] font-bold text-foreground">
            {MEMORY_CATEGORY_LABELS[memory.category]} · {memory.scope === 'personal' ? '仅自己可见' : '全团队共享'}
          </h1>
        </div>

        <div className="rounded-[12px] border border-border bg-paper p-4 space-y-4">
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-muted-foreground">
              记忆正文
            </label>
            <textarea
              rows={4}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              className="w-full resize-none rounded-[8px] border border-border bg-background px-3 py-2 text-[13.5px] leading-[1.65] text-foreground outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div>
              <label className="mb-1 block text-[11.5px] text-muted-foreground">分类</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as MemoryCategory)}
                className="rounded-[7px] border border-border bg-panel px-2.5 py-1 text-[12.5px] text-ink-2"
              >
                {MEMORY_CATEGORY_ORDER.map((c) => (
                  <option key={c} value={c}>
                    {MEMORY_CATEGORY_LABELS[c]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11.5px] text-muted-foreground">作用域</label>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as 'team' | 'personal')}
                className="rounded-[7px] border border-border bg-panel px-2.5 py-1 text-[12.5px] text-ink-2"
              >
                <option value="team">全团队共享</option>
                <option value="personal">仅自己可见</option>
              </select>
            </div>

            <label className="mt-4 inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-ink-2">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
              />
              <Pin className="h-3.5 w-3.5 text-faint" />
              <span>置顶为常驻规则（每次新会话自动注入）</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handlePromote()}
                className="inline-flex items-center gap-1.5 rounded-[7px] border border-border bg-paper px-3 py-1.5 text-[12px] text-ink-2 hover:bg-panel"
              >
                <BookOpen className="h-3.5 w-3.5" />
                升级为知识库草稿
              </button>
              {memory.status === 'active' ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleArchive()}
                  className="inline-flex items-center gap-1.5 rounded-[7px] px-3 py-1.5 text-[12px] text-muted-foreground hover:bg-panel hover:text-foreground"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  归档
                </button>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRestore()}
                  className="inline-flex items-center gap-1.5 rounded-[7px] border border-border px-3 py-1.5 text-[12px] text-ink-2 hover:bg-panel"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  恢复生效
                </button>
              )}
            </div>

            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-[7px] bg-foreground px-4 py-1.5 text-[12.5px] font-semibold text-paper hover:opacity-90 disabled:opacity-40"
            >
              <Check className="h-3.5 w-3.5" />
              保存修改
            </button>
          </div>
        </div>

        {/* Provenance & stats */}
        <div className="rounded-[12px] border border-border bg-paper p-4 text-[12px] text-muted-foreground space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-faint">
            溯源与使用统计
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11.5px]">
            <span>命中次数：{memory.stats.hitCount}</span>
            <span>最近命中：{formatRelativeTimeShort(memory.stats.lastUsedAt)}</span>
            <span>更新时间：{memory.updatedAt.slice(0, 10)}</span>
          </div>
          {memory.provenance.evidenceQuote && (
            <div className="pt-1 text-[12px] text-ink-2">
              原话摘要：「{memory.provenance.evidenceQuote}」
            </div>
          )}
          {supersededBy && (
            <div className="pt-1">
              已被新口径覆盖：
              <button
                type="button"
                onClick={() => openTeamMemory(supersededBy.id, supersededBy.content.slice(0, 18))}
                className="ml-1 text-foreground underline underline-offset-2"
              >
                {supersededBy.content}
              </button>
            </div>
          )}
          {replaces.length > 0 && (
            <div className="pt-1 space-y-1">
              <div className="text-faint">曾覆盖的历史口径：</div>
              {replaces.map((old) => (
                <div key={old.id} className="text-faint line-through">
                  {old.content}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function TeamMemoryCandidatesTab() {
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? null)
  const candidates = useTeamMemoryStore((s) => s.candidates)
  const loading = useTeamMemoryStore((s) => s.candidatesLoading)
  const refreshCandidates = useTeamMemoryStore((s) => s.refreshCandidates)

  React.useEffect(() => {
    if (teamId) void refreshCandidates(teamId)
  }, [teamId, refreshCandidates])

  const pending = candidates.filter((c) => c.status === 'pending')

  return (
    <div className="h-full overflow-y-auto bg-background px-8 py-6">
      <div className="mx-auto max-w-[640px] space-y-4">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-faint">
            团队记忆 · 待确认
          </div>
          <h1 className="mt-1 text-[16px] font-bold text-foreground">
            待确认记忆（{pending.length}）
          </h1>
          <p className="mt-1 text-[12.5px] text-muted-foreground">
            确认前不会对其他成员或后续会话生效；确认后立即可被检索或置顶为常驻规则。
          </p>
        </div>

        {loading && pending.length === 0 ? (
          <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            加载中…
          </div>
        ) : pending.length === 0 ? (
          <div className="rounded-[10px] border border-border bg-paper px-5 py-8 text-center text-[13px] text-muted-foreground">
            当前没有待确认的记忆建议。
          </div>
        ) : (
          teamId && (
            <div className="space-y-3">
              {pending.map((cand) => (
                <MemoryCandidateCard
                  key={cand.id}
                  teamId={teamId}
                  candidate={cand}
                  className="max-w-none"
                />
              ))}
            </div>
          )
        )}
      </div>
    </div>
  )
}
