import * as React from 'react'
import { ArrowRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { APP_TYPES, type AppTypeId } from '@/lib/apps/app-types'
import { appTypeIcon } from '@/lib/apps/app-type-icon'
import { openCreateApp } from '@/lib/tabs/app-tabs'
import { startAppIdeaChat } from '@/lib/apps/start-app-idea-chat'
import { describeQuickSessionFailure } from '@/lib/session/create-quick-session'
import { useUIStore } from '@/stores/ui'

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

const SECTION =
  'mb-2.5 mt-9 flex items-center gap-2.5 text-[11.5px] text-faint after:flex-1 after:border-t after:border-dashed after:border-border'

/** Three app windows, fanned: a page, a table, a deck — the three types. */
function HeroArt() {
  const frame =
    'absolute h-[104px] w-[150px] overflow-hidden rounded-[10px] border border-border bg-paper shadow-[0_1px_2px_rgba(26,26,20,0.04),0_8px_24px_rgba(26,26,20,0.06)]'
  const bar = (
    <div className="flex h-4 items-center gap-[3px] border-b border-border-soft pl-[7px]">
      {[0, 1, 2].map((i) => (
        <i key={i} className="h-1 w-1 rounded-full bg-selected" />
      ))}
    </div>
  )
  const line = 'mb-1.5 h-[5px] rounded-full bg-panel'
  return (
    <div aria-hidden className="relative mx-auto mb-7 h-[132px] w-[300px]">
      <div className={cn(frame, 'left-1.5 top-[22px] -rotate-6')}>
        {bar}
        <div className="px-2.5 py-2">
          {['60%', '90%', '75%', '40%'].map((w) => (
            <div key={w} className={line} style={{ width: w }} />
          ))}
        </div>
      </div>
      <div className={cn(frame, 'right-1.5 top-[22px] rotate-6')}>
        {bar}
        <div className="px-2.5 py-2">
          <div className="flex h-[46px] flex-col items-center justify-center gap-1.5 rounded bg-panel">
            <div className="h-[5px] w-1/2 rounded-full bg-selected" />
            <div className="h-[5px] w-[30%] rounded-full bg-selected" />
          </div>
        </div>
      </div>
      <div className={cn(frame, 'left-[75px] top-1 z-[1]')}>
        {bar}
        <div className="px-2.5 py-2">
          <div className={cn(line, 'w-[45%] bg-selected')} />
          <div className="grid grid-cols-4 gap-1">
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className={cn('h-3 rounded-[2px]', i === 2 ? 'bg-coral-soft' : 'bg-panel')} />
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * What 所有应用 shows when the team has no apps at all: what an app is here,
 * and three ways to make the first one — pick a type, borrow a sentence, or
 * bring code you already have.
 *
 * None of its buttons are coral: the header's 新建 already is, and this page
 * is an invitation to that button, not a second one.
 */
export function AppLibraryEmptyState({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation()
  const [startingIdea, setStartingIdea] = React.useState<string | null>(null)
  const createTitle = t('apps.createTitle', '新建')

  const startIdea = React.useCallback(
    async (key: string, text: string) => {
      if (startingIdea) return
      setStartingIdea(key)
      try {
        const prompt = t('apps.emptyHero.ideaPrompt', '帮我新建一个团队应用：{{idea}}', { idea: text })
        const result = await startAppIdeaChat(prompt)
        if (result.ok) return
        const { title, description } = describeQuickSessionFailure(result.reason, t)
        const { toast } = await import('sonner')
        toast.error(title, {
          description,
          ...(result.reason === 'no_agent'
            ? {
                action: {
                  label: t('chat.quickSessionSetDefaultAgent', 'Set default agent'),
                  onClick: () => useUIStore.getState().openSettings('daemonGeneral'),
                },
              }
            : {}),
        })
      } finally {
        setStartingIdea(null)
      }
    },
    [startingIdea, t],
  )

  return (
    <div className="mx-auto w-full max-w-[600px] px-2 pb-10 pt-14" data-testid="app-library-empty">
      <HeroArt />
      <h2 className="text-center text-[20px] font-bold tracking-[0.2px] text-foreground">
        {t('apps.emptyHero.title', '说一句话，做一个团队用得上的应用')}
      </h2>
      <p className="mx-auto mt-2.5 max-w-[440px] text-center text-[13.5px] leading-[1.75] text-ink-2">
        {t(
          'apps.emptyHero.subtitle',
          '告诉 agent 你想要什么，它会写代码、建数据库、部署上线。做好后发个链接，同事用企业账号登录就能用。',
        )}
      </p>
      <div className="mt-4 flex flex-wrap justify-center gap-1.5">
        {CAPABILITIES.map((cap) => (
          <span
            key={cap.key}
            className="rounded-full border border-border bg-paper px-2.5 py-0.5 text-[11.5px] text-muted-foreground"
          >
            {t(cap.key, cap.fallback)}
          </span>
        ))}
      </div>

      <div className={SECTION}>{t('apps.emptyHero.byType', '从一种类型开始')}</div>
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

      <div className={SECTION}>{t('apps.emptyHero.byIdea', '或者，照着这些说')}</div>
      <ul className="overflow-hidden rounded-[10px] border border-border bg-paper">
        {IDEAS.map((idea) => {
          const text = t(idea.key, idea.fallback)
          const typeMeta = APP_TYPES.find((m) => m.id === idea.type)
          return (
            <li key={idea.key} className="border-t border-border-soft first:border-t-0">
              <button
                type="button"
                disabled={disabled || startingIdea !== null}
                data-testid="app-empty-idea"
                onClick={() => void startIdea(idea.key, text)}
                className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-[13px] text-ink-2 hover:bg-selected/40 disabled:opacity-60"
              >
                <span className="min-w-0 flex-1 truncate">{text}</span>
                {typeMeta && (
                  <span className="shrink-0 rounded border border-border px-1.5 py-px text-[10.5px] text-muted-foreground">
                    {t(typeMeta.labelKey, typeMeta.label)}
                  </span>
                )}
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-faint" />
              </button>
            </li>
          )
        })}
      </ul>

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
    </div>
  )
}
