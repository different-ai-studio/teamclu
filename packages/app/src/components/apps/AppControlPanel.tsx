import { useUIStore } from '@/stores/ui'
import { panelTarget } from '@/lib/apps/environment-request'
import { InternalApiDialog } from "./AppInternalApiTab"
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Table2, ChevronRight, Loader2, Save, Pencil, X, MoreHorizontal, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { getBackend } from '@/lib/backend'
import {
  APP_AUTH_ACCESS_FALLBACKS,
  summarizeAppAuthBaseline,
} from '@/lib/apps/app-auth-access'
import { appStatusMeta } from '@/lib/apps/app-list-helpers'
import {
  openAppSettings,
  openAppAccess,
  openAppAuth,
  openAppCron,
  openAppViews,
  openAppData,
  openAppDataTable,
  openAppEnv,
  openAppFiles,
  openAppObservability,
} from '@/lib/tabs/app-tabs'
import { isGiteaManaged, useAppsStore } from '@/stores/apps-store'
import { AppEnvironmentBoundary, useConfirmedApp } from './AppEnvironmentPicker'
import { AppStatusDot } from './AppStatusDot'
import { AppCopyDialog } from './AppCopyDialog'
import { AppDeployActions } from './AppDeployActions'
import { AppLocalPathRow } from './AppLocalPathRow'
import { AppGitUrlRow, appGitCloneUrl } from './AppGitUrlRow'
import { AppMainSessionRow } from './AppMainSessionRow'
import type { AppGitHead, AppRow, AppSummary } from '@/lib/backend/types'
import { formatBytes } from '@/lib/ui/format-bytes'

/**
 * A flat group of related settings.
 *
 * No border and no background on purpose: the panel is a narrow column, and
 * boxing every group turned it into a stack of chrome with the actual controls
 * squeezed inside. The heading and the spacing carry the grouping instead.
 */
function Group({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <section className="[&+&]:mt-6">
      {title && <h3 className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink-2">
        {title}
      </h3>}
      {children}
    </section>
  )
}

/**
 * One management surface, as a line: what it is, how much of it there is, and a
 * way in.
 *
 * The panel used to hold the controls themselves — a grant table, a rule
 * editor, a file list — inside 280px. Each of them needed a row, and a row
 * needs width, so each was cramped into a column of its own. Here the panel
 * answers only "how much is there", which is the question you can actually ask
 * of a narrow column, and the editing happens in a tab that has room.
 *
 * `value` is a count when there is one and a REASON when there is not
 * ("not deployed", "no database"). Zero and not-applicable are different
 * answers and showing both as "0" loses the difference.
 */
function SummaryRow({
  label,
  value,
  loading,
  onOpen,
  testId,
  disabled = false,
  description,
}: {
  disabled?: boolean
  description?: string
  label: string
  value: string | null
  loading?: boolean
  onOpen: () => void
  testId?: string
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={disabled || loading}
      data-testid={testId}
      className="flex w-full items-center gap-2 rounded-[7px] px-1.5 py-2 text-left transition-colors enabled:hover:bg-panel disabled:cursor-default focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span className="min-w-0 text-[13px] text-foreground">
        {label}
        {description && (
          <span className="mt-0.5 block text-[11px] text-muted-foreground">{description}</span>
        )}
      </span>
      <span className="min-w-0 flex-1 truncate text-right text-[12px] text-muted-foreground">
        {loading ? <Loader2 className="ml-auto h-3 w-3 animate-spin" /> : value}
      </span>
      <ChevronRight
        className={cn('h-3.5 w-3.5 shrink-0 text-faint', (disabled || loading) && 'invisible')}
      />
    </button>
  )
}

/** Seven characters is what every git UI shows and what people paste. */
const shortSha = (sha: string) => sha.slice(0, 7)

