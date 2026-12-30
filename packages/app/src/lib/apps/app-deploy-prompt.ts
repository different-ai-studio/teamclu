import { recheckDeployTarget, type ConfirmedDeploy } from './app-deploy-target'
import { waitForAppSessionSetup } from './app-session-setup'
import { isAppSummary } from '@/lib/apps/app-summary'
import { toast } from 'sonner'
import { isDeployInFlight } from '@/lib/apps/app-list-helpers'
import { deployRequestKey, useAppDeployRequestStore } from '@/lib/apps/app-deploy-request-state'
import i18n from '@/lib/i18n'
import type { AppRow } from '@/lib/backend/types'

/**
 * The message the deploy button sends on the user's behalf.
 *
 * Deploying is the agent's job now, not the desktop's: the agent holds the
 * `deploy-app` skill and `amuxd app deploy`, and those already carry every
 * check the old client-side pipeline did (clean checkout at the remote HEAD,
 * regional runtime facts, artifact verification, the preflight). The click is
 * the user's explicit request to publish, which is what the skill waits for
 * before deploying.
 */
export function deployPromptForApp(app: Pick<AppRow, 'name'>): string {
  const name = app.name.trim()
  return i18n.t(
    'apps.deployPrompt',
    '请把应用「{{name}}」部署上线。\n\n按 deploy-app 技能的流程来：先用 amuxd app show 看清当前状态；如果应用由 TeamClu 托管 Git 仓库，先获取远端状态。若本机落后或分支已分叉，请停止部署并告诉我如何手动同步。若有本地改动，先建议提交或暂存以保留改动。若工作区干净且分支仅落后，建议运行 git pull --ff-only。若分支已分叉，建议手动处理分叉和冲突。不要自动合并、变基或强推。确认远端没有本机缺少的提交后，提交并推送需要发布的改动，再运行 amuxd app deploy。部署完成后告诉我线上地址、部署的版本，以及你验证了什么。',
    { name },
  )
}

async function resolveDeploySession(app: AppRow): Promise<string | null> {
  const [{ useSessionSelectionStore }, { ensureAppSession }] = await Promise.all([
    import('@/stores/session-selection-store'),
    import('@/lib/apps/app-session'),
  ])
  return ensureAppSession(app, useSessionSelectionStore.getState().activeSessionId)
}

// Only serialize selecting the destination and starting the send. Enqueue and
// deployment proceed independently for each app.
let selectDeploySession: Promise<void> = Promise.resolve()

async function enqueueDeployPrompt(app: AppRow, sessionId: string) {
  const [{ useAppsStore }, { useUIStore }, { useSessionSelectionStore }, { sendAgentPromptInActiveSession }, { useCurrentTeamStore }] =
    await Promise.all([
      import('@/stores/apps-store'),
      import('@/stores/ui'),
      import('@/stores/session-selection-store'),
      import('@/lib/session/session-send-agent'),
      import('@/stores/current-team'),
    ])

  const selection = selectDeploySession.then(async () => {
    useAppsStore.getState().recordAppSession(app.id, sessionId)
    if (useSessionSelectionStore.getState().activeSessionId !== sessionId) {
      await useUIStore.getState().switchToSession(sessionId, { keepSidebarFilter: true })
    }
    // Navigation outside this flow can still overtake the switch.
    const baseline = useAppsStore.getState().items.find(row => row.id === app.id) ?? app
    if (isAppSummary(baseline) || baseline.environmentMode !== 'legacy' || baseline.teamId !== app.teamId) return { baseline: app, delivery: undefined }
    if (isDeployInFlight(baseline)) return { baseline, delivery: undefined }
    if (useSessionSelectionStore.getState().activeSessionId !== sessionId) return { baseline, delivery: null }

    // Actor and mention resolution can outlive a pilot activation or removal.
    // Re-read the list without falling back to the row from the original click.
    const stillCurrent = () => {
      const latest = useAppsStore.getState().items.find(row => row.id === app.id)
      return useSessionSelectionStore.getState().activeSessionId === sessionId &&
        useCurrentTeamStore.getState().team?.id === app.teamId &&
        latest?.teamId === app.teamId && latest.environmentMode === 'legacy' &&
        !isAppSummary(latest) && !isDeployInFlight(latest)
    }
    return { baseline, delivery: sendAgentPromptInActiveSession(deployPromptForApp(app), stillCurrent) }
  })
  selectDeploySession = selection.then(() => undefined, () => undefined)
  return selection
}

function showDeploySendFailure(error?: unknown): void {
  toast.error(
    i18n.t('apps.deployPromptFailed', '没能把部署请求发给 AI，请打开应用会话后重试。'),
    error === undefined ? undefined : { description: error instanceof Error ? error.message : String(error) },
  )
}

