import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { jwtVerify } from 'jose';
import { createApp } from '../../src/app.js';
import { APP_COOKIE, mintAppSession } from '../../src/lib/apps-auth-session.js';
import { originJwks, readAppsOriginAuthConfig } from '../../src/lib/apps-origin-auth.js';

const id = '18e4ecad-6189-495b-a873-7fe09179a5f5';
const environmentId = '18e4ecad-6189-495b-a873-7fe09179a5f6';
const customDomain = 'shop.example.org';
const appCode = 'a-k7m2q9vx4n8p';
const hosts = [appCode + '.apps.example.com', 'website-18e4ecad.apps.example.com', customDomain];
const origin = 'website-18e4ecad.origins.test';

async function fixture(t: TestContext, login: boolean) {
  const previous = process.env;
  process.env = {
    ...previous, APPS_PUBLIC_DOMAIN: 'apps.example.com', LOGIN_DOMAIN: 'login.example.com',
    APPS_AUTH_SESSION_SECRET: 'fixture-session-secret-at-least-32-characters',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    APPS_FC_ORIGIN_MODE: '', APPS_FC_ROUTE_DOMAIN: 'origins.test',
    APPS_FC_ORIGIN_KEYRING: JSON.stringify({ active: { version: 'v1', key: Buffer.alloc(32, 42).toString('base64url') } }),
  };
  t.after(() => { process.env = previous; });
  const sent: Headers[] = [];
  let reserved: boolean | null = true;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'db.invalid' && url.pathname.endsWith('/rpc/app_api_origin_namespace_reserved')) {
      assert.deepEqual(JSON.parse(String(init?.body)), { p_app_id: id, p_app_environment_id: environmentId });
      return Response.json(reserved);
    }
    sent.push(new Headers(init?.headers));
    return new Response('page', { headers: { 'x-teamclu-origin-key': 'sensitive', 'x-teamclu-internal-denial': 'forged' } });
  });
  const app = createApp({
    createRepository: () => ({}), createAuthRepository: () => ({}),
    lookupVanityApp: async host => hosts.includes(host) ? {
      id, environmentId, initialEnvironmentId: environmentId, usesAppCodeDomain: true, appCode, slug: 'website', teamId: null, orgId: null, fcStatus: 'live', fcEndpoint: 'https://' + origin,
      authMode: login ? 'platform' : 'none', authScope: 'all', authAudience: 'any', authRules: null,
      customDomain, customDomainVerifiedAt: '2026-12-01',
    } : null,
  });
  const cookie = login ? APP_COOKIE + '=' + (await mintAppSession({ sub: 'visitor', email: 'visitor@example.com', appId: id })).token : '';
  return {
    sent, setReserved(value: boolean) { reserved = value; }, offline() { reserved = null; },
    read(host: string, path: string, headers: Record<string, string> = {}) {
      return app.request('https://' + host + path, { headers: { host, 'x-forwarded-proto': 'https', cookie, ...headers } });
    },
  };
}

