/**
 * The daemon reads this query as `DocumentsSearchQuery` with camelCase names.
 * Sending `team_id` is a 400, and the 资料库 search box would look empty.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) =>
    cmd === 'get_daemon_http_info' ? { base_url: 'http://127.0.0.1:1111', root_token: 'root' } : null,
  ),
}))

import { invalidateDaemonConnection, searchDocuments } from '@/lib/daemon/daemon-local-client'

const HITS = {
  results: [
    {
      path: 'documents/手册/leave.md',
      name: 'leave.md',
      folder: 'documents/手册',
      snippet: '请假需要提前三天申请',
      matchKind: 'content',
      materialized: true,
      score: 40,
    },
  ],
  indexed: 1,
  query: '请假',
}

beforeEach(() => {
  invalidateDaemonConnection()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/auth/exchange') {
        return { ok: true, status: 200, json: async () => ({ token: 't', expires_in: 3600 }) } as unknown as Response
      }
      if (url.pathname !== '/v1/team/documents/search') {
        return { ok: false, status: 404, text: async () => 'missing' } as unknown as Response
      }
      if (!url.searchParams.get('teamId') || url.searchParams.get('q') !== '请假') {
        return {
          ok: false,
          status: 400,
          text: async () => 'Failed to deserialize query string: missing field `teamId`',
        } as unknown as Response
      }
      return { ok: true, status: 200, json: async () => HITS } as unknown as Response
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('searchDocuments', () => {
  it('asks with the parameter names the daemon reads', async () => {
    await expect(searchDocuments('team-1', '请假')).resolves.toEqual(HITS)
  })
})