function scopedPrompt(pin: ConfirmedDeploy) {
  const selector = `--id ${pin.appId} --environment-id ${pin.appEnvironmentId}`
  const proof = `--expected-commit-sha ${pin.commitSha} --expected-binding-revision ${pin.bindingRevision}`
  // Only include stable repository identity and Git evidence. Never include a
  // remote URL, a preview URL, app configuration, or arbitrary detail fields.
  return [
    i18n.t('apps.deployPinnedPrompt', '按 deploy-app 技能核对以下固定目标。仅在工作区干净且完全匹配时发布。改动或偏差须停止，整理源码后重新确认。'),
    JSON.stringify({ repositoryId: pin.repositoryId, branch: pin.branch, treeSha: pin.treeSha }),
    `amuxd app show ${selector}`,
    `amuxd app deploy ${selector} ${proof}`,
  ].join('\n')
}

async function requestScopedDeploy(app: AppRow, target: ConfirmedDeploy) {
  const { sessionId } = target
  if (!sessionId || !target.current() || target.appId !== app.id || target.appEnvironmentId !== app.appEnvironmentId) return null
  const key = deployRequestKey(app.id, app.appEnvironmentId, sessionId)
  const { begin, finish } = useAppDeployRequestStore.getState()
  if (!begin(key)) return null
  let tracked = false
  try {
    const [{ ensureAppWorkBinding, openAppSession }, { useSessionSelectionStore },
      { sendAgentPromptInActiveSession }, { trackAppDeployRequest }] = await Promise.all([
      import('./app-session'), import('@/stores/session-selection-store'),
      import('@/lib/session/session-send-agent'), import('./app-deploy-request-tracking'),
    ])
    const current = () => target.current() && useSessionSelectionStore.getState().activeSessionId === sessionId
    if (!current()) return null
    await recheckDeployTarget(app, target)
    if (!current()) return null
    const binding = await ensureAppWorkBinding(app.id, sessionId, target)
    if (binding.repositoryId !== target.repositoryId) throw new Error('Repository changed')
    if (!current()) return null
    await openAppSession(app, sessionId, true)
    await waitForAppSessionSetup(sessionId)
    if (!current()) return null
    const baseline = await recheckDeployTarget(app, target)
    if (!current()) return null
    const messageId = await sendAgentPromptInActiveSession(scopedPrompt(target), current)
    if (!messageId) {
      if (current()) showDeploySendFailure()
      return null
    }
    trackAppDeployRequest(baseline, sessionId, messageId, () => {
      finish(key)
      target.refresh()
    }, () => {
      if (current()) showDeploySendFailure()
    }, target.owner)
    tracked = true
    return sessionId
  } catch {
    if (target.current()) toast.error(i18n.t('apps.deployTargetUnavailable', '请重新核对目标、权限和工作会话。'))
    return null
  } finally {
    if (!tracked) finish(key)
  }
}

/** Resolve to the destination after enqueue, or null if skipped or unsent. */
export async function requestAgentDeploy(app: AppRow, target?: ConfirmedDeploy): Promise<string | null> {
  if (app.appEnvironmentId) return target && !isDeployInFlight(app) ? requestScopedDeploy(app, target) : null
  if (target || app.environmentMode !== 'legacy') return null
  const { begin, finish } = useAppDeployRequestStore.getState()
  if (isDeployInFlight(app) || !begin(app.id)) return null

  try {
    const [{ useAppsStore }, { trackAppDeployRequest }] = await Promise.all([
      import('@/stores/apps-store'),
      import('@/lib/apps/app-deploy-request-tracking'),
    ])
    const baseline = useAppsStore.getState().items.find(row => row.id === app.id) ?? app
    if (isAppSummary(baseline) || baseline.environmentMode !== 'legacy' || baseline.teamId !== app.teamId || isDeployInFlight(baseline)) {
      finish(app.id)
      return null
    }

    const sessionId = await resolveDeploySession(app)
    if (sessionId) {
      const queued = await enqueueDeployPrompt(app, sessionId)
      const messageId = await queued.delivery
      if (messageId) {
        trackAppDeployRequest(queued.baseline, sessionId, messageId, () => finish(app.id), showDeploySendFailure)
        return sessionId
      }
      if (messageId === null) showDeploySendFailure()
    } else {
      toast.error(i18n.t('apps.deployNoSession', '没有可用于部署的应用会话。请打开应用会话列表，选择或新建普通会话后重试。'))
    }
  } catch (error) {
    showDeploySendFailure(error)
  }
  finish(app.id)
  return null
}
