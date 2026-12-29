import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import * as jose from 'jose';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createInternalGuard } from '../../../examples/app-internal-jwt/node/guard.mjs';
import { originJwks, signOriginToken, type OriginAuthConfig } from '../src/lib/apps-origin-auth.js';

const now = new Date('2027-01-01T00:00:00Z');
const seconds = now.getTime() / 1000;
const target = { appId: '11111111-2222-4333-8444-555555555555', slug: 'app-b' };
const caller = '76af539e-5341-4e96-bda7-6c8dacf2b092';
const issuer = 'urn:teamclu:app-internal:test';
const origin: OriginAuthConfig = { activeKey: { version: 'v1', masterKey: Buffer.alloc(32, 42) }, routeDomain: 'origins.test' };
let pair: Awaited<ReturnType<typeof generateKeyPair>>;
let publicJwk: Awaited<ReturnType<typeof exportJWK>>;
let guard: ReturnType<typeof createInternalGuard>;
before(async () => {
  pair = await generateKeyPair('RS256');
  publicJwk = { ...await exportJWK(pair.publicKey), alg: 'RS256', use: 'sig', kid: 'b-v1' };
  guard = createInternalGuard({ issuer, targetAppId: target.appId, jwks: { keys: [publicJwk] } }, jose);
});
async function internalToken(overrides: Record<string, unknown> = {}, key?: Awaited<ReturnType<typeof generateKeyPair>>['privateKey']) {
  return new SignJWT({ iss: issuer, aud: target.appId, consumername: caller, jti: 'request-1', iat: seconds, exp: seconds + 60, ...overrides })
    .setProtectedHeader({ alg: 'RS256', kid: 'b-v1', typ: 'JWT' }).sign(key ?? pair.privateKey);
}
function headers(token: string) { return new Headers({ 'X-TeamClu-Origin-Token': token }); }

test('App guard returns only verified caller and target, never a user-login identity', async () => {
  assert.deepEqual(await guard(headers(await internalToken({ sub: 'not-a-user', email: 'not-a-user@example.test' })), now), { callerAppId: caller, targetAppId: target.appId });
});

test('internal RS256 tolerates one iat tick without extending expiry', async () => {
  const token = await internalToken({ iat: seconds + 1, exp: seconds + 61 });
  assert.deepEqual(await guard(headers(token), now), { callerAppId: caller, targetAppId: target.appId });
  await assert.rejects(guard(headers(token), new Date((seconds + 61) * 1000)), /Unauthorized/);
});

test('copied valid HS256 source credential does not authorize an internal handler', async () => {
  const token = await signOriginToken(origin, target, 'app-b.origins.test', now);
  await assert.rejects(guard(new Headers({ 'X-Teamclu-Origin-Authorization': `Bearer ${token}` }), now));
  await assert.rejects(guard(headers(token), now));
  await assert.rejects(guard(headers('forged'), now));
});
for (const [name, claims] of [
  ['wrong issuer', { iss: 'other-issuer' }], ['wrong target', { aud: caller }],
  ['multiple audiences', { aud: [target.appId, caller] }], ['malformed caller', { consumername: 'other-caller' }],
  ['missing caller', { consumername: undefined }], ['expired', { exp: seconds }],
  ['future issued-at beyond one tick', { iat: seconds + 2, exp: seconds + 62 }],
  ['zero lifetime ahead', { iat: seconds + 1, exp: seconds + 1 }],
  ['future issued-at with active nbf fence', { iat: seconds + 1, nbf: seconds + 1 }], ['future not-before', { nbf: seconds + 1 }],
  ['lifetime over 60 seconds', { exp: seconds + 61 }], ['missing expiry', { exp: undefined }],
  ['missing issued-at', { iat: undefined }], ['missing request id', { jti: undefined }],
  ['empty request id', { jti: '' }], ['zero lifetime', { exp: seconds, iat: seconds }],
] as const) test(`App guard rejects ${name}`, async () => { await assert.rejects(guard(headers(await internalToken(claims)), now)); });

test('App guard rejects a signature from another target key', async () => {
  const other = await generateKeyPair('RS256');
  await assert.rejects(guard(headers(await internalToken({}, other.privateKey)), now));
});

test('App guard rejects Bearer prefix and combined duplicate token headers', async () => {
  const token = await internalToken();
  await assert.rejects(guard(headers(`Bearer ${token}`), now));
  const duplicate = headers(token); duplicate.append('x-teamclu-origin-token', token);
  await assert.rejects(guard(duplicate, now));
});

test('App public-key configuration rejects symmetric secret JWKS and private RSA material', () => {
  const base = { issuer, targetAppId: target.appId };
  assert.throws(() => createInternalGuard({ ...base, jwks: originJwks(origin, target.appId) }, jose));
  assert.throws(() => createInternalGuard({ ...base, jwks: { keys: [{ ...publicJwk, d: 'private' }] } }, jose));
});

// These cases protect the actual provider write/readback boundary. Entry
// acceptance itself is a named local model; no live FC claims follow from it.
import { providerFixture, verifyEntryModel } from './fixtures/app-api-jwt-provider.js';
import { proxyToApp } from '../src/lib/apps-vanity.js';

