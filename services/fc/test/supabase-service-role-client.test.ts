import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServiceRoleClient } from '../src/lib/supabase.js';

// #2446: with autoRefreshToken on, auth-js starts an interval in Node that is
// never cleared, so every service-role client stayed in memory for good.
test('createServiceRoleClient starts no auth refresh timer', async () => {
  const prev = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
  process.env.SUPABASE_URL = 'http://127.0.0.1:1';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
  try {
    const client: any = createServiceRoleClient();
    await client.auth.getSession(); // waits for the client's own initialize()
    assert.equal(client.auth.autoRefreshToken, false);
    assert.equal(client.auth.autoRefreshTicker, null, 'no refresh interval may be running');
  } finally {
    if (prev.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prev.url;
    if (prev.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prev.key;
  }
});
