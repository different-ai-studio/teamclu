import { describe, expect, it } from 'vitest'
import {
  parseSkillDisplayMeta,
  pickSkillDisplaySummary,
  pickSkillDisplayTitle,
} from '@/lib/skills/skill-display'

const meta = {
  title: 'App actions',
  titleZh: '应用动作',
  summary: 'Let an app page ask its agent to do work.',
  summaryZh: '页面让应用的智能体做事。',
}

describe('parseSkillDisplayMeta', () => {
  it('reads underscore keys from the on-disk file', () => {
    expect(
      parseSkillDisplayMeta(
        '{"title":"App actions","title_zh":"应用动作","summary":"Short.","summary_zh":"短句。"}',
      ),
    ).toEqual({
      title: 'App actions',
      titleZh: '应用动作',
      summary: 'Short.',
      summaryZh: '短句。',
    })
  })

  it('returns null for missing, empty, or invalid JSON', () => {
    expect(parseSkillDisplayMeta('')).toBeNull()
    expect(parseSkillDisplayMeta('{"title":"  "}')).toBeNull()
    expect(parseSkillDisplayMeta('not json')).toBeNull()
  })
})

describe('pickSkillDisplayTitle / Summary', () => {
  it('picks zh-CN fields, then English, then the current display fallback', () => {
    expect(pickSkillDisplayTitle(meta, 'app-actions', 'zh-CN')).toBe('应用动作')
    expect(pickSkillDisplayTitle(meta, 'app-actions', 'en')).toBe('App actions')
    expect(pickSkillDisplayTitle(null, 'app-actions', 'zh-CN')).toBe('app-actions')
    expect(pickSkillDisplaySummary(null, 'Use when…', 'zh-CN')).toBe('Use when…')
    expect(pickSkillDisplaySummary(meta, 'Use when…', 'zh-CN')).toBe('页面让应用的智能体做事。')
    expect(pickSkillDisplaySummary(meta, 'Use when…', 'en')).toBe(
      'Let an app page ask its agent to do work.',
    )
  })
})
