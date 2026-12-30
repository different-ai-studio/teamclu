import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Check, ExternalLink, Loader2, PanelRightOpen, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { getBackend } from '@/lib/backend'
import type { AppRow, AppSummary, AppViewRecord } from '@/lib/backend/types'
import { useAppsStore } from '@/stores/apps-store'
import { useUIStore } from '@/stores/ui'
import { AppTabShell } from './AppTabShell'

const EXAMPLE_APP_JSON = `{
  "views": [
    {
      "id": "customer-detail",
      "title": "客户工作台",
      "path": "/views/customer/:customerId",
      "summary": "查看并编辑客户跟进记录、合同与账款"
    }
  ]
}`

function extractPathParams(path: string): string[] {
  const matches = path.matchAll(/:([A-Za-z0-9_]+)/g)
  return [...new Set([...matches].map((m) => m[1]))]
}

function interpolateViewPath(path: string, params: Record<string, string>): string {
  const queryEntries: Array<[string, string]> = []
  let resolved = path.replace(/:([A-Za-z0-9_]+)/g, (_, key: string) => {
    const val = params[key]?.trim()
    return encodeURIComponent(val || key)
  })
  for (const [k, v] of Object.entries(params)) {
    if (!path.includes(`:${k}`) && v.trim()) {
      queryEntries.push([k, v.trim()])
    }
  }
  if (queryEntries.length > 0) {
    const qs = new URLSearchParams(queryEntries).toString()
    resolved += (resolved.includes('?') ? '&' : '?') + qs
  }
  return resolved
}

function buildEntryCardSnippet(app: AppRow | AppSummary, view: AppViewRecord, params: Record<string, string>): string {
  const paramNames = extractPathParams(view.path)
  const exampleParams: Record<string, string> = {}
  for (const key of paramNames) {
    exampleParams[key] = params[key]?.trim() || `<${key}>`
  }
  return JSON.stringify(
    {
      root: 'entry',
      elements: {
        entry: {
          type: 'AppEntryCard',
          props: {
            appSlug: app.slug,
            viewId: view.viewId,
            title: view.title,
            summary: view.description || `${app.name} · ${view.title}`,
            ...(Object.keys(exampleParams).length > 0 ? { params: exampleParams } : {}),
            primaryActionLabel: `在右侧打开${view.title}`,
          },
        },
      },
    },
    null,
    2,
  )
}

export function AppViewsTabContent({ appId }: { appId: string }) {
  const { t } = useTranslation()
  return (
    <AppTabShell
      applicationScoped
      appId={appId}
      title={t('apps.views.tabTitle', '对话视图')}
      description={t(
        'apps.views.tabDescription',
        '由代码仓库中的 teamclu.app.json 声明并在部署时自动同步。Agent 可在对话里以轻量卡片唤起这些视图，并在右侧分栏加载；页面权限直接沿用「应用权限」。',
      )}
    >
      {(app) => <AppViewsBody app={app} />}
    </AppTabShell>
  )
}

