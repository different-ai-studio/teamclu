import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthError, createTokenVerifier, resourceMetadata } from '../src/auth.mjs';

const config = {
  issuer: 'https://auth.example.test/orgs/ops',
  resource: 'https://mcp.example.test',
  jwksUri: 'https://auth.example.test/.well-known/jwks',
  corpId: 'corp-a',
};

test('resource metadata identifies only the operations issuer and audience', () => {
  assert.deepEqual(resourceMetadata(config), {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: ['ops:read'],
    bearer_methods_supported: ['header'],
  });
});

test('token verification pins issuer, audience, algorithm, and WeCom identity', async () => {
  let options;
  const verify = createTokenVerifier(config, async (_token, _jwks, supplied) => {
    options = supplied;
    return { payload: { sub: 'ops/alice', aud: config.resource, wecom: 'alice', scope: 'openid ops:read' } };
  });
  assert.deepEqual(await verify('Bearer abc.def.sig'), {
    corpId: 'corp-a', userId: 'alice', subject: 'ops/alice',
    scopes: new Set(['openid', 'ops:read']),
  });
  assert.equal(options.issuer, config.issuer);
  assert.equal(options.audience, config.resource);
  assert.equal(options.maxTokenAge, '15m');
  assert.deepEqual(options.algorithms, ['RS256', 'ES256']);
  await assert.rejects(verify('Basic abc'), AuthError);
});

test('product token and unlinked Casdoor user are rejected', async () => {
  const productToken = createTokenVerifier(config, async () => {
    throw new Error('wrong issuer');
  });
  await assert.rejects(productToken('Bearer abc.def.sig'), AuthError);
  const noWecom = createTokenVerifier(config, async () => ({
    payload: { sub: 'ops/alice', scope: 'ops:read' },
  }));
  await assert.rejects(noWecom('Bearer abc.def.sig'), AuthError);
  const noScope = createTokenVerifier(config, async () => ({
    payload: { sub: 'ops/alice', aud: config.resource, wecom: 'alice', scope: 'openid' },
  }));
  await assert.rejects(noScope('Bearer abc.def.sig'), AuthError);
});

test('real signed JWT rejects wrong signature, issuer, audience, and expiry', async () => {
  const { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet, jwtVerify } = await import('jose');
  const signing = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(signing.publicKey);
  publicJwk.kid = 'ops-test';
  publicJwk.alg = 'RS256';
  const verifier = createTokenVerifier(config, jwtVerify, createLocalJWKSet({ keys: [publicJwk] }));
  const mint = async ({ issuer = config.issuer, audience = config.resource,
    expiry = '5m', key = signing.privateKey } = {}) => new SignJWT({
    wecom: 'alice', scope: 'ops:read',
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'ops-test' })
    .setIssuer(issuer).setAudience(audience).setSubject('ops/alice')
    .setIssuedAt().setExpirationTime(expiry).sign(key);
  assert.equal((await verifier(`Bearer ${await mint()}`)).userId, 'alice');
  for (const token of [
    await mint({ issuer: 'https://product.example.test' }),
    await mint({ audience: 'https://product.example.test' }),
    await mint({ audience: [config.resource, 'https://product.example.test'] }),
    await mint({ expiry: '-1m' }),
    await mint({ key: other.privateKey }),
  ]) {
    await assert.rejects(verifier(`Bearer ${token}`), AuthError);
  }
});

test('introspection rejects revoked tokens and outages on every verification', async () => {
  const withIntrospection = {
    ...config,
    introspectionUrl: 'https://auth.example.test/api/login/oauth/introspect',
    introspectionClientId: 'resource-client',
    introspectionClientSecret: 'test-secret',
  };
  const verifyJwt = async () => ({
    payload: { sub: 'ops/alice', aud: config.resource, wecom: 'alice', scope: 'ops:read' },
  });
  let active = true;
  let calls = 0;
  const verifier = createTokenVerifier(withIntrospection, verifyJwt, () => {}, async (_url, init) => {
    calls++;
    assert.equal(init.redirect, 'error');
    assert.equal(new URLSearchParams(init.body).get('token'), 'abc.def.sig');
    return { ok: true, json: async () => ({ active, aud: config.resource }) };
  });
  await verifier('Bearer abc.def.sig');
  active = false;
  await assert.rejects(verifier('Bearer abc.def.sig'), AuthError);
  assert.equal(calls, 2);
  const outage = createTokenVerifier(withIntrospection, verifyJwt, () => {}, async () => {
    throw new Error('unavailable');
  });
  await assert.rejects(outage('Bearer abc.def.sig'), AuthError);
});
