import { appEnvironmentQuery, type AppTarget } from './environment-target'
import type { AppRow, AppsBackend } from '@/lib/backend/types'

/** Strings are for the existing single-environment API. The tab boundary
 * only renders a list row directly for server-confirmed legacy applications. */
export type AppRequest = string | AppTarget

export function panelTarget({ id, appEnvironmentId, environmentMode }: AppRow): AppRequest {
  if (appEnvironmentId) return { appId: id, appEnvironmentId }
  if (environmentMode !== 'legacy') throw new Error('Missing application environment')
  return id
}

/** Scoped detail contains effective admin permission. Only legacy tabs need
 * the older application-level grant-list check. */
export async function canManagePanel(apps: AppsBackend, app: AppRow) {
  if (app.appEnvironmentId) return app.canManageDeployment === true
  return (await apps.listAppAccess(app.id)) !== null
}

export function requestForTarget(target: AppRequest, path: string): string {
  const id = typeof target === 'string' ? target : target.appId
  const base = '/v1/apps/' + encodeURIComponent(id)
  if (typeof target === 'string') return base + path
  const index = path.indexOf('?')
  const route = index < 0 ? path : path.slice(0, index)
  const params = index < 0 ? undefined : new URLSearchParams(path.slice(index + 1))
  return base + route + appEnvironmentQuery(target, params)
}
