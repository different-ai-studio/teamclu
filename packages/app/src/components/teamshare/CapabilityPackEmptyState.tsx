import { Package } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  EmptyHeroArt,
  EmptyHeroCardBar,
  EmptyHeroLine,
  EmptyHeroPage,
  EmptyHeroPitch,
} from '@/components/ui/empty-hero'
import { PackSteps } from './capability-pack-parts'

const CAPABILITIES: Array<{ key: string; fallback: string }> = [
  { key: 'teamShare.packsEmptyHero.capInstall', fallback: '技能和命令行一次装上' },
  { key: 'teamShare.packsEmptyHero.capLocal', fallback: '凭证留在本机' },
]

function PacksArt() {
  return (
    <EmptyHeroArt
      left={
        <>
          <EmptyHeroCardBar />
          <div className="px-2.5 py-2">
            <div className="mb-2 font-mono text-[8px] leading-none text-faint">CLI</div>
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
                <Package className="h-3 w-3" />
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
                <span className="h-2.5 w-2.5 shrink-0 rounded-[3px] border border-border" />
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
 * What the packs column shows when the team has not added any pack yet.
 * Members cannot add one; an owner or admin does that from the catalog.
 */
export function CapabilityPackEmptyState({ canManageTeam }: { canManageTeam: boolean }) {
  const { t } = useTranslation()
  return (
    // Centered in the pane, so a tall window does not leave one blank half.
    <div className="flex min-h-full flex-col justify-center">
      <EmptyHeroPage testId="packs-empty">
        <PacksArt />
        <EmptyHeroPitch
          title={t('teamShare.packsEmptyHero.title', '把官方能力包装进团队，成员就能装到本机')}
          subtitle={
            canManageTeam
              ? t(
                  'teamShare.packsEmptyHero.subtitleAdmin',
                  '能力包把技能和锁定的命令行绑在一起。从目录里加入团队后，每位成员再给自己安装、授权。',
                )
              : t(
                  'teamShare.packsEmptyHero.subtitleMember',
                  '能力包把技能和锁定的命令行绑在一起。管理员加入团队后，你就可以安装到本机并授权。',
                )
          }
          capabilities={CAPABILITIES.map((cap) => t(cap.key, cap.fallback))}
        />
        <div className="mt-9">
          <PackSteps canManageTeam={canManageTeam} addedToTeam={false} />
        </div>
      </EmptyHeroPage>
    </div>
  )
}
