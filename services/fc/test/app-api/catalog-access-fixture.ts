import { legacyCallerMode } from './caller-mode-fixture.js';
import { makeCatalogAccessRepo } from '../../src/lib/supabase-repo/app-api-requests.js';
import type { TestContext } from 'node:test';
import { createApp } from '../../src/app.js';
import { makeStageOneManagementRepo } from '../../src/lib/supabase-repo/app-api-stage-one.js';
import { makeCatalogRepo } from '../../src/lib/supabase-repo/app-api-catalog.js';

export const id = (n: number) => 'daa12afe-1111-4111-8111-' + String(n).padStart(12, '0');
export const api = '/v1/apps/' + id(1) + '/internal-api/';
export const token = 'a'.repeat(64);

export function encryptionKey(t: TestContext) {
  const prior = process.env.APP_SECRETS_ENCRYPTION_KEY;
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  t.after(() => {
    if (prior === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
    else process.env.APP_SECRETS_ENCRYPTION_KEY = prior;
  });
}

export function fixture(config = {}, code?: string, message = 'private SQL') {
  const calls: any[] = [];
  let privileged = 0;
  const app = createApp({
    stageOneManagement: { environmentId: id(3), defaultAccess: true, ...config },
    createAuthRepository: () => ({}),
    createRepository: ({ accessToken }) => {
      const deps = {
        getCurrentUser: async () => ({ data: { user: accessToken === 'owner' ? { id: id(4) } : null } }),
        serviceRoleClient: async () => {
          privileged++;
          return { from: legacyCallerMode, async rpc(name, args) {
            calls.push({ name, ...args });
            if (code) return { error: { code, message } };
            const provider = ['inbox','decision'].includes(args.p_action);
            const row = { id: id(6), callerAppId: provider ? id(2) : id(1), targetAppId: provider ? id(1) : id(2),
              status: 'pending', version: 1,
              purpose: 'sync', createdAt: '2026-01-01T00:00:00Z', previewToken: token, ciphertext: 'private SQL',
              items: [{ operationId: id(5), method: 'GET', path: '/internal/api/v1/items', documentVersion: 1,
                status: 'pending', callerAppIds: [id(7)] }] };
            if (name === 'app_api_requests') return { data: ['inbox','list'].includes(args.p_action) ? { items: [row], nextCursor: id(6) } : row };
            return { data: { operationId: id(5), state: 'active', bound: true, granted: true, bindingVersion: 1,
              routeId: id(8), routeVersion: 3, enabled: true, callerAppIds: [id(2),id(7)], ciphertext: 'private SQL',
              desiredGeneration: 1, appliedGeneration: 1, preparationState: 'ready' } };
          } };
        },
      };
      return { ...makeStageOneManagementRepo(deps), ...makeCatalogRepo(deps), ...makeCatalogAccessRepo(deps) };
    },
  });
  const request = (path: string, method = 'GET', body?: unknown, auth = 'owner', key = 'key') => app.request(api + path, {
    method, headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json', 'idempotency-key': key },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { calls, request, privileged: () => privileged };
}
