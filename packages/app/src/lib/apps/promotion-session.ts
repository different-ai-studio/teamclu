import { invoke } from '@tauri-apps/api/core'
import { isInSupportSession } from '@/lib/admin/support-session'
import { getSession } from '@/lib/auth/session-store'
import { getBackend } from '@/lib/backend'
import { createCloudApiClient } from '@/lib/backend/cloud-api/http'
import { getEffectiveServerConfigSync } from '@/lib/config/server-config'
import { isTauri } from '@/lib/utils'
import { useCurrentTeamStore } from '@/stores/current-team'
import { isUuid, type AppTarget } from './environment-target'

type Target = AppTarget & { requestId: string; userId: string; teamId: string }
type Selection = Target & { purpose?: 'execute'; agentId: string; sessionId: string }
type Receipt = { executionId: string; expiresAt: number }
type Endpoint = { base_url: string; root_token: string }

function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unverified promotion session')
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

const privateRequest = { redirect: 'error', credentials: 'omit', cache: 'no-store' } as const

function cloud(target: Target) {
  const { appId, appEnvironmentId, requestId, userId, teamId } = target
  requireMatch([appId, appEnvironmentId, requestId, userId, teamId].every(isUuid))
  const baseUrl = getEffectiveServerConfigSync().cloudApiUrl
  requireMatch(baseUrl)
  const server = new URL(baseUrl)
  requireMatch(!server.username && !server.password && !server.search && !server.hash &&
    (server.protocol === 'https:' || (server.protocol === 'http:' && server.hostname === '127.0.0.1')))
  const check = (requireTeam = true) => {
    requireMatch(isTauri() && getSession()?.user.id === userId && !isInSupportSession(userId) &&
      (!requireTeam || useCurrentTeamStore.getState().team?.id === teamId) && getEffectiveServerConfigSync().cloudApiUrl === baseUrl)
  }
  check()
  const path = `/v1/apps/${appId}/environments/${appEnvironmentId}/requests/${requestId}/session`
  // Recheck identity after token refresh, including retries after step-up.
  const client = createCloudApiClient({
    auth: getBackend().auth,
    baseUrl,
    fetchImpl: (url, init) => {
      // A team switch during install must still allow cleanup under the original user.
      check(url !== baseUrl.replace(/\/+$/, '') + path + '/revoke')
      requireMatch(new Headers(init?.headers).get('Authorization') === 'Bearer ' + getSession()?.access_token)
      return fetch(url, { ...init, ...privateRequest, signal: AbortSignal.timeout(15000) })
    },
  })
  return {
    check,
    issue: (identity: { purpose?: 'execute'; agentId: string; sessionId: string; deviceId: string; hostGenerationId: string }) =>
      client.post<Receipt & { grant: string }>(path + '/issue', identity),
    async revoke(executionId: string) {
      const result = await client.post<{ revoked: boolean }>(path + '/revoke', { executionId })
      requireMatch(result?.revoked === true)
    },
  }
}

async function discover(teamId: string) {
  requireMatch(await invoke('get_daemon_team_id') === teamId)
  const endpoint = await invoke<Endpoint | null>('get_daemon_http_info')
  requireMatch(endpoint && nonempty(endpoint.root_token) &&
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint.base_url) &&
    new URL(endpoint.base_url).origin === endpoint.base_url)
  return endpoint
}

async function local(endpoint: Endpoint, token: string, path: string, body: object) {
  const response = await fetch(endpoint.base_url + path, {
    ...privateRequest,
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  requireMatch(response.ok)
  return response.json()
}

/** Called only after explicit user selection of an existing local execution session.
 * Neither a grant nor a daemon token is returned to the controller. */
export async function bindPromotionSession(input: Selection): Promise<Receipt> {
  const { appId, appEnvironmentId, requestId, agentId, sessionId, teamId } = input
  try {
    requireMatch(isUuid(agentId) && isUuid(sessionId))
    const api = cloud(input)
    const endpoint = await discover(teamId)
    api.check()
    const checkDaemon = async () => {
      const current = await discover(teamId)
      api.check()
      requireMatch(current.base_url === endpoint.base_url && current.root_token === endpoint.root_token)
    }
    const { token } = await local(endpoint, endpoint.root_token, '/v1/auth/exchange', {
      scopes: ['admin'], ttl_seconds: 60,
    })
    requireMatch(nonempty(token))
    await checkDaemon()
    const resolved = await local(endpoint, token, '/v1/promotion-session/resolve', { sessionId })
    const { deviceId, hostGenerationId } = resolved
    requireMatch(resolved.sessionId === sessionId && resolved.agentId === agentId &&
      nonempty(deviceId) && deviceId.length <= 256 && nonempty(hostGenerationId) && hostGenerationId.length <= 256)
    const identity = { agentId, sessionId, deviceId, hostGenerationId }
    await checkDaemon()
    const { executionId, grant, expiresAt } = await api.issue(input.purpose === 'execute' ? { ...identity, purpose: 'execute' } : identity)
    requireMatch(isUuid(executionId))
    try {
      await checkDaemon()
      requireMatch(nonempty(grant) && grant.length <= 8192 && Number.isSafeInteger(expiresAt) && expiresAt > Date.now())
      const ack = await local(endpoint, token, '/v1/promotion-session/install', {
        appId, appEnvironmentId, requestId, ...identity, executionId, grant, expiresAt,
      })
      await checkDaemon()
      requireMatch(ack.installed === true && ack.executionId === executionId &&
        ack.expiresAt === expiresAt && expiresAt > Date.now())
      return { executionId, expiresAt }
    } catch {
      await api.revoke(executionId)
      throw new Error('Installation failed')
    }
  } catch {
    // Never propagate transport errors or server echoes to chat, telemetry or UI.
    throw new Error('Promotion session binding failed')
  }
}

/** Cloud revocation also works when the original local process is gone. */
export async function revokePromotionSession(input: Target & { executionId: string }): Promise<void> {
  try {
    requireMatch(isUuid(input.executionId))
    await cloud(input).revoke(input.executionId)
  } catch {
    throw new Error('Promotion session revocation failed')
  }
}
