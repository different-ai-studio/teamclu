import { normalizeSupportedLanguage } from '@/lib/locale'

/** Sibling of SKILL.md. UI-only; the agent never reads this file. */
export const SKILL_DISPLAY_FILENAME = '.metadata'

export type SkillDisplayMeta = {
  title?: string
  titleZh?: string
  summary?: string
  summaryZh?: string
}

function nonempty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

/** Parse a `.metadata` JSON body. Invalid / empty → `null` (keep current display). */
export function parseSkillDisplayMeta(raw: string): SkillDisplayMeta | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const title = nonempty(data.title)
    const titleZh = nonempty(data.titleZh) ?? nonempty(data.title_zh)
    const summary = nonempty(data.summary)
    const summaryZh = nonempty(data.summaryZh) ?? nonempty(data.summary_zh)
    if (!title && !titleZh && !summary && !summaryZh) return null
    return { title, titleZh, summary, summaryZh }
  } catch {
    return null
  }
}

function isChinese(language: string | null | undefined): boolean {
  return normalizeSupportedLanguage(language) === 'zh-CN'
}

/**
 * Localized title for the `/` picker. Missing `.metadata` fields fall back to
 * the existing `name` (frontmatter / folder).
 */
export function pickSkillDisplayTitle(
  meta: SkillDisplayMeta | null | undefined,
  fallback: string,
  language: string | null | undefined,
): string {
  if (isChinese(language)) return meta?.titleZh || meta?.title || fallback
  return meta?.title || meta?.titleZh || fallback
}

/**
 * Localized blurb for the `/` picker description panel. Missing fields fall
 * back to the existing SKILL.md `description`.
 */
export function pickSkillDisplaySummary(
  meta: SkillDisplayMeta | null | undefined,
  fallback: string,
  language: string | null | undefined,
): string {
  if (isChinese(language)) return meta?.summaryZh || meta?.summary || fallback
  return meta?.summary || meta?.summaryZh || fallback
}
