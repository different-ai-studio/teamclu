import { toast } from 'sonner'
import { isDeployInFlight } from '@/lib/apps/app-list-helpers'
import { useAppDeployRequestStore } from '@/lib/apps/app-deploy-request-state'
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

/**
 * Where the deploy prompt goes: the open session when it already belongs to
 * this app, otherwise the app's most recent session, otherwise a new one.
 */
async function resolveDeploySession(app: AppRow): Promise<string | null> {
  const [{ useSessionSelectionStore }, { useAppsStore }] = await Promise.all([
    import('@/stores/session-selection-store'),
    import('@/stores/apps-store'),
  ])
  const active = useSessionSelectionStore.getState().activeSessionId
  if (active && useAppsStore.getState().appIdBySessionId[active] === app.id) {
    return active
  }
  const { ensureAppSession, createAppSessionShell } = await import('@/lib/apps/app-session')
  return (await ensureAppSession(app)) ?? (await createAppSessionShell(app))
}

// Only serialize selecting the destination and starting the send. Enqueue and
// deployment proceed independently for each app.
let selectDeploySession: Promise<void> = Promise.resolve()

async function enqueueDeployPrompt(app: AppRow, sessionId: string) {
  const [{ useAppsStore }, { useUIStore }, { useSessionSelectionStore }, { sendAgentPromptInActiveSession }] =
    await Promise.all([
      import('@/stores/apps-store'),
      import('@/stores/ui'),
      import('@/stores/session-selection-store'),
      import('@/lib/session/session-send-agent'),
    ])

  const selection = selectDeploySession.then(async () => {
    useAppsStore.getState().recordAppSession(app.id, sessionId)
    if (useSessionSelectionStore.getState().activeSessionId !== sessionId) {
      await useUIStore.getState().switchToSession(sessionId, { keepSidebarFilter: true })
    }
    // Navigation outside this flow can still overtake the switch.
    const baseline = useAppsStore.getState().items.find(row => row.id === app.id) ?? app
    if (isDeployInFlight(baseline)) return { baseline, delivery: undefined }
    if (useSessionSelectionStore.getState().activeSessionId !== sessionId) return { baseline, delivery: null }

    return { baseline, delivery: sendAgentPromptInActiveSession(deployPromptForApp(app)) }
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

/** Resolve to the destination after enqueue, or null if skipped or unsent. */
export async function requestAgentDeploy(app: AppRow): Promise<string | null> {
  const { begin, finish } = useAppDeployRequestStore.getState()
  if (isDeployInFlight(app) || !begin(app.id)) return null

  try {
    const [{ useAppsStore }, { trackAppDeployRequest }] = await Promise.all([
      import('@/stores/apps-store'),
      import('@/lib/apps/app-deploy-request-tracking'),
    ])
    const baseline = useAppsStore.getState().items.find(row => row.id === app.id) ?? app
    if (isDeployInFlight(baseline)) {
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
      showDeploySendFailure()
    }
  } catch (error) {
    showDeploySendFailure(error)
  }
  finish(app.id)
  return null
}
