import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { errors } from 'oidc-provider';

const databaseUrl = process.env.OPS_MCP_TEST_OAUTH_ADAPTER_DATABASE_URL;

describe('PostgreSQL OAuth state', { skip: !databaseUrl }, () => {
  let createPostgresOAuthState: typeof import('../src/postgres-oauth-state.js').createPostgresOAuthState;
  let storage: ReturnType<typeof createPostgresOAuthState>;
  let sql: import('postgres').Sql;
  let installed = false;

  before(async () => {
    ({ createPostgresOAuthState } = await import('../src/postgres-oauth-state.js'));
    const { default: postgres } = await import('postgres');
    const url = new URL(databaseUrl!);
    assert.ok(url.pathname.endsWith('_test'), 'Use a disposable database with a name ending in _test');
    sql = postgres(databaseUrl!, { onnotice: () => {} });
    const ddl = await readFile(new URL('../sql/oauth-state.sql', import.meta.url), 'utf8');
    await sql.begin(async (transaction) => {
      // Fail if the database already has this schema so cleanup only removes our fixture.
      await transaction`create schema ops_mcp`;
      await transaction.unsafe(ddl);
    });
    installed = true;
    storage = createPostgresOAuthState(databaseUrl!);
  });

  after(async () => {
    try {
      await storage?.close();
      if (installed) await sql`drop schema ops_mcp cascade`;
    } finally {
      await sql?.end();
    }
  });

  it('rejects a mismatched login or a read-only session before serving OAuth', async () => {
    const readonly = new URL(databaseUrl!);
    readonly.searchParams.set('default_transaction_read_only', 'on');
    for (const client of [
      createPostgresOAuthState(databaseUrl!, 'unexpected_fixture_login'),
      createPostgresOAuthState(readonly.href),
    ]) {
      try {
        await assert.rejects(client.checkReady(), { message: 'OAuth state database permissions are incomplete' });
      } finally {
        await client.close();
      }
    }
  });

  it('finds records after closing and reopening storage', async () => {
    await storage.checkReady();
    const first = createPostgresOAuthState(databaseUrl!);
    try {
      await first.adapter('Interaction').upsert('interaction', { uid: 'uid-1' }, 60);
      await first.adapter('DeviceCode').upsert('device', { userCode: 'CODE-1' }, 60);
    } finally {
      await first.close();
    }

    assert.deepEqual(await storage.adapter('Interaction').find('interaction'), { uid: 'uid-1' });
    assert.deepEqual(await storage.adapter('Interaction').findByUid('uid-1'), { uid: 'uid-1' });
    assert.deepEqual(await storage.adapter('DeviceCode').findByUserCode('CODE-1'), { userCode: 'CODE-1' });
    assert.equal(await storage.adapter('Session').findByUid('uid-1'), undefined);
    assert.equal(await storage.adapter('Session').findByUserCode('CODE-1'), undefined);
    const [stored] = await sql`select id_hash from ops_mcp.oauth_records where model = 'Interaction'`;
    assert.equal(stored.id_hash, createHash('sha256').update('interaction').digest('hex'));
  });

  it('keeps bearer identifiers out of stored OAuth payloads and restores them on lookup', async () => {
    for (const model of ['AccessToken', 'AuthorizationCode', 'RefreshToken']) {
      const fixtureId = `opaque-test-${model}`;
      const payload = { jti: fixtureId, grantId: 'bearer-grant' };
      const adapter = storage.adapter(model);
      await adapter.upsert(fixtureId, payload, 60);
      const [row] = await sql`
        select id_hash, payload::text as payload from ops_mcp.oauth_records where model = ${model}
      `;
      assert.equal(row.id_hash, createHash('sha256').update(fixtureId).digest('hex'));
      assert.equal(row.payload.includes(fixtureId), false);
      assert.deepEqual(await adapter.find(fixtureId), payload);
      await adapter.consume(fixtureId);
      const consumed = await adapter.find(fixtureId);
      assert.ok(consumed && Number.isInteger(consumed.consumed));
      assert.equal(consumed.jti, fixtureId);
      await assert.rejects(adapter.consume(fixtureId), errors.InvalidGrant);
    }
  });

  it('hides expired records on every lookup and removes them on a write', async () => {
    const adapter = storage.adapter('Expiring');
    await adapter.upsert('expired', { uid: 'expired-uid', userCode: 'EXPIRED' }, -1);
    assert.equal(await adapter.find('expired'), undefined);
    assert.equal(await adapter.findByUid('expired-uid'), undefined);
    assert.equal(await adapter.findByUserCode('EXPIRED'), undefined);
    await assert.rejects(adapter.consume('expired'), errors.InvalidGrant);
    await adapter.upsert('live', {}, 60);
    const [remaining] = await sql`select count(*)::int as count from ops_mcp.oauth_records where model = 'Expiring'`;
    assert.equal(remaining.count, 1);
  });

  it('consumes an authorization code only once across concurrent workers', async () => {
    const adapter = storage.adapter('AuthorizationCode');
    await adapter.upsert('authz-code', { grantId: 'grant-1' }, 60);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => adapter.consume('authz-code')));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    for (const result of results) {
      if (result.status === 'rejected') assert.ok(result.reason instanceof errors.InvalidGrant);
    }
    const payload = await adapter.find('authz-code');
    assert.ok(payload && Number.isInteger(payload.consumed));
    await assert.rejects(adapter.consume('missing-code'), errors.InvalidGrant);
    await adapter.destroy('authz-code');
    assert.equal(await adapter.find('authz-code'), undefined);
  });

  it('revokes records only within the model and grant', async () => {
    const accessTokens = storage.adapter('AccessToken');
    const refreshTokens = storage.adapter('RefreshToken');
    await accessTokens.upsert('access-1', { grantId: 'revoked' }, 60);
    await accessTokens.upsert('access-2', { grantId: 'active' }, 60);
    await refreshTokens.upsert('refresh-1', { grantId: 'revoked' }, 60);

    await accessTokens.revokeByGrantId('revoked');
    assert.equal(await accessTokens.find('access-1'), undefined);
    assert.deepEqual(await accessTokens.find('access-2'), { grantId: 'active' });
    assert.deepEqual(await refreshTokens.find('refresh-1'), { grantId: 'revoked' });
  });

  it('binds WeCom callback state to its UID and accepts it only once', async () => {
    assert.equal(await storage.issueWeComState('callback-state', 'expected-uid'), true);
    assert.equal(await storage.issueWeComState('callback-state', 'wrong-uid'), false);
    assert.equal(await storage.consumeWeComState('callback-state', 'wrong-uid'), false);
    const [stored] = await sql`
      select state_hash, extract(epoch from (expires_at - now()))::int as ttl
      from ops_mcp.oauth_wecom_states
    `;
    assert.equal(stored.state_hash, createHash('sha256').update('callback-state').digest('hex'));
    assert.ok(stored.ttl >= 295 && stored.ttl <= 300);

    const otherWorker = createPostgresOAuthState(databaseUrl!);
    try {
      const results = await Promise.all([
        otherWorker.consumeWeComState('callback-state', 'expected-uid'),
        storage.consumeWeComState('callback-state', 'expected-uid'),
      ]);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(await storage.consumeWeComState('callback-state', 'expected-uid'), false);
    } finally {
      await otherWorker.close();
    }
  });

  it('rejects expired WeCom callback state and frees its slot', async () => {
    assert.equal(await storage.issueWeComState('expired-state', 'uid'), true);
    await sql`update ops_mcp.oauth_wecom_states set expires_at = now() - interval '1 second'`;
    assert.equal(await storage.consumeWeComState('expired-state', 'uid'), false);
    assert.equal(await storage.issueWeComState('new-state', 'uid'), true);
    assert.equal(await storage.consumeWeComState('new-state', 'uid'), true);
    const [remaining] = await sql`select count(*)::int as count from ops_mcp.oauth_wecom_states`;
    assert.equal(remaining.count, 0);
  });

  it('enforces the OAuth record capacity under concurrent writers while allowing updates', async () => {
    await sql`truncate ops_mcp.oauth_records`;
    await sql`
      insert into ops_mcp.oauth_records (model, id_hash, payload, expires_at)
      select 'Full', lpad(n::text, 64, '0'), '{}'::jsonb, now() + interval '1 minute'
      from generate_series(1, 4095) as n
    `;
    const adapter = storage.adapter('Capped');
    const ids = ['candidate-1', 'candidate-2'];
    const results = await Promise.allSettled(ids.map((id) => adapter.upsert(id, {}, 60)));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const accepted = ids[results.findIndex((result) => result.status === 'fulfilled')];
    await adapter.upsert(accepted, { uid: 'updated' }, 60);
    assert.deepEqual(await adapter.find(accepted), { uid: 'updated' });
    await assert.rejects(adapter.upsert('over-capacity', {}, 60), /capacity reached/);
  });

  it('enforces the WeCom callback capacity under concurrent writers', async () => {
    await sql`
      insert into ops_mcp.oauth_wecom_states (state_hash, uid, expires_at)
      select lpad(n::text, 64, '0'), 'uid', now() + interval '1 minute'
      from generate_series(1, 255) as n
    `;
    const results = await Promise.all([
      storage.issueWeComState('candidate-1', 'uid'),
      storage.issueWeComState('candidate-2', 'uid'),
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await storage.issueWeComState('over-capacity', 'uid'), false);
  });

  it('redacts database URL and driver details on configuration and connection errors', async () => {
    assert.throws(() => createPostgresOAuthState('not-a-url-sensitive-marker'), {
      message: 'OAuth state database configuration is invalid',
    });
    const unavailable = createPostgresOAuthState(databaseUrl!.replace(/_test(?=\?|$)/, '_absent'));
    try {
      await assert.rejects(unavailable.checkReady(), { message: 'OAuth state database operation failed' });
    } finally {
      await unavailable.close();
    }
  });
});
