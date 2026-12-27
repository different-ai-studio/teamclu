import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
const prefix = '/v1/apps/{appId}/internal-api/';
const schemas = spec.components.schemas;
const resources = [
  ['get','operations/{id}/preview'], ['post','operations/{id}/bind'],
  ['post','operations/{id}/grants'], ['delete','operations/{id}/grants/{callerId}'],
  ['post','operations/{id}/retire'], ['get','access/{operationId}'], ['delete','access/{operationId}'],
  ['post','requests'], ['get','requests'], ['post','requests/{id}/cancel'],
  ['get','inbox'], ['post','inbox/{id}/decision'],
];

test('catalog management contracts declare authentication, replay protection and server-owned scope', () => {
  for (const [verb, path] of resources) {
    const operation = spec.paths[prefix + path]?.[verb];
    assert.ok(operation, path);
    assert.deepEqual(operation.security ?? spec.security, [{ bearerAuth: [] }]);
    const params = operation.parameters.map(p => p.$ref ? spec.components.parameters[p.$ref.split('/').at(-1)] : p);
    for (const [, name] of (prefix + path).matchAll(/\{(\w+)\}/g)) {
      assert.ok(params.some(p => p.in === 'path' && p.name === name && p.required));
    }
    for (const code of [200,401,403,404,409,422,503]) assert.ok(operation.responses[code], path + ' ' + code);
    if (verb === 'get') continue;
    assert.ok(params.some(p => p.in === 'header' && p.name === 'Idempotency-Key' && p.required));
    if (verb === 'delete') {
      assert.ok(!operation.requestBody);
      for (const name of ['expectedBindingVersion','expectedRouteVersion']) {
        assert.ok(params.some(p => p.in === 'query' && p.name === name && p.required));
      }
    } else {
      const schema = schemas[operation.requestBody.content['application/json'].schema.$ref.split('/').at(-1)];
      assert.equal(schema.additionalProperties, false);
      for (const name of ['actorId','gatewayEnvironmentId','environmentId','ciphertexts','teamId']) {
        assert.ok(!(name in schema.properties));
      }
    }
  }
});

test('decisions bind caller and preview, allow explicit rejection, and keep approval separate from publication', () => {
  const decision = schemas.ApiRequestDecision;
  for (const name of ['callerAppId','expectedVersion','previewToken','approvedOperationIds']) {
    assert.ok(decision.required.includes(name));
  }
  assert.equal(decision.properties.approvedOperationIds.minItems, 0);
  assert.equal(schemas.CreateApiAccessRequest.properties.operationIds.minItems, 1);
  assert.ok(schemas.PublishApiDocument.properties.retirementPreviews);
  assert.ok(schemas.ApiDocumentDiff.properties.changes.items.properties.retirementPreview);
  assert.ok(!schemas.OwnApiAccess.properties.callerAppIds);
  for (const name of ['desiredGeneration','appliedGeneration','preparationState']) {
    assert.ok(schemas.ApiOperationPreview.properties[name]);
  }
});
