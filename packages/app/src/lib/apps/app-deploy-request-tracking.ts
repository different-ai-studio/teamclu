import { hasConfirmedAppDeployCancellation } from '@/lib/apps/app-deploy-cancellation'
import { isDeployInFlight } from '@/lib/apps/app-list-helpers'
import type { AppRow } from '@/lib/backend/types'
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
): void {
  const appId = baseline.id
  const expiresAt = Date.now() + UNCONFIRMED_REQUEST_MS
  let observedDeploy = false
  let agentSettled = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let refresh: Promise<AppRow | null | undefined> | undefined

  const stop = () => {
    stopped = true
    clearTimeout(timer)
    unsubscribeApp()
    unsubscribeOutbox()
    unsubscribeMessages()
    finish()
  }

  let latestUpdatedAt = baseline.updatedAt
  const checkApp = (app: AppRow | undefined | null) => {
    if (stopped || !app || app.updatedAt < latestUpdatedAt) return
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
    // A failed cloud write can follow successful delivery to the local daemon.
    if (!observedDeploy && entry?.state === 'failed' && !entry.localDeliveredAt) {
      stop()
      onSendFailure(entry.lastError ?? undefined)
    }
  }

  const refreshApp = () => {
    if (refresh) return refresh
    const settledAtRead = agentSettled
    refresh = useAppsStore.getState().refreshApp(appId).then(app => {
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
    if (agentSettled) return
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

  const unsubscribeApp = useAppsStore.subscribe(state => checkApp(state.items.find(row => row.id === appId)))
  const unsubscribeOutbox = useOutboxStore.subscribe(checkOutbox)
  const unsubscribeMessages = useSessionMessageStore.subscribe((state, previous) => {
    if (state.messages[sessionId] !== previous.messages[sessionId]) checkMessages()
  })
  checkApp(useAppsStore.getState().items.find(row => row.id === appId))
  if (!stopped) checkOutbox()
  if (!stopped) {
    checkMessages()
    timer = setTimeout(poll, APP_REFRESH_MS)
  }
}