function AppViewsBody({ app }: { app: AppRow | AppSummary }) {
  const { t } = useTranslation()
  const openAppSidePanel = useUIStore((s) => s.openAppSidePanel)
  const invalidateAppSummary = useAppsStore((s) => s.invalidateAppSummary)

  const [views, setViews] = React.useState<AppViewRecord[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [togglingId, setTogglingId] = React.useState<string | null>(null)
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const [paramDrafts, setParamDrafts] = React.useState<Record<string, Record<string, string>>>({})

  const canManage =
    ('canManageDeployment' in app && app.canManageDeployment === true) ||
    (!('canManageDeployment' in app && app.canManageDeployment === false) &&
      'relationship' in app &&
      (app.relationship === 'owner' || app.relationship === 'invited'))

  const loadViews = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const fn = getBackend().apps.listAppViews
      const rows = fn ? await fn(app.id) : []
      setViews(rows)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [app.id])

  React.useEffect(() => {
    void loadViews()
  }, [loadViews])

  const handleToggle = async (view: AppViewRecord, nextEnabled: boolean) => {
    const fn = getBackend().apps.setAppViewEnabled
    if (!fn) return
    setTogglingId(view.viewId)
    try {
      const updated = await fn(app.id, view.viewId, nextEnabled)
      setViews((prev) => prev.map((item) => (item.viewId === view.viewId ? updated : item)))
      invalidateAppSummary()
      toast.success(
        nextEnabled
          ? t('apps.views.enabledToast', '已启用对话视图「{{title}}」', { title: view.title })
          : t('apps.views.disabledToast', '已停用对话视图「{{title}}」', { title: view.title }),
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingId(null)
    }
  }

  const handlePreview = (view: AppViewRecord) => {
    const drafts = paramDrafts[view.viewId] ?? {}
    const originRaw =
      ('publicUrl' in app ? app.publicUrl : undefined) ||
      ('fcEndpoint' in app ? app.fcEndpoint : undefined) ||
      ''
    let resolvedUrl: string | undefined
    if (originRaw) {
      try {
        const origin = new URL(originRaw).origin
        resolvedUrl = `${origin}${interpolateViewPath(view.path, drafts)}`
      } catch {
        resolvedUrl = undefined
      }
    }
    openAppSidePanel({
      appSlug: app.slug,
      viewId: view.viewId,
      title: view.title,
      params: drafts,
      resolvedUrl,
    })
  }

  const handleCopySnippet = async (view: AppViewRecord) => {
    const snippet = buildEntryCardSnippet(app, view, paramDrafts[view.viewId] ?? {})
    try {
      await navigator.clipboard.writeText(snippet)
      setCopiedId(view.viewId)
      toast.success(t('apps.views.copiedSnippet', '已复制 AppEntryCard 引用片段'))
      setTimeout(() => setCopiedId((curr) => (curr === view.viewId ? null : curr)), 1600)
    } catch {
      toast.error(t('apps.views.copyFailed', '复制失败'))
    }
  }

  const handleCopyExample = async () => {
    try {
      await navigator.clipboard.writeText(EXAMPLE_APP_JSON)
      toast.success(t('apps.views.copiedExample', '已复制 teamclu.app.json 示例'))
    } catch {
      toast.error(t('apps.views.copyFailed', '复制失败'))
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('common.loading', 'Loading…')}
      </div>
    )
  }

  if (error) {
    return (
      <div className="rounded-[12px] border border-border bg-paper p-5">
        <p className="text-[13px] text-destructive">{error}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-3 h-7 text-[12px]"
          onClick={() => void loadViews()}
        >
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
          {t('common.retry', '重试')}
        </Button>
      </div>
    )
  }

  if (views.length === 0) {
    return (
      <div
        className="rounded-[12px] border border-border bg-paper p-5"
        data-testid="app-views-empty"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[13.5px] font-semibold text-foreground">
              {t('apps.views.emptyTitle', '还没有声明任何对话视图')}
            </h2>
            <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">
              {t(
                'apps.views.emptyHint',
                '在应用根目录的 teamclu.app.json 中添加 views 数组并重新部署后，视图会自动同步到这里，供 Agent 在对话中一键唤起右侧分栏。',
              )}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 text-[12px]"
            onClick={() => void handleCopyExample()}
          >
            <Copy className="mr-1.5 h-3.5 w-3.5" />
            {t('apps.views.copyExample', '复制示例')}
          </Button>
        </div>
        <pre className="mt-3 overflow-x-auto rounded-[8px] border border-border-soft bg-background p-3 font-mono text-[11.5px] leading-relaxed text-ink-2">
          {EXAMPLE_APP_JSON}
        </pre>
      </div>
    )
  }

  return (
    <div className="space-y-3" data-testid="app-views-list">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12px] text-muted-foreground">
          {t('apps.views.countHint', '共 {{count}} 个已声明视图 · 修改路径或新增视图请更新 teamclu.app.json 后重新部署', {
            count: views.length,
          })}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-[12px]"
          onClick={() => void loadViews()}
        >
          <RefreshCw className="mr-1 h-3.5 w-3.5" />
          {t('common.refresh', '刷新')}
        </Button>
      </div>

      {views.map((view) => {
        const paramNames = extractPathParams(view.path)
        const drafts = paramDrafts[view.viewId] ?? {}
        const busy = togglingId === view.viewId
        return (
          <div
            key={view.viewId}
            data-testid={`app-view-card-${view.viewId}`}
            className="rounded-[12px] border border-border bg-paper p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[13.5px] font-semibold text-foreground">{view.title}</h3>
                  <Badge variant="outline" className="font-mono text-[10.5px] font-normal">
                    {view.viewId}
                  </Badge>
                  {!view.enabled && (
                    <Badge variant="secondary" className="text-[10.5px] font-normal text-muted-foreground">
                      {t('apps.views.disabledBadge', '已停用')}
                    </Badge>
                  )}
                </div>
                <p className="mt-1 font-mono text-[11.5px] text-muted-foreground">{view.path}</p>
                {view.description ? (
                  <p className="mt-1.5 text-[12.5px] text-ink-2">{view.description}</p>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <span className="text-[11.5px] text-muted-foreground">
                  {view.enabled
                    ? t('apps.views.enabledLabel', '已启用')
                    : t('apps.views.disabledLabel', '已停用')}
                </span>
                <Switch
                  aria-label={t('apps.views.toggleAria', '切换视图 {{title}} 状态', { title: view.title })}
                  checked={view.enabled}
                  disabled={!canManage || busy}
                  onCheckedChange={(checked) => void handleToggle(view, checked)}
                />
              </div>
            </div>

            {paramNames.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border-soft pt-3">
                <span className="text-[11.5px] text-muted-foreground">
                  {t('apps.views.previewParams', '预览参数：')}
                </span>
                {paramNames.map((name) => (
                  <Input
                    key={name}
                    value={drafts[name] ?? ''}
                    onChange={(e) =>
                      setParamDrafts((prev) => ({
                        ...prev,
                        [view.viewId]: {
                          ...(prev[view.viewId] ?? {}),
                          [name]: e.target.value,
                        },
                      }))
                    }
                    placeholder={name}
                    className="h-7 w-36 font-mono text-[11.5px]"
                  />
                ))}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-3">
              <span className="font-mono text-[11px] text-faint">
                {app.slug} / {view.viewId}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-[12px]"
                  onClick={() => void handleCopySnippet(view)}
                >
                  {copiedId === view.viewId ? (
                    <Check className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {t('apps.views.copySnippet', '复制卡片引用')}
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  className="h-7 px-2.5 text-[12px]"
                  disabled={!view.enabled}
                  onClick={() => handlePreview(view)}
                >
                  <PanelRightOpen className="mr-1.5 h-3.5 w-3.5" />
                  {t('apps.views.previewInSidePanel', '右侧分栏预览')}
                </Button>
              </div>
            </div>
          </div>
        )
      })}

      <div className="flex items-center gap-1.5 pt-1 text-[11.5px] text-muted-foreground">
        <ExternalLink className="h-3 w-3 shrink-0" />
        <span>
          {t(
            'apps.views.authNotice',
            '提示：对话视图使用 5 分钟短时 Viewer Token 鉴权，并实时沿用「应用权限」中的组织与角色策略。',
          )}
        </span>
      </div>
    </div>
  )
}
