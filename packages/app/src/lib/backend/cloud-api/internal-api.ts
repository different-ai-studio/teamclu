import { appEnvironmentQuery } from '@/lib/apps/environment-target'
import type { EnvironmentCaller, EnvironmentProvider, InternalApi } from '../internal-api'
import type { CloudApiClient } from './http'

const enc = encodeURIComponent
const base = (app: string) => '/v1/apps/' + enc(app) + '/internal-api/'
const operation = (app: string, id: string) => base(app) + 'operations/' + enc(id) + '/'
const docs = (app: string) => base(app) + 'documents'
const access = (app: string, id: string) => base(app) + 'access/' + enc(id)
const catalog = (team: string) => '/v1/teams/' + enc(team) + '/api-catalog'
const confirmations = (team: string) => '/v1/teams/' + enc(team) + '/api-confirmations'
const write = () => ({ idempotencyKey: crypto.randomUUID() })
const versions = (b: { bindingVersion: number; routeVersion: number }) => ({
  expectedBindingVersion: b.bindingVersion,
  expectedRouteVersion: b.routeVersion,
})
const query = (b: Parameters<typeof versions>[0]) =>
  '?' +
  new URLSearchParams({
    expectedBindingVersion: String(b.bindingVersion),
    expectedRouteVersion: String(b.routeVersion),
  })

function scoped(appId: string, appEnvironmentId: string) {
  appEnvironmentQuery({ appId, appEnvironmentId })
  return `/v1/apps/${appId}/environments/${appEnvironmentId}/internal-api/`
}
const origin = (target: EnvironmentProvider) => scoped(target.targetAppId, target.targetAppEnvironmentId) + 'origin'
const grants = (target: EnvironmentProvider) => scoped(target.targetAppId, target.targetAppEnvironmentId) + 'grants'
const key = (caller: EnvironmentCaller) => scoped(caller.callerAppId, caller.callerAppEnvironmentId) + 'reauthorize'

function providerScope(appId: string, appEnvironmentId?: string) {
  if (appEnvironmentId === undefined) return {}
  appEnvironmentQuery({ appId, appEnvironmentId })
  return { appEnvironmentId }
}

function callerFields({ callerAppId, callerAppEnvironmentId }: EnvironmentCaller) {
  appEnvironmentQuery({ appId: callerAppId, appEnvironmentId: callerAppEnvironmentId })
  return { callerAppId, callerAppEnvironmentId }
}

export function createInternalApi(client: CloudApiClient): InternalApi {
  return {
    originStatus: target => client.get(origin(target)),
    recheckOrigin: target => client.post(origin(target) + '/recheck', {}, write()),
    resetOrigin(target, expectedRevision) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw Error('Invalid origin revision')
      return client.post(origin(target) + '/reset', { expectedRevision }, write())
    },
    checkEnvironmentGrant(input) {
      const params = new URLSearchParams({ ...callerFields(input), operationId: input.operationId })
      return client.get(grants(input) + '?' + params)
    },
    grantEnvironment(input) {
      const { operationId, method, path } = input
      const requestId = crypto.randomUUID()
      return client.post(grants(input), { ...callerFields(input), operationId, method, path, requestId }, {
        idempotencyKey: requestId,
      })
    },
    environmentGrant: (target, edgeId) => client.get(grants(target) + '/' + enc(edgeId)),
    revokeEnvironment: (target, edgeId) => client.delete(grants(target) + '/' + enc(edgeId), write()),
    environmentKeyStatus: (caller) => client.get(key(caller)),
    reauthorizeEnvironment(caller, reservationId) {
      const requestId = crypto.randomUUID()
      return client.post(key(caller), { requestId, reservationId }, { idempotencyKey: requestId })
    },
    entryEvidence: (app) => client.get(base(app) + 'entry-evidence'),
    catalog(team, q, cursor, env) {
      const params = new URLSearchParams()
      if (q) params.set('q', q)
      if (cursor) params.set('cursor', cursor)
      if (env !== undefined) params.set('appEnvironmentId', env)
      return client.get(catalog(team) + (params.size ? '?' + params : ''))
    },
    detail(team, id, env) {
      const suffix = env === undefined ? '' : '?appEnvironmentId=' + enc(env)
      return client.get(catalog(team) + '/' + enc(id) + suffix)
    },
    validate: (app, content, env) => client.post(docs(app) + '/validate', { content, ...providerScope(app, env) }),
    draft: (app, content, expectedVersion, env) =>
      client.post(docs(app), { content, expectedVersion, ...providerScope(app, env) }, write()),
    diff(app, id, appEnvironmentId) {
      const suffix = appEnvironmentId === undefined ? '' : appEnvironmentQuery({ appId: app, appEnvironmentId })
      return client.get(docs(app) + '/' + enc(id) + '/diff' + suffix)
    },
    publish(app, id, input) {
      providerScope(app, input.appEnvironmentId)
      return client.post(docs(app) + '/' + enc(id) + '/publish', input, write())
    },
    preview: (app, id) => client.get(operation(app, id) + 'preview'),
    change: (app, b, action) => client.post(operation(app, b.operationId) + action, versions(b), write()),
    grant: (app, b, callerAppId) =>
      client.post(operation(app, b.operationId) + 'grants', { ...versions(b), callerAppId }, write()),
    revoke: (app, b, caller) =>
      client.delete(operation(app, b.operationId) + 'grants/' + enc(caller) + query(b), write()),
    access: (app, id) => client.get(access(app, id)),
    withdraw: (app, b) => client.delete(access(app, b.operationId) + query(b), write()),
    diagnose: (app, id) => client.get(access(app, id) + '/diagnose'),
    requests: (app, kind, cursor) => client.get(base(app) + kind + (cursor ? '?cursor=' + enc(cursor) : '')),
    create: (app, targetAppId, operationIds, purpose) =>
      client.post(base(app) + 'requests', { targetAppId, operationIds, purpose }, write()),
    decision: (app, r, approvedOperationIds) =>
      client.post(
        base(app) + 'inbox/' + enc(r.id) + '/decision',
        {
          expectedVersion: r.version,
          previewToken: r.previewToken,
          callerAppId: r.callerAppId,
          approvedOperationIds,
        },
        write(),
      ),
    cancel: (app, r) =>
      client.post(base(app) + 'requests/' + enc(r.id) + '/cancel', { expectedVersion: r.version }, write()),
    confirmations: (team) => client.get(confirmations(team)),
    confirmation: (team, id) => client.get(confirmations(team) + '/' + enc(id)),
    review: (team, id, action, digest) =>
      client.post(confirmations(team) + '/' + enc(id) + '/' + action, { digest }, write()),
  }
}
