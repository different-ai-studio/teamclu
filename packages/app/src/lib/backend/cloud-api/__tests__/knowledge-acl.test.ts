import { describe, expect, it, vi } from 'vitest'
import { createKnowledgeAclModule } from '@/lib/backend/cloud-api/knowledge-acl'
import type { CloudApiClient } from '@/lib/backend/cloud-api/http'

function mockClient(handlers: {
  get?: (path: string) => Promise<unknown>
  post?: (path: string, body?: unknown) => Promise<unknown>
  patch?: (path: string, body?: unknown) => Promise<unknown>
  delete?: (path: string) => Promise<unknown>
}): CloudApiClient {
  return {
    get: vi.fn(handlers.get ?? (async () => { throw new Error('unexpected GET') })),
    post: vi.fn(handlers.post ?? (async () => { throw new Error('unexpected POST') })),
    patch: vi.fn(handlers.patch ?? (async () => { throw new Error('unexpected PATCH') })),
    put: vi.fn(async () => { throw new Error('unexpected PUT') }),
    delete: vi.fn(handlers.delete ?? (async () => { throw new Error('unexpected DELETE') })),
    postRaw: vi.fn(async () => { throw new Error('not impl') }),
    getRaw: vi.fn(async () => { throw new Error('not impl') }),
  } as unknown as CloudApiClient
}

describe('knowledge-acl module', () => {
  it('calls the knowledge-acl Cloud API paths and encodes ids', async () => {
    const get = vi.fn(async () => ({ items: [] }))
    const post = vi.fn(async (path: string) => {
      if (path.endsWith('/preview')) {
        return { pathPrefix: 'documents/财务/', affectedFiles: 2, affectedMembers: 1 }
      }
      return { id: 'acl-1', pathPrefix: 'documents/财务/', actorIds: ['alice'] }
    })
    const patch = vi.fn(async () => ({ id: 'acl/1', pathPrefix: 'documents/财务/', actorIds: ['alice'] }))
    const del = vi.fn(async () => undefined)
    const client = mockClient({ get, post, patch, delete: del })
    const api = createKnowledgeAclModule(client)

    await expect(api.listKnowledgeAcl('team/a')).resolves.toEqual([])
    expect(get).toHaveBeenCalledWith('/v1/teams/team%2Fa/knowledge-acl')

    await api.previewKnowledgeAcl('team/a', {
      pathPrefix: 'documents/财务/',
      actorIds: ['alice'],
    })
    expect(post).toHaveBeenCalledWith('/v1/teams/team%2Fa/knowledge-acl/preview', {
      pathPrefix: 'documents/财务/',
      actorIds: ['alice'],
    })

    await api.createKnowledgeAcl('team/a', {
      pathPrefix: 'documents/财务/',
      actorIds: ['alice'],
      confirmRevokeExisting: true,
    })
    expect(post).toHaveBeenCalledWith('/v1/teams/team%2Fa/knowledge-acl', {
      pathPrefix: 'documents/财务/',
      actorIds: ['alice'],
      confirmRevokeExisting: true,
    })

    await api.updateKnowledgeAcl('team/a', 'acl/1', { addActorIds: ['bob'] })
    expect(patch).toHaveBeenCalledWith('/v1/teams/team%2Fa/knowledge-acl/acl%2F1', {
      addActorIds: ['bob'],
    })

    await api.deleteKnowledgeAcl('team/a', 'acl/1')
    expect(del).toHaveBeenCalledWith('/v1/teams/team%2Fa/knowledge-acl/acl%2F1')
  })

  it('treats a missing items field as an empty rule list', async () => {
    const api = createKnowledgeAclModule(mockClient({ get: async () => ({}) }))
    await expect(api.listKnowledgeAcl('team-1')).resolves.toEqual([])
  })
})
