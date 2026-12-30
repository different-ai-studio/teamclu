import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jwtVerify } from 'jose';
import { originJwks } from '../../src/lib/apps-origin-auth.js';
import { probeOriginHealth, type OriginHealthInput } from '../../src/lib/app-api/origin-health.js';

const appId = '18e4ecad-6189-495b-a873-7fe09179a5f5';
const appEnvironmentId = '18e4ecad-6189-495b-a873-7fe09179a5f6';
const endpoint = 'https://trusted.cn-hangzhou-vpc.fcapp.run';
const originKey = Buffer.alloc(32, 3).toString('base64url');
const preflight = { activeKey: { version: 'v1', masterKey: Buffer.alloc(32, 11) }, routeDomain: 'origins.test' };
const marker = { 'x-teamclu-origin-health': 'v1' };
const denial = { 'x-teamclu-internal-denial': 'b42cbdfd7e98a96d7dcbb88f548718c2bee88ac2a916a8cc2caf5b312085db8c' };
const unavailable = { status: 'unknown', failure: 'unavailable' };

function fixture(replace?: (index: number) => Response | undefined) {
  const requests: Request[] = [];
  const input: OriginHealthInput = {
    target: { appId, slug: 'shop', environmentCode: 'e-k7m2q9vx4n8p',
      functionNamingMode: 'environment_code', originEnvironmentId: appEnvironmentId },
    endpoint, region: 'cn-hangzhou', originKey, appEnvironmentId, current: async () => true,
    env: { APPS_PUBLIC_DOMAIN: 'apps.example.com' },
    async send(url, init) {
      const index = requests.push(new Request(url, init)) - 1;
      return replace?.(index) ?? (index === 0 ? new Response(null, { status: 404, headers: denial })
        : index < 3 ? new Response(null, { status: 401, headers: marker })
        : Response.json({ status: 'ok' }, { headers: marker }));
    },
  };
  return { requests, input };
}

for (const before of [true, false]) {
  test('only the verified private health URL receives credentials, HS256 preflight=' + before, async () => {
    const { requests, input } = fixture();
    if (before) input.preflight = preflight;
    assert.deepEqual(await probeOriginHealth(input), { status: 'passed', failure: null });
    assert.equal(requests.length, 4);
    for (const [i, req] of requests.entries()) {
      assert.equal(req.url, (i ? endpoint : 'https://e-k7m2q9vx4n8p.apps.example.com') + '/internal/api/health');
      assert.equal(req.method, 'GET');
      assert.equal(req.redirect, 'manual');
      assert.equal(req.credentials, 'omit');
      const key = req.headers.get('x-teamclu-origin-key');
      if (i === 2) {
        assert.match(key!, /^[\w-]{43}$/);
        assert.notEqual(key, originKey);
      } else assert.equal(key, i === 3 ? originKey : null);
      const jwt = req.headers.get('x-teamclu-origin-authorization');
      if (before && i) {
        assert.ok(jwt?.startsWith('Bearer '));
        const jwk = originJwks(preflight, appId, appEnvironmentId).keys[0];
        const { payload } = await jwtVerify(jwt!.slice(7), Buffer.from(jwk.k, 'base64url'), { algorithms: ['HS256'] });
        assert.equal(payload.originHost, 'trusted.cn-hangzhou-vpc.fcapp.run');
        assert.equal(payload.appId, appId);
      } else assert.equal(jwt, null);
    }
  });
}

test('initial environment derives its public app code and signs with the original app scope', async () => {
  const { requests, input } = fixture();
  input.target = { appId, slug: 'shop', usesAppCodeDomain: true, appCode: 'a-k7m2q9vx4n8p' };
  assert.equal((await probeOriginHealth({ ...input, preflight })).status, 'passed');
  assert.equal(requests[0].url, 'https://a-k7m2q9vx4n8p.apps.example.com/internal/api/health');
  const jwt = requests[1].headers.get('x-teamclu-origin-authorization')!;
  await jwtVerify(jwt.slice(7), Buffer.from(originJwks(preflight, appId).keys[0].k, 'base64url'));
});

for (const [reason, index, failure, response] of [
  ['login redirect', 0, 'public', Response.redirect('https://login.example.com', 302)],
  ['generic 404', 0, 'public', new Response(null, { status: 404 })],
  ['another environment', 0, 'public', new Response(null, { status: 404, headers: { 'x-teamclu-internal-denial': 'another' } })],
  ['FC JWT rejection', 1, 'missing', Response.json({ Code: 'JWTTokenIsInvalid' }, { status: 401 })],
  ['gateway 401', 2, 'wrong', new Response(null, { status: 401 })],
  ['wrong key accepted', 2, 'wrong', Response.json({ status: 'ok' }, { headers: marker })],
  ['missing App marker', 3, 'positive', Response.json({ status: 'ok' })],
  ['extra fields', 3, 'positive', Response.json({ status: 'ok', extra: true }, { headers: marker })],
  ['malformed JSON', 3, 'positive', new Response('{', { headers: { ...marker, 'content-type': 'application/json' } })],
  ['wrong media type', 3, 'positive', new Response('{"status":"ok"}', { headers: marker })],
  ['oversized response', 3, 'positive', new Response(' '.repeat(8192) + '{"status":"ok"}', { headers: { ...marker, 'content-type': 'application/json' } })],
] as const) {
  test('rejects ' + reason + ' at ' + failure, async () => {
    const { requests, input } = fixture(i => i === index ? response : undefined);
    assert.deepEqual(await probeOriginHealth(input), { status: 'failed', failure });
    assert.equal(requests.length, index + 1);
  });
}

test('unsafe endpoints and mismatched environment scopes send nothing', async () => {
  const { requests, input } = fixture();
  for (const bad of ['http://trusted.cn-hangzhou-vpc.fcapp.run', endpoint + '/business', endpoint + '?next=x',
    'https://trusted.cn-beijing-vpc.fcapp.run', endpoint + '@elsewhere.test']) {
    assert.notEqual((await probeOriginHealth({ ...input, endpoint: bad })).status, 'passed');
  }
  assert.notEqual((await probeOriginHealth({ ...input, appEnvironmentId: appId })).status, 'passed');
  assert.equal(requests.length, 0);
});

test('stale claims stop before sending secrets and after reading the final response', async () => {
  for (const count of [0, 3, 4]) {
    const { requests, input } = fixture();
    input.current = async () => requests.length < count;
    assert.deepEqual(await probeOriginHealth(input), unavailable);
    assert.equal(requests.length, count);
  }
});

test('timeouts, transport failures and temporary service failures remain retryable without diagnostics', async () => {
  const { input } = fixture();
  assert.deepEqual(await probeOriginHealth({ ...input, signal: AbortSignal.abort() }), unavailable);
  assert.deepEqual(await probeOriginHealth({ ...input, send: async () => { throw Error(originKey); } }), unavailable);
  assert.deepEqual(await probeOriginHealth(fixture(() => new Response(null, { status: 503 })).input), unavailable);
});
