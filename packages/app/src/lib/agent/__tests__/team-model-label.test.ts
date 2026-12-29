import { describe, expect, it, vi, beforeEach } from 'vitest'

const language = vi.hoisted(() => ({ current: 'zh-CN' }))

vi.mock('@/lib/i18n', () => ({
  default: {
    get language() {
      return language.current
    },
    t: (key: string, fallback?: string) => fallback ?? key,
  },
}))

const {
  parseTeamGatewayTierId,
  teamGatewayTierLabel,
  teamModelDisplayLabelForId,
  withTeamModelDisplayLabels,
  formatModelIdForDisplay,
} = await import('../team-model-label')

describe('team-model-label', () => {
  beforeEach(() => {
    language.current = 'zh-CN'
  })

  it('parses team/* refs and bare tier ids', () => {
    expect(parseTeamGatewayTierId('team/pro')).toBe('pro')
    expect(parseTeamGatewayTierId('pro')).toBe('pro')
    expect(parseTeamGatewayTierId('anthropic/claude')).toBeNull()
  })

  it('labels tiers in Chinese', () => {
    language.current = 'zh-CN'
    expect(teamGatewayTierLabel('pro')).toBe('创作')
    expect(teamModelDisplayLabelForId('team/pro')).toBe('创作')
  })

  it('labels tiers in English', () => {
    language.current = 'en'
    expect(teamGatewayTierLabel('default')).toBe('Mini')
    expect(teamGatewayTierLabel('pro')).toBe('Pro')
    expect(teamGatewayTierLabel('max')).toBe('Max')
  })

  it('formats billing refs and team/* message stamps', () => {
    language.current = 'zh-CN'
    expect(formatModelIdForDisplay('default')).toBe('办公')
    expect(formatModelIdForDisplay('team/default')).toBe('办公')
    expect(formatModelIdForDisplay('标准')).toBe('办公')
    language.current = 'en'
    expect(formatModelIdForDisplay('team/pro')).toBe('Pro')
  })

  it('overrides catalog display names for team models', () => {
    language.current = 'en'
    const out = withTeamModelDisplayLabels([
      { id: 'team/pro', displayName: '创作' },
      { id: 'deepseek/foo', displayName: 'Bar' },
    ])
    expect(out[0].displayName).toBe('Pro')
    expect(out[1].displayName).toBe('Bar')
  })
})