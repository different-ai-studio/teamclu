import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyKongProbeEvidence, verifyKongProxyPhase } from './kong-proxy-probe.js';

// Use a disposable Kong proxy on loopback with the same KONG_FIXTURE_USERNAME
// and KONG_FIXTURE_PASSWORD throughout. Its HTTPS upstream must verify the
// caller JWT and absence of forwarded Basic auth before returning
// { caller: '<caller UUID>', verified: true }. Run from services/fc with
// APP_API_KONG_PHASE=before node --import tsx --test test/app-api/direct-kong-proxy-live.test.ts
// Repeat with granted and revoked after the external management API PUTs
// receive direct controller ACKs and the proxy workers have converged.
const phase = process.env.APP_API_KONG_PHASE;
test('real isolated Kong proxy ' + (phase ?? '(opt-in)'), { skip: phase === undefined }, async t => {
  const statuses = await verifyKongProxyPhase(phase!, {
    origin: 'http://127.0.0.1:8000',
    host: 'direct-target.test',
    path: '/internal/api/v1/items',
    caller: '00000000-0000-4000-8000-000000000011',
    username: process.env.KONG_FIXTURE_USERNAME,
    password: process.env.KONG_FIXTURE_PASSWORD,
  });
  t.diagnostic(JSON.stringify({ phase, statuses }));
});

// Alternatively set APP_API_KONG_EVIDENCE_DIR to the protected QA A probe's
// sanitized before.jsonl, granted.jsonl and revoked.jsonl directory. Never
// pass App or admin credentials here.
const evidence = process.env.APP_API_KONG_EVIDENCE_DIR;
test('protected QA A proxy evidence across grant, token renewal and withdrawal', {
  skip: evidence === undefined,
}, async () => {
  async function rows(name: string) {
    if (!evidence) throw Error('Missing evidence directory');
    const data = await readFile(join(evidence, name + '.jsonl'), 'utf8');
    try { return data.trim().split(/\r?\n/).map(line => JSON.parse(line)); }
    catch { throw Error(`Invalid ${name} JSONL`); }
  }
  verifyKongProbeEvidence({
    before: await rows('before'), granted: await rows('granted'), revoked: await rows('revoked'),
  });
});
