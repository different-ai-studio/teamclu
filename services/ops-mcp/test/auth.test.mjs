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
    return { payload: { sub: 'ops/alice', wecom: 'alice', scope: 'openid ops:read' } };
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
    payload: { sub: 'ops/alice', wecom: 'alice', scope: 'openid' },
  }));
  await assert.rejects(noScope('Bearer abc.def.sig'), AuthError);
});
