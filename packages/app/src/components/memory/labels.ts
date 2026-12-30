import { proposeKnowledgeCandidate } from '@/lib/knowledge/inbox-client'
import { openKnowledgeReview } from '@/lib/tabs/knowledge-tabs'
import type { MemoryCategory, MemoryItem, MemoryScope } from '@/lib/backend/cloud-api/team-memories'

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  rule: '规则',
  glossary: '口径',
  context: '背景',
  pitfall: '踩坑',
  preference: '偏好',
}

export const MEMORY_CATEGORY_ORDER: MemoryCategory[] = [
  'rule',
  'glossary',
  'pitfall',
  'context',
  'preference',
]

export const MEMORY_SCOPE_LABELS: Record<MemoryScope, string> = {
  team: '全团队',
  personal: '仅自己',
  role: '指定角色',
}

export async function promoteMemoryToKnowledgeDraft(memory: {
  id: string
  category: string
  content: string
  sourceSessionId?: string | null
}) {
  const catLabel =
    MEMORY_CATEGORY_LABELS[memory.category as MemoryCategory] ?? memory.category
  const shortTitle = memory.content.replace(/\s+/g, ' ').trim().slice(0, 24)
  const title = `${catLabel}：${shortTitle}`
  const body = `## 核心结论\n\n${memory.content}\n\n> 来源：团队记忆（\`${memory.id}\`）\n`
  const created = await proposeKnowledgeCandidate({
    title,
    content: body,
    sessionId: memory.sourceSessionId ?? undefined,
    source: 'message',
    summary: memory.content.slice(0, 80),
  })
  openKnowledgeReview(created.id, title)
  return created
}

export function formatRelativeTimeShort(iso: string | null | undefined): string {
  if (!iso) return '尚未命中'
  const ts = new Date(iso).getTime()
  if (Number.isNaN(ts)) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay} 天前`
}

export function previewMemoryTitle(item: Pick<MemoryItem, 'content'>): string {
  const oneLine = item.content.replace(/\s+/g, ' ').trim()
  return oneLine.length > 48 ? `${oneLine.slice(0, 46)}…` : oneLine
}
