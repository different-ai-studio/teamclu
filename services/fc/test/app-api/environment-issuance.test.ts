import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { SnapshotTransaction } from '../../src/lib/app-environments/snapshot.js';
import { issueEnvironmentCaller } from '../../src/lib/app-api/environment-issuance.js';
import { openScoped } from '../../src/lib/provisioning/environment-secrets.js';

const env = { APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };
const input = {
  gatewayEnvironmentId: randomUUID(), appId: randomUUID(), appEnvironmentId: randomUUID(),
  expectedGeneration: '9007199254740993', requestId: randomUUID(),
};
const { gatewayEnvironmentId, appId, appEnvironmentId } = input;
const kind = `app_api_caller:${gatewayEnvironmentId}:${appId}:v1`;

function decrypt(values: unknown[]) {
  return openScoped({ appId, appEnvironmentId, kind }, {
    id: values[5] as string, ciphertext: values[6] as string, kind, app_id: appId,
    app_environment_id: appEnvironmentId, encryption_version: 2, credential_revision: 1, revoked_at: null,
  }, env);
}

test('issues fresh A2 credentials bound to the gateway and application environment, returning only SQL reservations', async () => {
  const first = randomUUID(), replacement = randomUUID();
  const calls: { sql: string; values: unknown[] }[] = [];
  const tx: SnapshotTransaction = {
    actorId: randomUUID(),
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows: [{ reservation_id: calls.length < 3 ? first : replacement, ciphertext: values[6] }] };
    },
  };
  assert.deepEqual(await issueEnvironmentCaller(tx, input, env), { reservationId: first });
  assert.deepEqual(await issueEnvironmentCaller(tx, input, env), { reservationId: first });
  const next = { ...input, expectedGeneration: '9007199254740994', requestId: randomUUID() };
  assert.deepEqual(await issueEnvironmentCaller(tx, next, env), { reservationId: replacement });
  assert.equal(calls.length, 3);
  for (const [i, { sql, values }] of calls.entries()) {
    const request = i === 2 ? next : input;
    assert.match(sql, /select amux\.app_api_issue_environment_caller\(/i);
    assert.deepEqual(values.slice(0, 5), [gatewayEnvironmentId, appId, appEnvironmentId,
      request.expectedGeneration, request.requestId]);
    assert.equal(values.length, 7);
    assert.match(values[5] as string, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const password = decrypt(values);
    assert.match(password, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify({ sql, values }).includes(password));
  }
  assert.notEqual(calls[0].values[5], calls[2].values[5]);
  assert.notEqual(decrypt(calls[0].values), decrypt(calls[2].values));
});

test('rejects missing scope, invalid issuance keys, lossy generations and unavailable encryption before SQL', async () => {
  let queries = 0;
  const tx = { actorId: randomUUID(), async query() { queries++; return { rows: [] }; } };
  for (const invalid of [
    { appId: '' }, { appEnvironmentId: null }, { gatewayEnvironmentId: undefined }, { requestId: 'retry' },
    ...[1, '-1', '01', '9223372036854775808'].map(expectedGeneration => ({ expectedGeneration })),
  ]) {
    await assert.rejects(issueEnvironmentCaller(tx, { ...input, ...invalid } as typeof input, env), /credential operation failed/);
  }
  await assert.rejects(issueEnvironmentCaller(tx, input, {}), /credential operation failed/);
  assert.equal(queries, 0);
});

test('sanitizes SQL exceptions and refuses missing, ambiguous or malformed reservation results', async () => {
  const row = { reservation_id: randomUUID() };
  for (const rows of [null, [], [row, row], [{ reservation_id: 'sensitive' }]]) {
    const tx: SnapshotTransaction = {
      actorId: randomUUID(),
      async query(_, values) {
        if (!rows) throw Error('sensitive ' + values[6]);
        return { rows };
      },
    };
    await assert.rejects(issueEnvironmentCaller(tx, input, env), (error: Error) =>
      error.message === 'credential operation failed' && !error.cause && !JSON.stringify(error).includes('sensitive'));
  }
});
