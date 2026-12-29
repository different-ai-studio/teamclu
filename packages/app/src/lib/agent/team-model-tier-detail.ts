import i18n from '@/lib/i18n'

import type { TeamGatewayTier } from './team-model-label'

export interface TeamModelTierDetailCopy {
  lead: string
  uses: [string, string, string]
  avoid: string
  costLevel: string
  meter: 1 | 2 | 3
}

const METER: Record<TeamGatewayTier, 1 | 2 | 3> = {
  default: 1,
  pro: 2,
  max: 3,
}

const ZH_FALLBACK: Record<TeamGatewayTier, Omit<TeamModelTierDetailCopy, 'meter'>> = {
  default: {
    lead: '日常轻量工作。',
    uses: ['问答、纪要、改写、翻译', '整理待办、跟进简单事项', '日常短对话'],
    avoid: '长方案、复杂代码、多步排查',
    costLevel: '较低',
  },
  pro: {
    lead: '要结构和语气的文稿。',
    uses: ['写方案、起草长文', '对外口径、润色表达', '需要完整结构和层次的稿件'],
    avoid: '简单问答用办公就够',
    costLevel: '中等',
  },
  max: {
    lead: '写代码和复杂任务。',
    uses: ['读改代码、排查故障', '多步骤推理和长链路任务', '办公、创作不够用时'],
    avoid: '日常问答和普通写作',
    costLevel: '较高',
  },
}

const EN_FALLBACK: Record<TeamGatewayTier, Omit<TeamModelTierDetailCopy, 'meter'>> = {
  default: {
    lead: 'Everyday light work.',
    uses: ['Q&A, notes, rewrite, translate', 'Todos and simple follow-ups', 'Short everyday chats'],
    avoid: 'Long proposals, complex code, multi-step debugging',
    costLevel: 'Lower',
  },
  pro: {
    lead: 'Drafts that need structure and tone.',
    uses: ['Proposals and long drafts', 'External wording and polish', 'Documents that need clear structure'],
    avoid: 'Simple Q&A is enough on Mini',
    costLevel: 'Medium',
  },
  max: {
    lead: 'Coding and complex tasks.',
    uses: ['Read and edit code, debug failures', 'Multi-step reasoning and long tasks', 'When Mini or Pro is not enough'],
    avoid: 'Everyday Q&A and ordinary writing',
    costLevel: 'Higher',
  },
}

function fallbackFor(tier: TeamGatewayTier): Omit<TeamModelTierDetailCopy, 'meter'> {
  const lang = i18n.language?.toLowerCase() ?? ''
  return lang.startsWith('zh') ? ZH_FALLBACK[tier] : EN_FALLBACK[tier]
}

function tierText(tier: TeamGatewayTier, field: string, fallback: string): string {
  return i18n.t(`chat.agentSelector.teamTier.${tier}.${field}`, fallback)
}

/** Locale copy for the picker side panel. Billing ids stay `default` / `pro` / `max`. */
export function teamModelTierDetail(tier: TeamGatewayTier): TeamModelTierDetailCopy {
  const fallback = fallbackFor(tier)
  return {
    lead: tierText(tier, 'lead', fallback.lead),
    uses: [
      tierText(tier, 'use1', fallback.uses[0]),
      tierText(tier, 'use2', fallback.uses[1]),
      tierText(tier, 'use3', fallback.uses[2]),
    ],
    avoid: tierText(tier, 'avoid', fallback.avoid),
    costLevel: tierText(tier, 'costLevel', fallback.costLevel),
    meter: METER[tier],
  }
}

export function teamModelTierDetailLabels(): {
  suitable: string
  unsuitable: string
  cost: string
} {
  const lang = i18n.language?.toLowerCase() ?? ''
  const zh = lang.startsWith('zh')
  return {
    suitable: i18n.t('chat.agentSelector.teamTier.suitable', zh ? '适合' : 'Good for'),
    unsuitable: i18n.t('chat.agentSelector.teamTier.unsuitable', zh ? '不太适合' : 'Less suitable'),
    cost: i18n.t('chat.agentSelector.teamTier.cost', zh ? '成本' : 'Cost'),
  }
}
