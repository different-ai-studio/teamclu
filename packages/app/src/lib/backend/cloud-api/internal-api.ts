import type { InternalApi } from '../internal-api'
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

export function createInternalApi(client: CloudApiClient): InternalApi {
  return {
    entryEvidence: (app) => client.get(base(app) + 'entry-evidence'),
    catalog(team, q, cursor) {
      const params = new URLSearchParams()
      if (q) params.set('q', q)
      if (cursor) params.set('cursor', cursor)
      return client.get(catalog(team) + (params.size ? '?' + params : ''))
    },
    detail: (team, id) => client.get(catalog(team) + '/' + enc(id)),
    validate: (app, content) => client.post(docs(app) + '/validate', { content }),
    draft: (app, content, expectedVersion) => client.post(docs(app), { content, expectedVersion }, write()),
    diff: (app, id) => client.get(docs(app) + '/' + enc(id) + '/diff'),
    publish: (app, id, input) => client.post(docs(app) + '/' + enc(id) + '/publish', input, write()),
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
