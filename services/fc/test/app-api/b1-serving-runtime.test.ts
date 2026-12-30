import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as runtime from '../../src/lib/app-api/b1-serving-runtime.js';
import { servingRow } from './b1-serving-fixture.js';

test('publication requires current and verified FC plus an independent immutable release and receipt', async t => {
  const { row, scope, callerLive, env, drift, id, digest, gitSha, upstreamOrigin } = servingRow(t);
  const { appId, appEnvironmentId, gatewayEnvironmentId } = scope;
  const read = runtime.createB1Readback(async (name, args) => {
    assert.equal(name, 'app_api_b1_serving');
    assert.deepEqual(args, { p_app: appId, p_environment: appEnvironmentId, p_gateway: gatewayEnvironmentId });
    return row;
  }, { ...env, ALIYUN_ACCOUNT_ID: '123' });
  const live = () => read(scope);
  assert.deepEqual(await live(), { ...callerLive, upstreamOrigin, artifact: ['8', digest, null, gitSha] });
  row.deployment.verifiedId = randomUUID();
  await assert.rejects(live(), /unavailable/);
  row.deployment.verifiedId = id;
  row.operation.source.commitSha = 'e'.repeat(40);
  await assert.rejects(live(), /unavailable/);
  row.operation.source.commitSha = gitSha;
  row.account = '456';
  await assert.rejects(live(), /unavailable/);
  row.account = '123';
  row.triggerId = 'trigger-2';
  await assert.rejects(live(), /unavailable/);
  row.triggerId = 'trigger-1';
  drift();
  await assert.rejects(live(), /unavailable/);
});
