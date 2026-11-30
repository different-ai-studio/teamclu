import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { APP_TYPES, type AppTypeId } from '@/lib/apps/app-types'
import { appTypeIcon } from '@/lib/apps/app-type-icon'
import { openCreateApp } from '@/lib/tabs/app-tabs'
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

/** One line per capability the platform gives an app for free. */
const CAPABILITIES: Array<{ key: string; fallback: string }> = [
  { key: 'apps.emptyHero.capDeploy', fallback: '一键部署' },
  { key: 'apps.emptyHero.capLogin', fallback: '企业账号登录' },
  { key: 'apps.emptyHero.capDatabase', fallback: '自带数据库' },
  { key: 'apps.emptyHero.capCron', fallback: '定时任务' },
  { key: 'apps.emptyHero.capCollab', fallback: '可多人协作改' },
]

/** What each type card says it is for — examples, not the type's definition. */
const TYPE_HINTS: Record<Exclude<AppTypeId, 'imported'>, { key: string; fallback: string }> = {
  static_web: { key: 'apps.emptyHero.typeStaticWebHint', fallback: '活动页、介绍页、值班表。HTML、样式、图片。' },
  slides: { key: 'apps.emptyHero.typeSlidesHint', fallback: '一套幻灯片，可以直接放映、发链接分享。' },
  data_app: { key: 'apps.emptyHero.typeDataAppHint', fallback: '登记表、审批、台账。能存能查能改，自带数据库。' },
}

/** Sentences someone could send an agent as they are. */
const IDEAS: Array<{ key: string; fallback: string; type: AppTypeId }> = [
  { key: 'apps.emptyHero.ideaVisits', fallback: '做一个客户拜访登记表，按销售和月份汇总', type: 'data_app' },
  { key: 'apps.emptyHero.ideaSlides', fallback: '把这份周报整理成 8 页的汇报幻灯片', type: 'slides' },
  { key: 'apps.emptyHero.ideaInventory', fallback: '做个仓库盘点工具，扫码录入、导出 Excel', type: 'data_app' },
  { key: 'apps.emptyHero.ideaRota', fallback: '团队值班表页面，每周一自动轮换', type: 'static_web' },
]

/** Three app windows, fanned: a page, a table, a deck — the three types. */
function AppsArt() {
  return (
    <EmptyHeroArt
      left={
        <>
          <EmptyHeroCardBar />
          <div className="px-2.5 py-2">
            {['60%', '90%', '75%', '40%'].map((w) => (
              <EmptyHeroLine key={w} width={w} />
            ))}
          </div>
        </>
      }
      right={
        <>
          <EmptyHeroCardBar />
          <div className="px-2.5 py-2">
            <div className="flex h-[46px] flex-col items-center justify-center gap-1.5 rounded bg-panel">
              <div className="h-[5px] w-1/2 rounded-full bg-selected" />
              <div className="h-[5px] w-[30%] rounded-full bg-selected" />
            </div>
          </div>
        </>
      }
      middle={
        <>
          <EmptyHeroCardBar />
          <div className="px-2.5 py-2">
            <EmptyHeroLine width="45%" className="bg-selected" />
            <div className="grid grid-cols-4 gap-1">
              {Array.from({ length: 12 }, (_, i) => (
                <div key={i} className={cn('h-3 rounded-[2px]', i === 2 ? 'bg-coral-soft' : 'bg-panel')} />
              ))}
            </div>
          </div>
        </>
      }
    />
  )
}

/**
 * What 所有应用 shows when the team has no apps at all: what an app is here,
 * and three ways to make the first one — pick a type, borrow a sentence, or
 * bring code you already have.
 */
export function AppLibraryEmptyState({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation()
  const { starting, start } = usePrefilledChatStarter()
  const createTitle = t('apps.createTitle', '新建')

  return (
    <EmptyHeroPage testId="app-library-empty">
      <AppsArt />
      <EmptyHeroPitch
        title={t('apps.emptyHero.title', '说一句话，做一个团队用得上的应用')}
        subtitle={t(
          'apps.emptyHero.subtitle',
          '告诉 agent 你想要什么，它会写代码、建数据库、部署上线。做好后发个链接，同事用企业账号登录就能用。',
        )}
        capabilities={CAPABILITIES.map((cap) => t(cap.key, cap.fallback))}
      />

      <EmptyHeroSection>{t('apps.emptyHero.byType', '从一种类型开始')}</EmptyHeroSection>
      <div className="grid grid-cols-3 gap-2.5">
        {APP_TYPES.map((meta) => {
          const Icon = appTypeIcon(meta.id)
          const hint = TYPE_HINTS[meta.id as keyof typeof TYPE_HINTS]
          return (
            <button
              key={meta.id}
              type="button"
              disabled={disabled}
              data-testid={`app-empty-type-${meta.id}`}
              onClick={() => openCreateApp(createTitle, { source: 'new', type: meta.id })}
              className="rounded-[10px] border border-border bg-paper p-3.5 text-left transition-[border-color,box-shadow] hover:border-foreground/20 hover:shadow-[0_4px_14px_rgba(26,26,20,0.06)] disabled:opacity-50"
            >
              <span className="mb-2.5 flex h-7 w-7 items-center justify-center rounded-[7px] bg-panel text-ink-2">
                <Icon className="h-[15px] w-[15px]" />
              </span>
              <span className="block text-[13px] font-semibold text-foreground">{t(meta.labelKey, meta.label)}</span>
              <span className="mt-0.5 block text-[12px] leading-[1.6] text-muted-foreground">
                {hint ? t(hint.key, hint.fallback) : t(meta.descriptionKey, meta.description)}
              </span>
            </button>
          )
        })}
      </div>

      <EmptyHeroSection>{t('apps.emptyHero.byIdea', '或者，照着这些说')}</EmptyHeroSection>
      <EmptyHeroIdeaList
        disabled={disabled || starting}
        ideas={IDEAS.map((idea) => {
          const typeMeta = APP_TYPES.find((m) => m.id === idea.type)
          return {
            key: idea.key,
            text: t(idea.key, idea.fallback),
            tag: typeMeta ? t(typeMeta.labelKey, typeMeta.label) : undefined,
          }
        })}
        onPick={(idea) =>
          void start(t('apps.emptyHero.ideaPrompt', '帮我新建一个团队应用：{{idea}}', { idea: idea.text }))
        }
      />

      <p className="mt-5 text-center text-[12.5px] text-muted-foreground">
        {t('apps.emptyHero.importLead', '已经有代码了？')}
        <button
          type="button"
          disabled={disabled}
          data-testid="app-empty-import"
          onClick={() => openCreateApp(createTitle, { source: 'import' })}
          className="text-foreground underline decoration-foreground/25 underline-offset-[3px] hover:decoration-foreground/60 disabled:opacity-50"
        >
          {t('apps.emptyHero.importLink', '从本地目录或 git 仓库导入')}
        </button>
      </p>
    </EmptyHeroPage>
  )
}
