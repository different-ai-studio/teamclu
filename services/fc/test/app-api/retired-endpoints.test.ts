import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from '../../src/app.js';

test('Cloud API ignores stale publisher wiring and exposes no worker or QA endpoints', async () => {
  const deps = {
    createRepository: () => ({}),
    createAuthRepository: () => ({}),
    stageOnePublisher: { acceptsBearer: () => false, execute: async () => ({ status: 403, body: {} }) },
  };
  const app = createApp(deps);
  const base = '/internal/app-api/stage-one';
  for (const operation of ['claim', 'snapshot', 'prepare', 'renew', 'finish', 'deployment-receipt-handoff/target-origin-token']) {
    assert.equal((await app.request(`${base}/${operation}`, { method: 'POST' })).status, 404, operation);
  }
  assert.equal((await app.request(`${base}/deployment-receipt-handoff`)).status, 404);
});

test('Cloud API startup creates only the main HTTP listener', async () => {
  const server = await readFile(new URL('../../src/server.ts', import.meta.url), 'utf8');
  assert.equal(server.match(/\bserve\s*\(/g)?.length, 1);
});
