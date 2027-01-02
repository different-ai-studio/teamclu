import { toast } from 'sonner'
import i18n from '@/lib/i18n'
import { openAppSettings } from '@/lib/tabs/app-tabs'
import type { AppRow, AppSummary } from '@/lib/backend/types'
import { appSessionFailure, type AppSessionFailure } from './app-session-error'

type NoticeApp = Pick<AppRow | AppSummary, 'id' | 'name' | 'environmentMode' | 'environmentCapabilities'>

const REASONS: Record<Exclude<AppSessionFailure, 'unknown'>, [string, string]> = {
  branchUnbound: ['apps.sessionFailure.branchUnbound', '工作环境还没有绑定 Git 分支。请在「管理环境」中编辑该环境并绑定分支，然后重试。'],
  branchMissing: ['apps.sessionFailure.branchMissing', '工作环境绑定的 Git 分支在仓库里找不到。请在「管理环境」中换一个分支。'],
  noEnvironment: ['apps.sessionFailure.noEnvironment', '没有可用的工作环境。请在「管理环境」中选择一个环境，或设置默认工作环境。'],
  environmentChanged: ['apps.sessionFailure.environmentChanged', '环境状态刚刚有变化，请稍后重试。'],
  environmentUnavailable: ['apps.sessionFailure.environmentUnavailable', '暂时无法确认应用环境，请稍后重试。'],
  forbidden: ['apps.sessionFailure.forbidden', '你没有在这个环境中新建会话的权限，请联系应用管理员。'],
  upgradeRequired: ['apps.sessionFailure.upgradeRequired', '无法识别这个应用的环境信息，请刷新应用列表或升级服务端。'],
  teamChanged: ['apps.sessionFailure.teamChanged', '当前团队已切换，请回到应用所在的团队后重试。'],
  noActor: ['apps.sessionFailure.noActor', '无法确认你在当前团队的成员身份，请稍后重试或重新登录。'],
}

const FIXABLE = new Set<AppSessionFailure>(['branchUnbound', 'branchMissing', 'noEnvironment'])

export function hasAppEnvironments(app: Pick<NoticeApp, 'environmentMode'>): boolean {
  return app.environmentMode === 'pilot' || app.environmentMode === 'multi'
}

/** Tell the user why no session was created, with a way to fix it when there is one. */
export function notifyAppSessionFailure(app: NoticeApp, error: unknown): void {
  const reason = appSessionFailure(error)
  const id = `app-session-failure-${app.id}`
  const title = i18n.t('apps.sessionFailure.title', '无法新建会话')
  if (reason === 'unknown') {
    const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    toast.error(title, { id, description: detail || i18n.t('apps.sessionFailure.unknown', '请稍后重试。') })
    return
  }
  const member = app.environmentCapabilities?.canManageEnvironments === false
  if (member && (reason === 'branchUnbound' || reason === 'branchMissing')) {
    toast.error(title, {
      id,
      description: i18n.t('apps.sessionFailure.askAdmin', '工作环境没有可用的 Git 分支，请联系应用管理员绑定分支。'),
    })
    return
  }
  const description = i18n.t(...REASONS[reason])
  // A just-created row may not carry its mode yet; these reasons only occur for scoped apps.
  const fixable = FIXABLE.has(reason) && (!app.environmentMode || hasAppEnvironments(app))
  toast.error(title, fixable ? {
    id,
    description,
    duration: 10000,
    action: {
      label: reason === 'noEnvironment'
        ? i18n.t('apps.environments.manage', '管理环境')
        : i18n.t('apps.sessionFailure.bindBranch', '去绑定分支'),
      onClick: () => openAppSettings(app, i18n.t('apps.environments.manage', '管理环境')),
    },
  } : { id, description })
}
