// services/fc/test/apns.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApnsClient, createApnsTransportPool, isDeadTokenResponse } from '../src/lib/apns.js';

function fakeJwt() { return { async get() { return 'jwt-token'; } }; }

test('sends payload with correct headers', async () => {
  const calls = [];
  const transport = async ({ method, path, headers, body }) => {
    calls.push({ method, path, headers, body });
    return { status: 200, body: '' };
  };
  const apns = createApnsClient({
    jwt: fakeJwt(),
    topic: 'com.teamclu.app',
    transport,
  });
  await apns.send('TOKEN', { aps: { alert: { title: 't', body: 'b' } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/3/device/TOKEN');
  assert.equal(calls[0].headers['apns-topic'], 'com.teamclu.app');
  assert.equal(calls[0].headers['authorization'], 'bearer jwt-token');
  assert.equal(calls[0].headers['apns-push-type'], 'alert');
});

test('returns status + reason on failure', async () => {
  const transport = async () => ({ status: 410, body: '{"reason":"Unregistered"}' });
  const apns = createApnsClient({ jwt: fakeJwt(), topic: 't', transport });
  const r = await apns.send('TOKEN', {});
  assert.equal(r.status, 410);
  assert.equal(r.reason, 'Unregistered');
});

test('sendLiveActivity uses the liveactivity push type, topic suffix and priority 10', async () => {
  const calls = [];
  const transport = async (req) => { calls.push(req); return { status: 200, body: '' }; };
  const apns = createApnsClient({ jwt: fakeJwt(), topic: 'com.teamclu.mobile', transport });
  const r = await apns.sendLiveActivity('ACTIVITYTOKEN', { aps: { event: 'end' } });
  assert.equal(r.status, 200);
  assert.equal(calls[0].path, '/3/device/ACTIVITYTOKEN');
  assert.equal(calls[0].headers['apns-topic'], 'com.teamclu.mobile.push-type.liveactivity');
  assert.equal(calls[0].headers['apns-push-type'], 'liveactivity');
  assert.equal(calls[0].headers['apns-priority'], '10');
  assert.equal(calls[0].headers['authorization'], 'bearer jwt-token');
});

test('a token row\'s topic and environment pick the apns-topic header and the host (#2050)', async () => {
  const hosts: string[] = [];
  const calls: any[] = [];
  const transportFor = createApnsTransportPool({
    defaultEnvironment: 'production',
    makeTransport: (host: string) => {
      hosts.push(host);
      return async (req: any) => { calls.push({ host, req }); return { status: 200, body: '' }; };
    },
  });
  const apns = createApnsClient({ jwt: fakeJwt(), topic: 'com.teamclu.mobile', transportFor });
  await apns.send('T1', {}, { topic: 'com.teamclu', environment: 'sandbox' });
  await apns.send('T2', {});
  await apns.send('T3', {}, { topic: null, environment: 'sandbox' });
  await apns.sendLiveActivity('T4', {}, { topic: 'com.teamclu.mobile', environment: 'sandbox' });
  assert.deepEqual(calls.map((c) => c.host), [
    'api.sandbox.push.apple.com', 'api.push.apple.com', 'api.sandbox.push.apple.com', 'api.sandbox.push.apple.com',
  ]);
  assert.equal(calls[0].req.headers['apns-topic'], 'com.teamclu');
  assert.equal(calls[1].req.headers['apns-topic'], 'com.teamclu.mobile');
  assert.equal(calls[2].req.headers['apns-topic'], 'com.teamclu.mobile');
  assert.equal(calls[3].req.headers['apns-topic'], 'com.teamclu.mobile.push-type.liveactivity');
  // One transport per host, created lazily.
  assert.deepEqual(hosts, ['api.sandbox.push.apple.com', 'api.push.apple.com']);
});

test('isDeadTokenResponse: token-gone reasons only', () => {
  assert.equal(isDeadTokenResponse({ status: 410, reason: 'Unregistered' }), true);
  assert.equal(isDeadTokenResponse({ status: 400, reason: 'BadDeviceToken' }), true);
  assert.equal(isDeadTokenResponse({ status: 400, reason: 'DeviceTokenNotForTopic' }), true);
  assert.equal(isDeadTokenResponse({ status: 403, reason: 'BadEnvironmentKeyInToken' }), false);
  assert.equal(isDeadTokenResponse({ status: 403, reason: 'InvalidProviderToken' }), false);
  assert.equal(isDeadTokenResponse({ status: 500, reason: null }), false);
});