for (const login of [false, true]) {
  test(`reserved App rejects internal routes before FC on all public hosts (login=${login})`, async t => {
    const { sent, read, offline } = await fixture(t, login);
    for (const host of hosts) {
      if (login) {
        const denied = await read(host, '/internal/api/v1/items', { cookie: '' });
        assert.equal(denied.status, 404);
        assert.equal(denied.headers.get('location'), null);
        assert.equal(sent.length, 0);
      }
      for (const path of [
        '/internal/api/v2/items', '/internal/api', '/internal/api/', '/internal/api/health',
        '/internal/api/orders', '/internal/api/..%2Foutside', '/internal%252fapi/orders', '//internal//api/v2/items',
        '/other%2f..%2finternal%5capi/orders', '/internal/api/v1/items?public=true', '/internal/api/v1', '/internal/api/v1/teamclu-readiness',
        '/%69nternal%252fapi/v1/items', '//internal//api/v1/items', '/INTERNAL%5Capi/v1/items',
        '/public%2f..%2finternal/api/v1/items', '/internal;jsessionid=x/api/v1/items',
        '/internal/api%3Bparam=1/v1/items', '/internal/api/v1;param=1/items', '/;param=1/internal/api/v1/items',
        '/internal;key=x%2Fextra/api/v1/items', '/internal;key=x%5Cextra/api/v1/items',
        '/internal%3Bkey=x%2Fextra/api/v1/items', '/internal%3Bkey=x%252Fextra/api/v1/items', '/internal%253Bkey=x%25252Fextra/api/v1/items',
      ]) {
        const response = await read(host, path);
        assert.equal(sent.length, 0, path);
        assert.equal(response.status, 404, path);
        if (path === '/internal/api/health') {
          assert.equal(response.headers.get('x-teamclu-internal-denial'),
            'b42cbdfd7e98a96d7dcbb88f548718c2bee88ac2a916a8cc2caf5b312085db8c');
        }
      }
    }
    if (!login) {
      assert.equal((await read(customDomain, '/catalog;key=x%2Fextra/api/v1/items')).status, 200);
      assert.equal(sent.length, 1);
      sent.pop();
    }
    offline();
    assert.equal((await read(customDomain, '/internal/api/v1/items')).status, 503);
    assert.equal(sent.length, 0);
  });

  test(`public pages strip APIG identity and preserve business headers and HS256 (login=${login})`, async t => {
    const { sent, read } = await fixture(t, login);
    if (login) {
      const redirect = await read(customDomain, '/page', { cookie: '' });
      assert.equal(redirect.status, 302);
      assert.equal(new URL(redirect.headers.get('location')!).hostname, 'login.example.com');
      assert.equal(sent.length, 0);
    }
    const key = originJwks(readAppsOriginAuthConfig(process.env), id).keys[0].k;
    for (const host of hosts) {
      const response = await read(host, '/page?next=/internal/api/v1/items', {
        'X-TeamClu-Origin-Key': 'forged', 'x-mse-consumer': 'forged', authorization: 'Bearer business', 'x-api-key': 'business',
      });
      assert.equal(response.status, 200);
      const headers = sent.pop()!;
      assert.equal(headers.get('x-mse-consumer'), null);
      assert.equal(headers.get('x-teamclu-origin-key'), null);
      assert.equal(response.headers.get('x-teamclu-origin-key'), null);
      assert.equal(response.headers.get('x-teamclu-internal-denial'), null);
      assert.equal(headers.get('authorization'), 'Bearer business');
      assert.equal(headers.get('x-api-key'), 'business');
      assert.equal(headers.get('x-teamclu-user-id'), login ? 'visitor' : null);
      const token = headers.get('x-teamclu-origin-authorization')!.slice(7);
      const { payload } = await jwtVerify(token, Buffer.from(key, 'base64url'), { algorithms: ['HS256'] });
      assert.equal(payload.appId, id);
      assert.equal(payload.originHost, origin);
    }
  });
}

test('first registration blocks public access before login even with zero grants, leaving neighboring paths alone', async t => {
  const { read, sent, setReserved, offline } = await fixture(t, true);
  setReserved(false);
  const path = '/internal/api/orders';
  assert.equal((await read(customDomain, path, { 'x-teamclu-origin-key': 'forged' })).status, 200);
  assert.equal(sent.pop()!.has('x-teamclu-origin-key'), false);
  setReserved(true);
  for (const cookie of ['', 'invalid']) {
    const result = await read(customDomain, path, { cookie, accept: 'text/html', 'x-forwarded-proto': 'http' });
    assert.equal(result.status, 404);
    assert.equal(result.headers.has('location'), false);
  }
  assert.equal(sent.length, 0);
  offline();
  assert.equal((await read(customDomain, path, { cookie: '' })).status, 503);
  assert.equal((await read(customDomain, '/internal/apix/orders')).status, 200);
  assert.equal((await read(customDomain, '/internal/api-public', { cookie: '' })).status, 302);
});
