import { getFreshAccessToken } from '@/lib/auth/session-store'
import {
  compactTranscriptForDistill,
  composeKnowledgeDraft,
  parseDistillPayload,
  type SessionDraftMessage,
  type SessionKnowledgeDraft,
} from '@/lib/knowledge/session-knowledge-draft'
import type { KnowledgeSuggestion } from '@/lib/knowledge/inbox-types'
import { useTeamModeStore } from '@/stores/team-mode'

const JSON_SHAPE = `只返回 JSON：
{"title":"短标题","suggestedPath":"<slug>.md","summary":"不超过80字的一句话共识","suggestions":[{"kind":"decision|fact|followup","text":"一条可独立收入知识库的句子"}]}
suggestions 3到8条。kind 只能是 decision、fact、followup。suggestedPath 不能放在 wiki/ 下。`

const SESSION_SYSTEM_PROMPT = `你把一段团队会话提炼成知识库草稿。不要复述聊天过程，不要粘贴原文。
只保留已经达成的共识、决策、口径、后续动作。
${JSON_SHAPE}`

const DOCUMENT_SYSTEM_PROMPT = `你把一份团队资料提炼成知识库草稿。不要粘贴原文全文。
只保留已经写明的结论、口径、要点、后续动作。资料仍在资料库，知识页是共识摘要。
${JSON_SHAPE}`

const MERGE_SYSTEM_PROMPT = `下面是同一份团队资料分段整理出的要点，按原文顺序排列。把它们合成一份知识库草稿。
合并重复的，留下最重要的，各段都要顾到。只用给出的要点，不要补充。
${JSON_SHAPE}`

/** Characters sent to the model at a time. */
const DOCUMENT_PART_CHARS = 6000
/** Past this a file belongs in the Wiki compiler, not in one draft. */
const MAX_DOCUMENT_PARTS = 8
const PARALLEL_PARTS = 3
/** What the review inbox keeps. */
const MAX_SUGGESTIONS = 8

async function runTeamDistill(input: {
  system: string
  user: string
  fetchImpl?: typeof fetch
}): Promise<SessionKnowledgeDraft | null> {
  const config = useTeamModeStore.getState().teamModelConfig
  if (!config?.baseUrl || !config.model) return null
  if (!input.user.trim()) return null

  let token: string
  try {
    token = await getFreshAccessToken()
  } catch {
    return null
  }
  if (!token.trim()) return null

  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const fetchFn = input.fetchImpl ?? fetch
  let resp: Response
  try {
    resp = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: input.system },
          { role: 'user', content: input.user },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    return null
  }
  if (!resp.ok) return null
  const data = (await resp.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: string } }>
  } | null
  const content = data?.choices?.[0]?.message?.content
  if (!content) return null
  return parseDistillPayload(content)
}

export async function distillWithTeamLlm(input: {
  title: string
  messages: SessionDraftMessage[]
  fetchImpl?: typeof fetch
}): Promise<SessionKnowledgeDraft | null> {
  const transcript = compactTranscriptForDistill(input.messages)
  return runTeamDistill({
    system: SESSION_SYSTEM_PROMPT,
    user: `会话标题：${input.title || '（无）'}\n\n${transcript}`,
    fetchImpl: input.fetchImpl,
  })
}

/** Split at a paragraph or line break near the limit, so no sentence is cut. */
export function splitDocument(text: string, size = DOCUMENT_PART_CHARS): string[] {
  const parts: string[] = []
  let rest = text.trim()
  while (rest.length > size) {
    const window = rest.slice(0, size)
    const breaks = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('。') + 1]
    const at = breaks.find((index) => index > size / 2) ?? size
    parts.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) parts.push(rest)
  return parts
}

/** Take from each part in turn, so a long opening cannot crowd out the rest. */
function interleave(drafts: SessionKnowledgeDraft[]): KnowledgeSuggestion[] {
  const out: KnowledgeSuggestion[] = []
  const seen = new Set<string>()
  const longest = Math.max(...drafts.map((draft) => draft.suggestions.length))
  for (let row = 0; row < longest; row += 1) {
    for (const draft of drafts) {
      const item = draft.suggestions[row]
      if (!item || seen.has(item.text)) continue
      seen.add(item.text)
      out.push({ ...item, id: `part-${out.length}-${item.id}` })
    }
  }
  return out
}

/** Say in the draft itself which parts of the file it does not cover. */
function withCoverageNote(
  draft: SessionKnowledgeDraft,
  covered: number,
  total: number,
): SessionKnowledgeDraft {
  if (covered >= total) return draft
  const suggestions: KnowledgeSuggestion[] = [
    ...draft.suggestions.slice(0, MAX_SUGGESTIONS - 1),
    {
      id: 'followup-coverage',
      kind: 'followup',
      text: `这份资料共 ${total} 字，只整理了其中 ${covered} 字，其余部分请对照原文补写`,
    },
  ]
  return {
    ...draft,
    suggestions,
    body: composeKnowledgeDraft({ summary: draft.summary, suggestions }),
  }
}

/**
 * Distill a whole file. A long one is read in parts, and their points are
 * merged by one more call; a part that fails is counted as not covered.
 */
export async function distillDocumentWithTeamLlm(input: {
  title: string
  text: string
  documentPath: string
  fetchImpl?: typeof fetch
}): Promise<SessionKnowledgeDraft | null> {
  const parts = splitDocument(input.text)
  if (parts.length === 0) return null
  const header = `资料标题：${input.title || '（无）'}\n资料路径：${input.documentPath}`
  const distill = (part: string, label: string) =>
    runTeamDistill({
      system: DOCUMENT_SYSTEM_PROMPT,
      user: `${header}${label}\n\n${part}`,
      fetchImpl: input.fetchImpl,
    })
  if (parts.length === 1) return distill(parts[0], '')

  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const selected = parts.slice(0, MAX_DOCUMENT_PARTS)
  const drafts: SessionKnowledgeDraft[] = []
  let covered = 0
  for (let start = 0; start < selected.length; start += PARALLEL_PARTS) {
    const batch = selected.slice(start, start + PARALLEL_PARTS)
    const results = await Promise.all(
      batch.map((part, offset) =>
        distill(part, `\n第 ${start + offset + 1} 段，共 ${parts.length} 段`),
      ),
    )
    // The gateway is down or refusing; more parts would only wait longer.
    if (drafts.length === 0 && results.every((draft) => draft === null)) return null
    results.forEach((draft, offset) => {
      if (!draft) return
      drafts.push(draft)
      covered += batch[offset].length
    })
  }

  const points = interleave(drafts)
  const merged = await runTeamDistill({
    system: MERGE_SYSTEM_PROMPT,
    user: `${header}\n\n${drafts
      .map((draft, index) =>
        [
          `第 ${index + 1} 组：${draft.summary}`,
          ...draft.suggestions.map((item) => `- [${item.kind}] ${item.text}`),
        ].join('\n'),
      )
      .join('\n\n')}`,
    fetchImpl: input.fetchImpl,
  })
  const suggestions = points.slice(0, MAX_SUGGESTIONS)
  const draft = merged ?? {
    ...drafts[0],
    title: input.title || drafts[0].title,
    suggestions,
    body: composeKnowledgeDraft({ summary: drafts[0].summary, suggestions }),
  }
  return withCoverageNote(draft, covered, total)
}
