import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
const base = '/v1/teams/{teamId}/api-confirmations';
const operation = '/v1/apps/{appId}/internal-api/access/{operationId}/';

test('review operations authenticate, constrain writes and advertise no business executor', () => {
  for (const [verb, path] of [
    ['get',base],['post',base],['get',base+'/status'],['get',base+'/{id}/status'],
    ['get',base+'/{id}'],['post',base+'/{id}/approve'],['post',base+'/{id}/reject'],
    ['get',operation+'diagnose'],['post',operation+'invoke'],
  ]) {
    const op = spec.paths[path][verb];
    assert.deepEqual(op.security ?? spec.security,[{bearerAuth:[]}]);
    for (const status of [401,403,404,503]) assert.ok(op.responses[status],path+' '+status);
    if (path === operation+'invoke') {
      assert.equal(op.requestBody,undefined);
      assert.equal(op.responses[200],undefined);
    } else {
      assert.ok(op.responses[200]);
      if (verb === 'post') assert.ok(op.parameters.some(p =>
        (p.$ref ? spec.components.parameters[p.$ref.split('/').at(-1)] : p).name === 'Idempotency-Key'));
    }
  }
  const schemas = spec.components.schemas;
  assert.equal(schemas.ApiAccessDiagnosis.properties.invokeEnabled.const,false);
  assert.equal(schemas.ApiAccessDiagnosis.properties.dataPlaneState.const,'unknown');
  assert.deepEqual(Object.keys(schemas.ApiReviewDecision.properties),['digest']);
  for (const field of ['digest','input','preview','reviewerUserId'])
    assert.ok(!(field in schemas.ApiConfirmationReceipt.properties));
});
