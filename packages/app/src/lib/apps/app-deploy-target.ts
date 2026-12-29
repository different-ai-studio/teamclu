import { getBackend } from '@/lib/backend/provider'
import type { AppRow, AppSourcePin } from '@/lib/backend/types'
import { isSelectable } from './environment-selection'
import { deployDisabledReason, isDeployInFlight } from './app-list-helpers'

export type DeploySnapshot = AppSourcePin & {
  name: string
  formal: boolean
  url: string | null
}

export type ConfirmedDeploy = DeploySnapshot & {
  sessionId: string
  current: () => boolean
  owner: () => boolean
  refresh: () => void
}

function displayUrl(value: string | null | undefined) {
  if (!value) return null
  const url = new URL(value)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  return url.origin + url.pathname
}

/** Read the three independent projections again before handing a pin to an agent. */
export async function readDeployTarget(app: AppRow) {
  const { id, appEnvironmentId } = app
  if (!appEnvironmentId || !['multi', 'pilot'].includes(app.environmentMode ?? '')) throw new Error('Missing target')
  const apps = getBackend().apps
  const [detail, page, head] = await Promise.all([
    apps.getApp(id, { appEnvironmentId }),
    apps.listAppEnvironments(id),
    apps.getGitHead(id, { appEnvironmentId }),
  ])
  const choice = page.items.find(item => item.appEnvironmentId === appEnvironmentId)
  const pin = head?.sourcePin
  if (!detail || detail.id !== id || detail.teamId !== app.teamId || detail.appEnvironmentId !== appEnvironmentId ||
      detail.environmentMode !== app.environmentMode || detail.canManageDeployment !== true ||
      detail.copyDeploymentPending || detail.provisionStatus !== 'ready' || isDeployInFlight(detail) ||
      detail.deployProgress?.phase === 'preflight_pending' || deployDisabledReason(detail) ||
      !choice || !isSelectable(choice) || !pin || pin.appId !== id || pin.appEnvironmentId !== appEnvironmentId ||
      pin.branch !== choice.branch || !pin.branch || pin.bindingRevision !== choice.bindingRevision ||
      head.branch !== pin.branch || head.sha !== pin.commitSha ||
      !/^(github|gitea:[A-Za-z0-9.:-]+):[1-9][0-9]*$/.test(pin.repositoryId) ||
      !/^[0-9a-f]{40}$/.test(pin.commitSha) || !/^[0-9a-f]{40}$/.test(pin.treeSha)) {
    throw new Error('Deployment unavailable')
  }
  const snapshot: DeploySnapshot = {
    appId: id, appEnvironmentId, branch: pin.branch, bindingRevision: pin.bindingRevision,
    repositoryId: pin.repositoryId, commitSha: pin.commitSha, treeSha: pin.treeSha,
    name: choice.name, formal: page.defaultEnvironmentId === appEnvironmentId,
    url: displayUrl(detail.publicUrl ?? detail.fcEndpoint),
  }
  return { detail, snapshot }
}

export async function recheckDeployTarget(app: AppRow, confirmed: ConfirmedDeploy) {
  const { snapshot, detail } = await readDeployTarget(app)
  if (!confirmed.current() || (Object.keys(snapshot) as (keyof DeploySnapshot)[]).some(key => snapshot[key] !== confirmed[key])) {
    throw new Error('Deployment target changed')
  }
  return detail
}