test('existing public proxy still signs a usable HS256 credential for current private trigger', async () => {
  const fixture = providerFixture(origin, target);
  await fixture.ops.ensurePrivateOrigin('tc-app-b', target);
  assert.deepEqual(fixture.config.methods.slice().sort(), ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
  const response = await proxyToApp(new Request('https://public.example/'), fixture.endpoint, (async (_url, init) => {
    const received = new Headers(init.headers);
    // proxy clock is real; entry model uses the same real clock here.
    const claims = await verifyEntryModel(fixture.config, received, 'GET', new Date());
    assert.equal(claims.appId, target.appId);
    assert.equal(received.get('x-teamclu-user-id'), null);
    return new Response('ok');
  }) as typeof fetch, null, { target, config: origin, verifiedPrivateRegion: 'cn-shenzhen' });
  assert.equal(response.status, 200);
});

test('RS256-only request to unchanged current JWT-only entry is rejected by its configured lookup', async () => {
  const fixture = providerFixture(origin, target);
  await fixture.ops.ensurePrivateOrigin('tc-app-b', target);
  await assert.rejects(verifyEntryModel(fixture.config, headers(await internalToken()), 'GET', now), /Missing entry credential/);
  await assert.rejects(verifyEntryModel(fixture.config, new Headers({ 'X-Teamclu-Origin-Authorization': `Bearer ${await internalToken()}` }), 'GET', now), /Unknown entry key/);
});

test('copied source token may pass source entry but cannot supply internal caller', async () => {
  const fixture = providerFixture(origin, target);
  await fixture.ops.ensurePrivateOrigin('tc-app-b', target);
  const copied = await signOriginToken(origin, target, 'app-b.origins.test', now);
  const received = new Headers({ 'X-Teamclu-Origin-Authorization': `Bearer ${copied}`, 'X-Teamclu-User-Id': caller });
  assert.equal((await verifyEntryModel(fixture.config, received, 'POST', now)).appId, target.appId);
  await assert.rejects(guard(received, now));
});

test('controlled same-entry mixed JWKS verifies JOSE but does not fix alternate header lookup or provider drift', async () => {
  const fixture = providerFixture(origin, target);
  await fixture.ops.ensurePrivateOrigin('tc-app-b', target);
  fixture.config.authConfig.JWKS.keys.push(publicJwk);
  const internal = await internalToken();
  assert.equal((await verifyEntryModel(fixture.config, new Headers({ 'X-Teamclu-Origin-Authorization': `Bearer ${internal}` }), 'GET', now)).consumername, caller);
  await assert.rejects(verifyEntryModel(fixture.config, headers(internal), 'GET', now), /Missing entry credential/);
  await assert.rejects(fixture.ops.readPrivateOrigin('tc-app-b', target), /authConfig.JWKS/);
});

test('controlled separate RSA-only entry model preserves original entry and App guard checks claims', async () => {
  const fixture = providerFixture(origin, target);
  await fixture.ops.ensurePrivateOrigin('tc-app-b', target);
  const separate = structuredClone(fixture.config);
  separate.authConfig = { JWKS: { keys: [publicJwk] }, TokenLookup: 'header:X-TeamClu-Origin-Token:', ClaimPassBy: 'header:jti:X-TeamClu-Internal-Request-Id' };
  const received = headers(await internalToken());
  assert.equal((await verifyEntryModel(separate, received, 'POST', now)).consumername, caller);
  assert.deepEqual(await guard(received, now), { callerAppId: caller, targetAppId: target.appId });
  const hs = await signOriginToken(origin, target, 'app-b.origins.test', now);
  await assert.rejects(verifyEntryModel(separate, headers(hs), 'POST', now));
  // Original configuration still reads as protected. A replacement would drift.
  assert.equal(await fixture.ops.readPrivateOrigin('tc-app-b', target), fixture.endpoint);
  fixture.config = separate;
  await assert.rejects(fixture.ops.readPrivateOrigin('tc-app-b', target), /authConfig.TokenLookup/);
});

for (const kind of ['trigger', 'domain'] as const) test(`current origin audit rejects unapproved separate ${kind} without relaxing protection`, async () => {
  const fixture = providerFixture(origin, target);
  if (kind === 'trigger') fixture.extraTriggers = [{ triggerType: 'http', triggerName: 'internal-rs256' }];
  else fixture.extraDomains = [{ domainName: 'internal.example.test', routeConfig: { routes: [{ functionName: 'tc-app-b', path: '/internal/api/v1/*' }] } }];
  await assert.rejects(fixture.ops.ensurePrivateOrigin('tc-app-b', target), kind === 'trigger' ? /extraHttpTriggers/ : /customDomainAliases/);
  assert.equal(fixture.config.authType, 'jwt');
  assert.equal(fixture.config.disableURLInternet, true);
});

test('new authorized caller UUID needs no provider App redeploy or mirrored ACL', async () => {
  const anotherCaller = '22222222-3333-4444-8555-666666666666';
  assert.deepEqual(await guard(headers(await internalToken({ consumername: anotherCaller })), now), { callerAppId: anotherCaller, targetAppId: target.appId });
});
