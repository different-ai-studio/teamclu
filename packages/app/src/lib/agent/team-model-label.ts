import i18n from '@/lib/i18n'

import { TEAM_MODEL_TIERS, TEAM_SHARED_PROVIDER_ID } from './team-provider'

export type TeamGatewayTier = (typeof TEAM_MODEL_TIERS)[number]

const TIER_I18N_KEY: Record<TeamGatewayTier, string> = {
  default: 'settings.llm.teamModelTier.default',
  pro: 'settings.llm.teamModelTier.pro',
  max: 'settings.llm.teamModelTier.max',
}

const ZH_TIER_FALLBACK: Record<TeamGatewayTier, string> = {
  default: '办公',
  pro: '创作',
  max: '代码',
}
const EN_TIER_FALLBACK: Record<TeamGatewayTier, string> = {
  default: 'Mini',
  pro: 'Pro',
  max: 'Max',
}

function tierFallback(tier: TeamGatewayTier): string {
  const lang = i18n.language?.toLowerCase() ?? ''
  return lang.startsWith('zh') ? ZH_TIER_FALLBACK[tier] : EN_TIER_FALLBACK[tier]
}

function isTeamTierId(segment: string): segment is TeamGatewayTier {
  return (TEAM_MODEL_TIERS as readonly string[]).includes(segment)
}

/** Parse a model ref (`team/pro`, `pro`, …) into a gateway tier id, if any. */
export function parseTeamGatewayTierId(modelRef: string): TeamGatewayTier | null {
  const trimmed = modelRef.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const provider = trimmed.slice(0, slash)
    const tier = trimmed.slice(slash + 1)
    if (provider === TEAM_SHARED_PROVIDER_ID && isTeamTierId(tier)) return tier
    return null
  }
  return isTeamTierId(trimmed) ? trimmed : null
}

/** Locale-aware label for one tier (UI only; billing still uses `default` / `pro` / `max`). */
export function teamGatewayTierLabel(tier: TeamGatewayTier): string {
  return i18n.t(TIER_I18N_KEY[tier], tierFallback(tier))
}

/** UI label for a team gateway model ref, or `null` when this is not a team tier. */
export function teamModelDisplayLabelForId(modelRef: string): string | null {
  const tier = parseTeamGatewayTierId(modelRef)
  return tier ? teamGatewayTierLabel(tier) : null
}

export function withTeamModelDisplayLabels<T extends { id: string; displayName?: string }>(
  models: readonly T[],
): T[] {
  return models.map((model) => {
    const label = teamModelDisplayLabelForId(model.id)
    if (!label) return model
    return { ...model, displayName: label }
  })
}

/** Team provider rows in the settings store use bare tier ids (`pro`). */
export function teamProviderModelDisplayName(modelId: string, fallback: string): string {
  return (
    teamModelDisplayLabelForId(modelId) ??
    teamModelDisplayLabelForId(`${TEAM_SHARED_PROVIDER_ID}/${modelId}`) ??
    fallback
  )
}

const LEGACY_TIER_DISPLAY: Record<string, TeamGatewayTier> = {
  办公: 'default',
  创作: 'pro',
  代码: 'max',
  标准: 'default',
  高级: 'pro',
  旗舰: 'max',
  Mini: 'default',
  Pro: 'pro',
  Max: 'max',
  Standard: 'default',
  Advanced: 'pro',
  Flagship: 'max',
}

/** Any model ref or billing tier id → locale label when it is a team gateway tier. */
export function formatModelIdForDisplay(modelRef: string): string {
  const trimmed = modelRef.trim()
  if (!trimmed) return ''
  const fromRef = teamModelDisplayLabelForId(trimmed)
  if (fromRef) return fromRef
  const legacy = LEGACY_TIER_DISPLAY[trimmed]
  if (legacy) return teamGatewayTierLabel(legacy)
  return trimmed
}