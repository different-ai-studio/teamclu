import { Check, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { usePrefilledChatStarter } from '@/lib/session/start-prefilled-chat'
import {
  EmptyHeroArt,
  EmptyHeroCardBar,
  EmptyHeroIdeaList,
  EmptyHeroLine,
  EmptyHeroPage,
  EmptyHeroPitch,
  EmptyHeroSection,
} from '@/components/ui/empty-hero'

const CAPABILITIES: Array<{ key: string; fallback: string }> = [
  { key: 'teamShare.marketplaceEmptyHero.capReuse', fallback: '写一次反复用' },
  { key: 'teamShare.marketplaceEmptyHero.capShare', fallback: '分享给团队' },
  { key: 'teamShare.marketplaceEmptyHero.capVersions', fallback: '版本可回滚' },
  { key: 'teamShare.marketplaceEmptyHero.capFollow', fallback: '跟随市场更新' },
]

/** Recurring chores a team would want done the same way every time. */
const IDEAS: Array<{ key: string; fallback: string }> = [
  { key: 'teamShare.marketplaceEmptyHero.ideaQuote', fallback: '按我们公司的模板写报价单，导出 PDF' },
  { key: 'teamShare.marketplaceEmptyHero.ideaWeekly', fallback: '每周五把本周的会话整理成一份周报' },
  { key: 'teamShare.marketplaceEmptyHero.ideaReview', fallback: '审代码时按团队的检查清单逐条过' },
  { key: 'teamShare.marketplaceEmptyHero.ideaTracking', fallback: '给一串快递单号，查出每单的物流状态' },
]

/** A SKILL.md, the skill itself, and the steps it lays down. */
function SkillsArt() {
  return (
    <EmptyHeroArt
      left={
        <>
          <EmptyHeroCardBar />
          <div className="px-2.5 py-2">
            <div className="mb-2 font-mono text-[8px] leading-none text-faint">SKILL.md</div>
            {['80%', '55%', '90%', '65%'].map((w) => (
              <EmptyHeroLine key={w} width={w} />
            ))}
          </div>
        </>
      }
      middle={
        <>
          <EmptyHeroCardBar />
          <div className="px-2.5 py-2">
            <div className="mb-2 flex items-center gap-1.5">
              <span className="flex h-5 w-5 items-center justify-center rounded-[5px] bg-panel text-ink-2">
                <Sparkles className="h-3 w-3" />
              </span>
              <EmptyHeroLine width="50%" className="mb-0 bg-selected" />
            </div>
            <EmptyHeroLine width="90%" />
            <EmptyHeroLine width="70%" />
            <div className="mt-2 h-2 w-9 rounded-full bg-coral-soft" />
          </div>
        </>
      }
      right={
        <>
          <EmptyHeroCardBar />
          <div className="space-y-[7px] px-2.5 py-2">
            {['70%', '55%', '80%', '45%'].map((w) => (
              <div key={w} className="flex items-center gap-1.5">
                <span className="flex h-2.5 w-2.5 shrink-0 items-center justify-center rounded-[3px] border border-border text-faint">
                  <Check className="h-2 w-2" />
                </span>
                <EmptyHeroLine width={w} className="mb-0" />
              </div>
            ))}
          </div>
        </>
      }
    />
  )
}

/**
 * What Skills 市场 shows when the catalog itself is empty — not a search that
 * matched nothing, and not a catalog we could not reach.
 *
 * The marketplace is stocked by the platform, not by teams, so there is
 * nothing here to publish into. The way forward it offers is the one any team
 * has: have an agent write the skill (`amuxd skill create`), then share it.
 */
export function MarketplaceEmptyState() {
  const { t } = useTranslation()
  const { starting, start } = usePrefilledChatStarter()

  return (
    <EmptyHeroPage testId="marketplace-empty">
      <SkillsArt />
      <EmptyHeroPitch
        title={t('teamShare.marketplaceEmptyHero.title', '教会 agent 一项本事，整个团队都能用')}
        subtitle={t(
          'teamShare.marketplaceEmptyHero.subtitle',
          'Skill 是写给 agent 的做事方法。写好一次，以后谁让 agent 做这件事都按它来。市场还空着，先让 agent 帮你写一个。',
        )}
        capabilities={CAPABILITIES.map((cap) => t(cap.key, cap.fallback))}
      />

      <EmptyHeroSection>{t('teamShare.marketplaceEmptyHero.byIdea', '让 agent 帮你写一个')}</EmptyHeroSection>
      <EmptyHeroIdeaList
        disabled={starting}
        ideas={IDEAS.map((idea) => ({ key: idea.key, text: t(idea.key, idea.fallback) }))}
        onPick={(idea) =>
          void start(t('teamShare.marketplaceEmptyHero.ideaPrompt', '帮我写一个 skill：{{idea}}', { idea: idea.text }))
        }
      />
    </EmptyHeroPage>
  )
}