/**
 * What the code-version line says, given the app row and the branch head.
 *
 * Split out because there are five states and only one of them is the happy
 * path — the interesting ones are "never deployed", "we cannot see the branch"
 * and "we can see it but cannot count the distance". Each needs different
 * words, and none of them should render as a blank line.
 */
export function describeCodeVersion(
  app: Pick<AppRow, 'gitCommitSha' | 'gitAuthKind' | 'fcStatus'>,
  head: AppGitHead | null,
): { key: string; fallback: string; vars?: Record<string, string | number> } {
  if (!isGiteaManaged(app)) {
    return {
      key: 'apps.controlPanel.codeVersionExternalRepo',
      fallback: '这个应用用的是外部仓库，看不到它的分支。',
    }
  }
  if (!head) {
    return {
      key: 'apps.controlPanel.codeVersionUnavailable',
      fallback: '暂时读不到仓库',
    }
  }
  if (!head.deployedSha) {
    return {
      key: 'apps.controlPanel.codeVersionNeverDeployed',
      fallback: '还没有部署过 · 分支 {{branch}} 在 {{head}}',
      vars: { branch: head.branch, head: shortSha(head.sha) },
    }
  }
  // `apps.git_commit_sha` is stamped when a deploy STARTS, not when it
  // finishes, so on anything but a live app it names the commit the last deploy
  // ATTEMPTED — not what is serving. A failed build would otherwise have the
  // panel print "线上 abc123 · 已是最新" while the function still ran the commit
  // before it, and the operator would read "nothing to deploy" and stop looking.
  if (app.fcStatus !== 'live') {
    return {
      key: 'apps.controlPanel.codeVersionNotLive',
      fallback: '上次部署的是 {{sha}}，但没有成功上线 · 分支 {{branch}} 在 {{head}}',
      vars: {
        sha: shortSha(head.deployedSha),
        branch: head.branch,
        head: shortSha(head.sha),
      },
    }
  }
  if (head.undeployedCommits === 0 || head.deployedSha === head.sha) {
    return {
      key: 'apps.controlPanel.codeVersionUpToDate',
      fallback: '线上 {{sha}} · 已是分支 {{branch}} 的最新',
      vars: { sha: shortSha(head.deployedSha), branch: head.branch },
    }
  }
  if (head.undeployedCommits === null) {
    // The forge could not compare them. Saying "有更新" without a number is
    // honest; inventing one, or falling back to "up to date", is not.
    return {
      key: 'apps.controlPanel.codeVersionBehindUnknown',
      fallback: '线上 {{sha}} · 分支 {{branch}} 上有没部署的改动',
      vars: { sha: shortSha(head.deployedSha), branch: head.branch },
    }
  }
  return {
    key: 'apps.controlPanel.codeVersionBehind',
    fallback: '线上 {{sha}} · 分支 {{branch}} 上还有 {{count}} 个提交没部署',
    vars: {
      sha: shortSha(head.deployedSha),
      branch: head.branch,
      count: head.undeployedCommits,
    },
  }
}

/** Bytes for humans. Deliberately not a dependency; three lines. */
interface Summary {
  members: number | null
  // `first` rides along so opening the browser does not re-ask the server which
  // tables exist; the browser has its own switcher and only needs a starting
  // point.
  tables:
    | { count: number; first: string | null }
    | { reason: 'no_database' | 'not_deployed' | 'unavailable' }
    | null
  files: { count: number; more: boolean; bytes: number | null } | null
  cronJobs: number | null
  views: { total: number; enabled: number } | null
  env: { count: number; secrets: number } | null
  /** Null for an app whose repo is not ours to read (see isGiteaManaged). */
  gitHead: AppGitHead | null
}

type SummaryLoading = Record<keyof Summary, boolean>
type SummarySnapshot = { key: string; summary: Summary; loading: SummaryLoading }

