import { PanelTarget } from './use-panel-target'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAppsStore } from '@/stores/apps-store'
import type { AppRow, AppSummary } from '@/lib/backend/types'

import { type EnvironmentOverview, AppEnvironmentBoundary, useConfirmedApp } from './AppEnvironmentPicker'

type AppTabShellProps = {
  appId: string
  fullHeight?: boolean
  title: string
  /** One line under the title saying what this surface decides. */
  description?: string
  /** Rendered to the right of the title — a create button, usually. */
  actions?: React.ReactNode
  /** Management must remain reachable even when neither default can be opened. */
  environmentOverview?: (app: AppSummary | AppRow, context: EnvironmentOverview) => React.ReactNode
} & (
  | { applicationScoped: true; environmentAware?: never; children: (app: AppRow | AppSummary) => React.ReactNode }
  | { applicationScoped?: false; environmentAware?: boolean; children: (app: AppRow) => React.ReactNode }
)

/** Legacy tabs use the list row. Environment-aware tabs receive the selected detail only. */
export function AppTabShell({
  appId,
  environmentAware,
  environmentOverview,
  applicationScoped,
  fullHeight,
  title,
  description,
  actions,
  children,
}: AppTabShellProps) {
  const { t } = useTranslation()
  const app = useConfirmedApp(useAppsStore((s) => s.items.find((a) => a.id === appId) ?? null))

  if (!app) {
    return (
      <p className="p-6 text-[13px] text-muted-foreground">
        {t('apps.tab.appNotFound', '找不到这个应用 —— 它可能已经被删除了。')}
      </p>
    )
  }

  const content = (app: AppRow | AppSummary, body: React.ReactNode) => fullHeight ? <div key={app.id} className="min-h-0 flex-1 h-full">{body}</div> : (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <header className="shrink-0 border-b border-border-soft px-6 py-4">
        <div className="mx-auto flex w-full max-w-[880px] items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-[15px] font-semibold text-foreground">
              {title}
            </h1>
            <p className="mt-0.5 truncate text-[12px] text-faint">{app.name}</p>
            {description ? (
              <p className="mt-2 max-w-[60ch] text-[12.5px] text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          {actions ? <div className="shrink-0">{actions}</div> : null}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
        <div className="mx-auto w-full max-w-[880px]">{body}</div>
      </div>
    </div>
  )

  if (app.environmentMode === 'legacy') return content(app, children(app))
  if (applicationScoped && (app.environmentMode === 'multi' || app.environmentMode === 'pilot')) {
    return content(app, children(app))
  }
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <AppEnvironmentBoundary app={app} tableSelection={environmentAware && !!environmentOverview} overview={environmentAware && environmentOverview
        ? context => content(app, environmentOverview(app, context))
        : undefined}>
        {detail => environmentAware && detail.appEnvironmentId ? content(detail, (
          <PanelTarget.Provider value={{ appId, appEnvironmentId: detail.appEnvironmentId }}>
            {children(detail)}
          </PanelTarget.Provider>
        )) : (
          <p className="px-6 py-4 text-[13px] text-muted-foreground">{t('apps.environmentPicker.unsupported')}</p>
        )}
      </AppEnvironmentBoundary>
    </div>
  )
}
