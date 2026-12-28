import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { createGuard } from '../../../../examples/internal-api/guard.mjs';
import { APP_INTERNAL_JWT_HEADER, APP_INTERNAL_JWT_ISSUER } from '../../src/lib/app-api/runtime-types.js';

async function signingIdentity() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const keyId = 'v2-' + randomUUID();
  const key = { ...await exportJWK(publicKey), kid: keyId, alg: 'RS256', use: 'sig' };
  const provider = { keyId, thumbprint: await calculateJwkThumbprint(key), jwks: { keys: [key] } };
  return { privateKey, provider };
}

// Executable signer contract. The two gateways must not exchange credentials.
test('v2 guard binds the signed identity, deployment and literal route to one gateway key', async () => {
  const [first, second] = await Promise.all([signingIdentity(), signingIdentity()]);
  const identity = {
    callerAppId: '00000000-0000-4000-8000-000000000001',
    callerAppEnvironmentId: '00000000-0000-4000-8000-000000000002',
    callerReservationId: '00000000-0000-4000-8000-000000000003',
    targetAppId: '00000000-0000-4000-8000-000000000004',
    targetAppEnvironmentId: '00000000-0000-4000-8000-000000000005',
    gatewayEnvironmentId: '00000000-0000-4000-8000-000000000006',
  };
  const other = '00000000-0000-4000-8000-000000000007';
  const guard = createGuard({
    TEAMCLU_INTERNAL_API_VERSION: '2',
    TEAMCLU_INTERNAL_API_ATTEMPT_ID: randomUUID(),
    TEAMCLU_INTERNAL_API_APP_ID: identity.targetAppId,
    TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID: identity.targetAppEnvironmentId,
    TEAMCLU_INTERNAL_API_ISSUER: APP_INTERNAL_JWT_ISSUER,
    TEAMCLU_INTERNAL_API_DEPLOY_REVISION: 'a'.repeat(40),
    TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify({
      [identity.gatewayEnvironmentId]: { provider: first.provider }, [other]: { provider: second.provider },
    }),
  });
  const path = '/internal/api/v1/items';
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    ...identity, method: 'GET', path, ver: 2, iss: 'teamclu-app-internal-kong',
    aud: identity.targetAppEnvironmentId, iat, exp: iat + 60,
  };
  function sign(changes = {}, signer = first, kid = signer.provider.keyId) {
    return new SignJWT({ ...claims, jti: randomUUID(), ...changes })
      .setProtectedHeader({ alg: 'RS256', kid }).sign(signer.privateKey);
  }
  function check(token?: string, method = 'GET', url = path) {
    return guard({ method, url, headers: {
      [APP_INTERNAL_JWT_HEADER.toLowerCase()]: token, 'x-consumer-username': other,
      'x-teamclu-caller-app': other, 'x-teamclu-gateway-environment-id': other,
    } }, 'GET', path);
  }
  const token = await sign();
  assert.deepEqual(check(token), identity);
  assert.deepEqual(check(await sign({ consumername: identity.callerReservationId })), identity);
  const secondCaller = {gatewayEnvironmentId: other, callerReservationId: '00000000-0000-4000-8000-000000000008'};
  assert.deepEqual(check(await sign(secondCaller, second)), { ...identity, ...secondCaller });
  assert.deepEqual(check(undefined), { status: 401 });
  for (const changes of [
    { ver: undefined }, { ver: 1 }, { ver: '2' }, { aud: identity.targetAppId }, { aud: [claims.aud] },
    { targetAppId: other }, { targetAppEnvironmentId: other }, { iss: 'login' }, { gatewayEnvironmentId: other },
    { consumername: identity.callerAppId }, { callerAppId: [identity.callerAppId] }, { callerReservationId: 'bad' },
    { jti: '' }, { jti: 'not-a-uuid' }, { iat: iat - 60, exp: iat }, { exp: iat + 61 }, { nbf: iat + 50 },
    { method: 'POST' }, { path: path + '/' },
    ...Object.keys(identity).map(name => ({ [name]: undefined })),
  ]) assert.deepEqual(check(await sign(changes)), { status: 401 }, Object.keys(changes).join(','));
  assert.deepEqual(check(await sign({}, second, first.provider.keyId)), { status: 401 });
  assert.deepEqual(check(await sign({}, first, identity.targetAppId + '-v1')), { status: 401 });
  assert.deepEqual(check(token, 'POST'), { status: 404 });
  for (const url of [path + '/', path + '?x', path + '%2F', path + '/../items'])
    assert.deepEqual(check(token, 'GET', url), { status: 404 });
});