function emptySummarySnapshot(key: string, managed: boolean): SummarySnapshot {
  return {
    key,
    summary: {
      members: null,
      tables: null,
      files: null,
      cronJobs: null,
      views: null,
      env: null,
      gitHead: null,
    },
    loading: {
      members: true,
      tables: true,
      files: true,
      cronJobs: true,
      views: true,
      env: true,
      gitHead: managed,
    },
  }
}

/** Each surface settles independently so one slow endpoint cannot hold the panel open. */
function useAppSummary(app: AppRow): { summary: Summary; loading: SummaryLoading } {
  const managed = !app.appEnvironmentId && isGiteaManaged(app)
  // Re-run when a tab reports it changed something these counts describe.
  const revision = useAppsStore((s) => s.summaryRevision)
  const key = JSON.stringify([app.id, app.appEnvironmentId, revision, managed])
  const [snapshot, setSnapshot] = React.useState(() => emptySummarySnapshot(key, managed))
  // The first render after an app switch must not display the previous app's
  // counts before the effect has a chance to reset them.
  const current = snapshot.key === key ? snapshot : emptySummarySnapshot(key, managed)

  React.useEffect(() => {
    let cancelled = false
    setSnapshot(emptySummarySnapshot(key, managed))
    const backend = getBackend().apps
    const update = (change: (state: SummarySnapshot) => SummarySnapshot) => {
      if (cancelled) return
      setSnapshot((state) => state.key === key ? change(state) : state)
    }
    const settle = <K extends keyof Summary>(field: K, request: () => Promise<Summary[K]>) => {
      void Promise.resolve().then(request).then(
        (value) => update((state) => ({
          ...state,
          summary: { ...state.summary, [field]: value },
          loading: { ...state.loading, [field]: false },
        })),
        () => update((state) => ({ ...state, loading: { ...state.loading, [field]: false } })),
      )
    }

    settle('members', async () => (await backend.listAppAccess(app.id))?.length ?? null)
    settle('tables', async () => {
      const result = await backend.listAppDataTables(panelTarget(app))
      if (!result) return null
      return result.status === 'ok'
        ? { count: result.tables.length, first: result.tables[0]?.name ?? null }
        : { reason: result.status }
    })
    let usedBytes: number | null = null
    settle('files', async () => {
      // This count needs an ungrouped first page; usage is an optional detail.
      const page = await backend.listAppFiles(panelTarget(app), { limit: 100 })
      return page ? {
        count: page.items.length,
        more: Boolean(page.nextCursor),
        bytes: usedBytes,
      } : null
    })
    void Promise.resolve().then(() => backend.getAppStorageUsage(panelTarget(app))).then(
      (usage) => {
        usedBytes = usage?.bytes ?? null
        update((state) => {
          const files = state.summary.files
          if (!files || files.bytes === usedBytes) return state
          return {
            ...state,
            summary: { ...state.summary, files: { ...files, bytes: usedBytes } },
          }
        })
      },
      () => {},
    )
    settle('cronJobs', async () => (await backend.listAppCronJobs(panelTarget(app)))?.length ?? null)
    settle('views', async () => {
      if (!backend.listAppViews) return null
      const rows = await backend.listAppViews(app.id)
      return {
        total: rows.length,
        enabled: rows.filter((r) => r.enabled).length,
      }
    })
    settle('env', async () => {
      const env = await backend.listAppEnv(panelTarget(app))
      return env ? {
        count: env.items.length,
        secrets: env.items.filter((item) => item.isSecret).length,
      } : null
    })
    // Imported repositories have no credential on our forge.
    if (managed) settle('gitHead', () => backend.getGitHead(app.id, { compare: true }))

    return () => {
      cancelled = true
    }
  }, [app, revision, managed, key])

  return { summary: current.summary, loading: current.loading }
}

interface AppControlPanelProps {
  app: AppRow
}

/**
 * The narrow side panel: the app's name and state, how much of each surface
 * there is, and a way into each. Everything the app IS — repo, deploy target,
 * identifiers, visibility, type, deletion — lives on the settings tab
 * (`AppSettingsPanel`), which has the width to show it.
 */
