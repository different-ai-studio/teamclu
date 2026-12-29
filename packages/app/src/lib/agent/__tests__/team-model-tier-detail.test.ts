import { describe, expect, it, vi, beforeEach } from 'vitest'

const language = vi.hoisted(() => ({ current: 'zh-CN' }))

vi.mock('@/lib/i18n', () => ({
  default: {
    get language() {
      return language.current
    },
    t: (_key: string, fallback?: string) => fallback ?? _key,
  },
}))

const { teamModelTierDetail, teamModelTierDetailLabels } = await import('../team-model-tier-detail')

describe('team-model-tier-detail', () => {
  beforeEach(() => {
    language.current = 'zh-CN'
  })

  it('describes the three Chinese tiers with relative cost', () => {
    expect(teamModelTierDetail('default').costLevel).toBe('较低')
    expect(teamModelTierDetail('pro').costLevel).toBe('中等')
    expect(teamModelTierDetail('max').costLevel).toBe('较高')
    expect(teamModelTierDetail('default').meter).toBe(1)
    expect(teamModelTierDetail('max').meter).toBe(3)
    expect(teamModelTierDetail('default').lead).toBe('日常轻量工作。')
    expect(teamModelTierDetail('pro').lead).toBe('要结构和语气的文稿。')
    expect(teamModelTierDetailLabels().suitable).toBe('适合')
  })

  it('falls back to English copy', () => {
    language.current = 'en'
    expect(teamModelTierDetail('pro').costLevel).toBe('Medium')
    expect(teamModelTierDetailLabels().cost).toBe('Cost')
  })
})
