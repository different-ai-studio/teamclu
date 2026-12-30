import { getFreshAccessToken } from '@/lib/auth/session-store'
import { useTeamModeStore } from '@/stores/team-mode'
import type { MemoryCategory } from '@/lib/backend/cloud-api/team-memories'

export interface DistilledMemoryDraft {
  content: string
  category: MemoryCategory
  scope: 'team' | 'personal'
}

const VALID_CATEGORIES = new Set<MemoryCategory>([
  'rule',
  'glossary',
  'context',
  'pitfall',
  'preference',
])

const DISTILL_SYSTEM_PROMPT = `你把一段团队对话中的单条消息提炼成一条可独立复用的“团队记忆”。
只返回严格 JSON：
{"content":"12到120字的独立陈述句，不能包含‘刚才那个/这份表’等未解析指代词，不要包含密钥或手机号","category":"rule|glossary|context|pitfall|preference","scope":"team|personal"}`

function heuristicDistill(text: string): DistilledMemoryDraft {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const truncated = cleaned.length > 140 ? `${cleaned.slice(0, 137)}…` : cleaned
  let category: MemoryCategory = 'context'
  if (/必须|禁止|不要|规范|规定|流程|发版|上线/.test(truncated)) {
    category = 'rule'
  } else if (/口径|定义|是指|指标|不包含|包含/.test(truncated)) {
    category = 'glossary'
  } else if (/坑|报错|失败|超时|注意|限制|分页/.test(truncated)) {
    category = 'pitfall'
  } else if (/偏好|格式|风格|习惯|表格|简短/.test(truncated)) {
    category = 'preference'
  }
  return {
    content: truncated.length >= 6 ? truncated : `团队约定：${truncated}`,
    category,
    scope: 'team',
  }
}

function parseDistillJson(raw: string): DistilledMemoryDraft | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>
    const content = String(parsed.content ?? '').trim()
    if (content.length < 6) return null
    const rawCat = String(parsed.category ?? 'context').trim() as MemoryCategory
    const category: MemoryCategory = VALID_CATEGORIES.has(rawCat) ? rawCat : 'context'
    const scope = parsed.scope === 'personal' ? 'personal' : 'team'
    return { content: content.slice(0, 300), category, scope }
  } catch {
    return null
  }
}

export async function distillMessageToMemory(input: {
  messageContent: string
  previousContext?: string
  fetchImpl?: typeof fetch
}): Promise<DistilledMemoryDraft> {
  const fallback = heuristicDistill(input.messageContent)
  const config = useTeamModeStore.getState().teamModelConfig
  if (!config?.baseUrl || !config.model) return fallback

  let token: string
  try {
    token = await getFreshAccessToken()
  } catch {
    return fallback
  }
  if (!token.trim()) return fallback

  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const userPrompt = input.previousContext
    ? `前一条上下文：${input.previousContext.slice(0, 500)}\n\n待提炼消息：${input.messageContent.slice(0, 1200)}`
    : `待提炼消息：${input.messageContent.slice(0, 1200)}`

  try {
    const fetchFn = input.fetchImpl ?? fetch
    const resp = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: DISTILL_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(12_000),
    })
    if (!resp.ok) return fallback
    const data = (await resp.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>
    } | null
    const raw = data?.choices?.[0]?.message?.content
    if (!raw) return fallback
    return parseDistillJson(raw) ?? fallback
  } catch {
    return fallback
  }
}