function AppCopyMenu({ app }: { app: AppRow }) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(false)
  const [invitedAdmin, setInvitedAdmin] = React.useState(false)
  const needsPermission = !app.appEnvironmentId && app.canManageDeployment === undefined && app.relationship === 'invited'
  React.useEffect(() => {
    if (!needsPermission) return
    let cancelled = false
    void (async () => {
      try {
        const detail = await getBackend().apps.getApp(app.id)
        if (!cancelled) setInvitedAdmin(detail?.canManageDeployment === true)
      } catch {
        if (!cancelled) setInvitedAdmin(false)
      }
    })()
    return () => { cancelled = true }
  }, [app.id, needsPermission])

  if (needsPermission && !invitedAdmin) return null

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" aria-label={t('apps.copy.actions')}>
            <MoreHorizontal className="h-3.5 w-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setOpen(true)}>
            <Copy className="h-3.5 w-3.5" />
            {t('apps.copy.title')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <AppCopyDialog app={app} open={open} onOpenChange={setOpen} />
    </>
  )
}

function openDetail(open: () => void) {
  open()
  const ui = useUIStore.getState()
  if (ui.appControlPanelOpen && !ui.sessionDrawerPinned) ui.closeAppControlPanel()
}

export function AppEnvironmentAction({ app: row }: { app: AppRow | AppSummary }) {
  const { t } = useTranslation()
  const app = useConfirmedApp(row) ?? row
  if (app.environmentMode !== 'pilot' && app.environmentMode !== 'multi') return null
  return (
    <button type="button" data-testid="app-control-open-settings"
      className="flex shrink-0 items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-[12px] text-muted-foreground hover:bg-panel hover:text-foreground"
      onClick={() => openDetail(() => openAppSettings(app, t('apps.environments.manage')))}>
      <Table2 aria-hidden="true" className="size-3.5" />
      {t('apps.environments.manage')}
    </button>
  )
}

export function AppControlPanel({ app: row }: { app: AppRow | AppSummary }) {
  const app = useConfirmedApp(row) ?? row
  if (app.environmentMode === 'legacy') {
    return <SelectedAppControlPanel key={app.id} app={app} />
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto bg-background">
      <AppEnvironmentBoundary app={app} beforePicker={detail => (
        <header className="shrink-0 px-3.5 pt-3">
          {detail ? <AppIdentity key={detail.appEnvironmentId} app={detail} /> :
            <h2 className="truncate text-[13px] font-semibold">{app.name}</h2>}
        </header>
      )}>
        {detail => <SelectedAppControlPanel app={detail} />}
      </AppEnvironmentBoundary>
    </div>
  )
}

function AppIdentity({ app }: AppControlPanelProps) {
  const { t } = useTranslation()
  const rename = useAppsStore((s) => s.rename)

  const [editingName, setEditingName] = React.useState(false)
  const [nameDraft, setNameDraft] = React.useState(app.name)
  const [renaming, setRenaming] = React.useState(false)

  React.useEffect(() => {
    setNameDraft(app.name)
  }, [app.id, app.name])

  const status = appStatusMeta(app)

  const handleRename = async () => {
    const trimmed = nameDraft.trim()
    if (!trimmed || trimmed === app.name) return
    setRenaming(true)
    try {
      await rename(app.id, trimmed)
      setEditingName(false)
    } catch (error) {
      toast.error(String(error))
    } finally {
      setRenaming(false)
    }
  }

  return (
    <div className="flex items-center gap-2">
      {!app.appEnvironmentId && <AppStatusDot tone={status.dot} />}
      {editingName ? (
        <form
          className="flex min-w-0 flex-1 gap-1"
          onSubmit={(event) => {
            event.preventDefault()
            void handleRename()
          }}
        >
          <Input
            autoFocus
            aria-label={t('apps.rename', '重命名')}
            value={nameDraft}
            disabled={renaming}
            onChange={(event) => setNameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !renaming) setEditingName(false)
            }}
            className="h-7 min-w-0 text-[13px]"
          />
          <Button
            type="submit"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            aria-label={t('common.save', '保存')}
            disabled={renaming || !nameDraft.trim() || nameDraft.trim() === app.name}
          >
            {renaming ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            disabled={renaming}
            aria-label={t('common.cancel', '取消')}
            onClick={() => setEditingName(false)}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </form>
      ) : (
        <>
          <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">{app.name}</h2>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            aria-label={t('apps.rename', '重命名')}
            onClick={() => {
              setNameDraft(app.name)
              setEditingName(true)
            }}
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        </>
      )}
      {isGiteaManaged(app) && (app.canManageDeployment ?? (!app.appEnvironmentId && (app.relationship === 'owner' || app.relationship === 'invited'))) && (
        <AppCopyMenu key={app.id} app={app} />
      )}
    </div>
  )
}

