import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createProviderReadiness } from '../../src/lib/app-api/provider-readiness.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { ORIGIN_CONFIG } from '../fixtures/apps-origin-auth/config.js';

const environmentId = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const appId = '2599f935-4f70-4090-9a2a-71fa42362699';
const teamId = '00000000-0000-4000-8000-000000000003';
const attemptId = '00000000-0000-4000-8000-000000000004';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const keyId = appId + '-v1';
const { thumbprint } = validatePublicKeyMetadata({ environmentId, appId, teamId, revision: 1, keyId, publicKeyPem });
const candidate = {
  appId, teamId, revision: 1, publicKeyPem, keyId, attemptId, version: 3, guardStatus: 'unverified',
  fcEndpoint: 'https://qa.cn-hangzhou-vpc.fcapp.run', functionName: 'a-123456789abc', appCode: 'a-123456789abc',
  fcRegion: 'cn-hangzhou', functionNamingMode: 'app_code', slug: 'qa', infraProfile: null, appRevision: 'b'.repeat(40),
};

function harness(patch = {}, mode = 'ok') {
  const calls: any[] = [];
  const probes: { url: string; headers: Headers; redirect?: string }[] = [];
  const challenges: string[] = [];
  let previousProof: string | undefined;
  let now = 0;
  let row = { ...candidate, ...patch };
  const run = createProviderReadiness({ environmentId, appAllowlist: new Set([appId]), teamAllowlist: new Set([teamId]) },
    async (name, args) => {
      if (name === 'app_api_readiness_candidates') {
        assert.deepEqual(args, { p_environment_id: environmentId, p_app_allowlist: [appId], p_team_allowlist: [teamId] });
        return [row];
      }
      assert.equal(name, 'app_api_confirm_provider_ready');
      calls.push(args);
      return false;
    },
    async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const challenge = body.challenge;
      challenges.push(challenge);
      if (mode === 'late' && challenges.length === 1) return new Response(null, { status: 503 });
      const message = ['teamclu-kong-proof-v1', body.environmentId, body.targetAppId, challenge].join('\n');
      const signature = sign('sha256', Buffer.from(message), privateKey).toString('base64url');
      if (mode === 'replay') previousProof ??= signature;
      return Response.json({ signature: previousProof ?? signature });
    }, {
      now: () => now,
      originConfig: () => ORIGIN_CONFIG,
      verifyOrigin: async () => { if (mode === 'drift') throw Error('drift'); },
      fetchOrigin: async (url, init) => {
        const headers = new Headers(init?.headers);
        probes.push({ url: String(url), headers, redirect: init?.redirect });
        const nonce = headers.get('X-TeamClu-Readiness-Nonce');
        return Response.json({ appId, nonce, revision: mode === 'stale' ? 'stale' : row.appRevision, thumbprint: mode === 'wrong' ? 'x' : thumbprint },
          { status: mode === 'unguarded' ? 200 : 403 });
      },
    });
  return { calls, probes, challenges, run, advance(ms: number, patch = {}) { now += ms; row = { ...row, ...patch }; } };
}

test('two fixed negative probes with unique nonces bind a readiness result to one attempt and receipt', async () => {
  const h = harness();
  await h.run();
  assert.equal(h.probes.length, 2);
  assert.deepEqual(h.probes.map(p => p.headers.get('X-TeamClu-Origin-Token')), [null, 'invalid']);
  for (const probe of h.probes) {
    assert.equal(probe.url, candidate.fcEndpoint + '/internal/api/v1/teamclu-readiness');
    assert.equal(probe.redirect, 'error');
    assert.match(probe.headers.get('X-TeamClu-Origin-Authorization')!, /^Bearer /);
  }
  assert.equal(new Set(h.probes.map(p => p.headers.get('X-TeamClu-Readiness-Nonce'))).size, 2);
  assert.deepEqual(h.calls, [{ p_environment_id: environmentId, p_app_id: appId, p_team_id: teamId, p_key_id: keyId,
    p_revision: 1, p_thumbprint: thumbprint, p_attempt_id: attemptId, p_version: 3, p_guard_status: 'probe_passed',
    p_error_code: null, p_fc_endpoint: candidate.fcEndpoint, p_function_name: candidate.functionName, p_app_revision: candidate.appRevision }]);
});

test('missing projection backs off, recovers before deployment and verifies a new attempt immediately', async () => {
  const h = harness({ attemptId: null }, 'late');
  await h.run();
  assert.equal(h.calls[0].p_error_code, 'projection_pending');
  h.advance(1000);
  await h.run();
  assert.equal(h.challenges.length, 1);
  h.advance(1000);
  await h.run();
  assert.equal(h.calls[1].p_error_code, null);
  assert.equal(h.probes.length, 0);
  h.advance(0, { attemptId });
  await h.run();
  assert.equal(h.calls[2].p_guard_status, 'probe_passed');
});

test('a proof for the previous challenge cannot authorize a different attempt at the same revision', async () => {
  const h = harness({}, 'replay');
  await h.run();
  h.advance(10000, { attemptId: appId });
  await h.run();
  assert.notEqual(h.challenges[0], h.challenges[1]);
  assert.equal(h.calls[1].p_error_code, 'key_mismatch');
  assert.equal(h.probes.length, 2);
});

test('target and trigger verification cannot be waived, guard opt-out is specific to the current deployment', async () => {
  for (const [mode, patch, expected] of [
    ['drift', { guardStatus: 'risk_accepted' }, 'origin_unreachable'],
    ['ok', { fcEndpoint: 'https://bad.example' }, 'origin_unreachable'],
    ['stale', { guardStatus: 'risk_accepted' }, 'key_mismatch'],
    ['wrong', {}, 'key_mismatch'], ['unguarded', {}, 'guard_unverified'],
    ['unguarded', { guardStatus: 'risk_accepted' }, null],
  ] as const) {
    const h = harness(patch, mode);
    await h.run();
    assert.equal(h.calls[0].p_error_code, expected);
    if (!expected) assert.equal(h.calls[0].p_guard_status, 'risk_accepted');
    if (expected === 'origin_unreachable') assert.equal(h.probes.length, 0);
  }
});

test('out-of-scope candidates never contact Kong or FC', async () => {
  const h = harness({ teamId: appId });
  await assert.rejects(h.run());
  assert.deepEqual(h.challenges, []);
  assert.deepEqual(h.calls, []);
});
