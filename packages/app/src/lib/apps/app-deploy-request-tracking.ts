import { getBackend } from '@/lib/backend/provider'
import { isAppSummary } from '@/lib/apps/app-summary'
import { hasConfirmedAppDeployCancellation } from '@/lib/apps/app-deploy-cancellation'
import { isDeployInFlight } from '@/lib/apps/app-list-helpers'
import type { AppRow, AppSummary } from '@/lib/backend/types'
import { MessageKind } from '@/lib/proto/teamclu_pb'
import { useAppsStore } from '@/stores/apps-store'
import { useOutboxStore } from '@/stores/outbox-store'
import { useSessionMessageStore } from '@/stores/session-message-store'

const APP_REFRESH_MS = 5_000
const UNCONFIRMED_REQUEST_MS = 60 * 60_000

/** Wait for the agent to start deploying, fail to receive the prompt, or reply. */
export function trackAppDeployRequest(
  baseline: AppRow,
  sessionId: string,
  messageId: string,
  finish: () => void,
  onSendFailure: (error?: unknown) => void,
  owner: () => boolean = () => true,
): void {
  const appId = baseline.id
  const environment = baseline.appEnvironmentId
  const expiresAt = Date.now() + UNCONFIRMED_REQUEST_MS
  let observedDeploy = false
  let agentSettled = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let refresh: Promise<AppRow | null | undefined> | undefined

  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    unsubscribeApp()
    unsubscribeOutbox()
    unsubscribeMessages()
    finish()
  }

  let latestUpdatedAt = baseline.updatedAt
  const checkApp = (app: AppRow | AppSummary | undefined | null) => {
    if (stopped || !app || isAppSummary(app) || app.updatedAt < latestUpdatedAt) return
    // Environment rows carry no chat message id. Another session's result
    // must not acknowledge this request. Wait for its own reply and a fresh read.
    if (environment) return
    latestUpdatedAt = app.updatedAt
    if (isDeployInFlight(app)) {
      observedDeploy = true
      return
    }
    const progress = app.deployProgress
    if (progress?.phase === 'preflight_pending') return

    const terminal = app.fcStatus === 'live' || app.fcStatus === 'deploy_error'
    const newResult = app.fcStatus !== baseline.fcStatus ||
      progress?.lastPublishedAt !== baseline.deployProgress?.lastPublishedAt ||
      (progress?.attemptId != null && progress.attemptId !== baseline.deployProgress?.attemptId)
    if (observedDeploy || (terminal && newResult)) stop()
  }

  const checkOutbox = () => {
    const entry = useOutboxStore.getState().byId[messageId]
    if (!observedDeploy && entry?.state === 'failed') {
      onSendFailure(entry.lastError ?? undefined)
      stop()
    }
  }

  const refreshApp = () => {
    if (refresh) return refresh
    if (!owner()) {
      stop()
      return Promise.resolve(null)
    }
    const settledAtRead = agentSettled
    const read = environment
      ? getBackend().apps.getApp(appId, { appEnvironmentId: environment }).catch(() => undefined)
      : useAppsStore.getState().refreshApp(appId)
    refresh = read.then(app => {
      if (stopped) return app
      if (!owner() || (environment && !app && Date.now() >= expiresAt)) {
        stop()
        return app
      }
      if (environment && app && (app.id !== appId || app.teamId !== baseline.teamId ||
          app.appEnvironmentId !== environment || isDeployInFlight(app))) return app
      // The store only merges rows for the current team.
      checkApp(app)
      if (stopped) return app
      if (app === null) {
        stop()
      } else if (app && !observedDeploy && app.updatedAt >= latestUpdatedAt &&
          app.deployProgress?.phase !== 'preflight_pending' &&
          (settledAtRead || Date.now() >= expiresAt)) {
        const entry = useOutboxStore.getState().byId[messageId]
        if (entry?.state !== 'pending' && entry?.state !== 'inFlight') stop()
      }
      return app
    }).finally(() => { refresh = undefined })
    return refresh
  }

  const checkMessages = () => {
    if (agentSettled || stopped) return
    const messages = useSessionMessageStore.getState().messages[sessionId] ?? []
    const directReply = messages.some(
      message => message.kind === MessageKind.AGENT_REPLY && message.replyToMessageId === messageId,
    )
    if (!directReply && !hasConfirmedAppDeployCancellation(messages, messageId, baseline)) return

    agentSettled = true
    // A read already in flight may predate the reply or cancellation.
    void Promise.resolve(refresh).then(() => {
      if (!stopped) void refreshApp()
    })
  }

  const poll = async () => {
    await refreshApp()
    if (stopped) return
    timer = setTimeout(poll, APP_REFRESH_MS)
  }

  const unsubscribeApp = environment ? () => {} : useAppsStore.subscribe(state => checkApp(state.items.find(row => row.id === appId)))
  const unsubscribeOutbox = useOutboxStore.subscribe(checkOutbox)
  const unsubscribeMessages = useSessionMessageStore.subscribe((state, previous) => {
    if (state.messages[sessionId] !== previous.messages[sessionId]) checkMessages()
  })
  if (!environment) checkApp(useAppsStore.getState().items.find(row => row.id === appId))
  if (!stopped) checkOutbox()
  if (!stopped) {
    checkMessages()
    timer = setTimeout(poll, APP_REFRESH_MS)
  }
}