function SelectedAppControlPanel({ app }: AppControlPanelProps) {
  const { t } = useTranslation()
  const [apiOpen, setApiOpen] = React.useState(false)
  const { summary, loading: summaryLoading } = useAppSummary(app)

  const status = appStatusMeta(app)

  // --- what each summary row says ---------------------------------------------

  const membersValue =
    summary.members === null
      ? t('apps.controlPanel.summaryRestricted', '仅创建者可见')
      : t('apps.controlPanel.summaryMembers', '{{count}} 位成员', {
          count: summary.members,
        })

  const rulesValue = (() => {
    if (app.authMode !== 'platform') {
      return t('apps.controlPanel.summaryNoLogin', '不需要登录')
    }
    const summary = summarizeAppAuthBaseline(app)
    const baseline = !summary.requiresLogin
      ? t('apps.auth.access.public', APP_AUTH_ACCESS_FALLBACKS.public)
      : summary.roleCodes === null
        ? t('apps.auth.access.org', APP_AUTH_ACCESS_FALLBACKS.orgLegacy)
        : summary.roleCodes.length === 0
          ? t('apps.auth.access.any', APP_AUTH_ACCESS_FALLBACKS.any)
          : t('apps.auth.access.roles', '需要登录 · {{roles}}', {
              roles: summary.roleCodes.join(', '),
            })
    // A `/` rule encodes the baseline under the new model — don't count it as
    // an exception when summarising the side panel.
    const exceptions = (app.authRules ?? []).filter((r) => !(r.path === '/' && r.auth === 'required'))
    const count = exceptions.length
    return count === 0
      ? baseline
      : `${baseline} · ${t('apps.controlPanel.summaryRules', '{{count}} 条页面规则', { count })}`
  })()

  const tablesValue = (() => {
    const tables = summary.tables
    if (!tables) return t('apps.controlPanel.summaryUnavailable', '暂时读不到')
    if ('reason' in tables) {
      if (tables.reason === 'no_database') return t('apps.data.noDatabaseShort', '没有数据库')
      if (tables.reason === 'not_deployed')
        return t('apps.controlPanel.summaryNotDeployed', '未部署')
      return t('apps.controlPanel.summaryUnavailable', '暂时读不到')
    }
    return t('apps.controlPanel.summaryTables', '{{count}} 张表', {
      count: tables.count,
    })
  })()

  const filesValue = (() => {
    if (!summary.files) return t('apps.controlPanel.summaryUnavailable', '暂时读不到')
    const used = formatBytes(summary.files.bytes)
    const count = summary.files.more
      ? t('apps.controlPanel.summaryFilesMore', '{{count}}+ 个文件', {
          count: summary.files.count,
        })
      : t('apps.controlPanel.summaryFiles', '{{count}} 个文件', {
          count: summary.files.count,
        })
    return used ? `${count} · ${used}` : count
  })()

  const deployed = Boolean(app.fcStatus) && app.fcStatus !== 'not_deployed'

  const cronValue =
    summary.cronJobs === null
      ? t('apps.controlPanel.summaryUnavailable', '暂时读不到')
      : t('apps.controlPanel.summaryCronJobs', '{{count}} 个任务', {
          count: summary.cronJobs,
        })

  const viewsValue = (() => {
    if (!summary.views) return t('apps.controlPanel.summaryViewsEmpty', '未声明')
    if (summary.views.total === 0) return t('apps.controlPanel.summaryViewsEmpty', '未声明')
    if (summary.views.enabled === summary.views.total) {
      return t('apps.controlPanel.summaryViews', '{{count}} 个视图', {
        count: summary.views.total,
      })
    }
    return t('apps.controlPanel.summaryViewsPartial', '{{enabled}}/{{total}} 启用', {
      enabled: summary.views.enabled,
      total: summary.views.total,
    })
  })()

  const envValue = (() => {
    if (!summary.env) return t('apps.controlPanel.summaryRestricted', '仅创建者可见')
    const count = t('apps.controlPanel.summaryEnvVars', '{{count}} 个变量', {
      count: summary.env.count,
    })
    // The secret count is worth its own clause: it is the part that cannot be
    // read back, so knowing how much of this app's config is write-only is a
    // different fact from knowing how much config there is.
    return summary.env.secrets > 0
      ? `${count} · ${t('apps.controlPanel.summarySecrets', '{{count}} 个密钥', {
          count: summary.env.secrets,
        })}`
      : count
  })()

  const openData = () => {
    // Still loading: the row shows a spinner, and the reason text has not been
    // decided yet. Saying "cannot read it right now" here would be a lie about
    // a request that is still in flight.
    if (summaryLoading.tables) return
    const tables = summary.tables
    if (tables && !('reason' in tables)) {
      openDetail(() => {
        if (tables.first) openAppDataTable(app, tables.first)
        else openAppData(app, t('apps.data.title', '线上数据'))
      })
      return
    }
    toast.info(tablesValue)
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <header className={app.appEnvironmentId ? "shrink-0 px-3.5" : "shrink-0 border-b border-border-soft px-3.5 py-3"}>
        {app.appEnvironmentId ? (
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="text-muted-foreground">{t('apps.environmentPicker.releaseStatus')}</span>
            {status.key === 'apps.ready' ? <span>{t('apps.environmentPicker.unpublished')}</span> :
              <span className="flex items-center gap-1.5"><AppStatusDot tone={status.dot} />{t(status.key, status.fallback)}</span>}
          </div>
        ) : <>
          <AppIdentity app={app} />
          <p className="mt-1 text-[11px] text-muted-foreground">{t(status.key, status.fallback)}</p>
        </>}
        {!app.appEnvironmentId && <div className="mt-2">
          {summaryLoading.gitHead ? (
            <div className="flex items-center gap-2 py-1 text-[12.5px] text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('common.loading', 'Loading…')}
            </div>
          ) : (
            <p
              className="text-[12.5px] text-muted-foreground"
              data-testid="app-control-code-version"
            >
              {(() => {
                const line = describeCodeVersion(app, summary.gitHead)
                return line.vars
                  ? t(line.key, line.fallback, line.vars)
                  : t(line.key, line.fallback)
              })()}
            </p>
          )}
        </div>}
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-3.5 py-3.5">
        <Group title={app.appEnvironmentId ? undefined : t('apps.controlPanel.deployGroup', '部署')}>
          <AppDeployActions key={app.id} app={app} />
        </Group>
        <Group title={t('apps.localPath.title', '本地路径')}>
          <AppLocalPathRow app={app} />
        </Group>
        {appGitCloneUrl(app) && (
          <Group title={t('apps.gitUrl.title', 'Git 地址')}>
            <AppGitUrlRow app={app} />
          </Group>
        )}
        <Group title={t('apps.controlPanel.runtimeGroup', '运行与数据')}>
          <SummaryRow
            label={t('apps.data.section', '线上数据')}
            value={tablesValue}
            loading={summaryLoading.tables}
            testId="app-control-open-data"
            disabled={!summary.tables || 'reason' in summary.tables}
            onOpen={openData}
          />
          <SummaryRow
            label={t('apps.observability.title', 'Observability')}
            value={deployed
              ? t('apps.observability.open', 'View metrics and logs')
              : t('apps.controlPanel.summaryNotDeployed', 'Not deployed')}
            testId="app-control-open-observability"
            disabled={!deployed}
            onOpen={() => openDetail(() => openAppObservability(app, t('apps.observability.title', 'Observability')))}
          />
          <SummaryRow
            label={t('apps.files.tabTitle', '应用附件')}
            value={filesValue}
            loading={summaryLoading.files}
            testId="app-control-open-files"
            onOpen={() => openDetail(() => openAppFiles(app, t('apps.files.tabTitle', '应用附件')))}
          />
          <SummaryRow
            label={t('apps.cron.tabTitle', '定时任务')}
            value={cronValue}
            loading={summaryLoading.cronJobs}
            testId="app-control-open-cron"
            onOpen={() => openDetail(() => openAppCron(app, t('apps.cron.tabTitle', '定时任务')))}
          />
          {!app.appEnvironmentId && (
            <SummaryRow
              label={t('apps.views.tabTitle', '对话视图')}
              description={t('apps.controlPanel.viewsHint', '在聊天中唤起的右侧分栏页')}
              value={viewsValue}
              loading={summaryLoading.views}
              testId="app-control-open-views"
              onOpen={() => openDetail(() => openAppViews(app, t('apps.views.tabTitle', '对话视图')))}
            />
          )}
        </Group>
        <Group title={t('apps.mainSession.group', 'Agent')}>
          <AppMainSessionRow app={app} />
        </Group>
        {apiOpen && <InternalApiDialog teamId={app.teamId} appId={app.id} close={() => setApiOpen(false)} />}
        <Group title={t('apps.controlPanel.configGroup', '访问与配置')}>
          {!app.appEnvironmentId && <SummaryRow label={t('internalApi.title', '内部 API')} value={null} onOpen={() => setApiOpen(true)} />}
          <SummaryRow
            label={t('apps.access.tabTitle', '协作权限')}
            description={t('apps.controlPanel.accessHint', '谁能管理应用')}
            value={membersValue}
            loading={summaryLoading.members}
            testId="app-control-open-access"
            onOpen={() => openDetail(() => openAppAccess(app, t('apps.access.tabTitle', '协作权限')))}
          />
          <SummaryRow
            label={t('apps.auth.tabTitle', '应用权限')}
            description={t('apps.controlPanel.authHint', '谁能访问线上页面')}
            value={rulesValue}
            testId="app-control-open-auth"
            onOpen={() => openDetail(() => openAppAuth(app, t('apps.auth.tabTitle', '应用权限')))}
          />
          <SummaryRow
            label={t('apps.env.tabTitle', '变量与密钥')}
            value={envValue}
            loading={summaryLoading.env}
            testId="app-control-open-env"
            onOpen={() => openDetail(() => openAppEnv(app, t('apps.env.tabTitle', '变量与密钥')))}
          />
        </Group>
        {!app.appEnvironmentId && <div className="mt-5 border-t border-border-soft pt-3">
          <SummaryRow
            label={t('apps.controlPanel.more', '更多')}
            value={null}
            testId="app-control-open-settings"
            onOpen={() => openDetail(() => openAppSettings(app, t('apps.controlPanel.settings', '应用设置')))}
          />
        </div>}
      </div>
    </div>
  )
}
