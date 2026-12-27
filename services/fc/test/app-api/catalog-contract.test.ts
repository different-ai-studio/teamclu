import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import { resolveApiScope } from '../../src/lib/app-api/catalog-scope.js';
import { stageOneRouteCollection } from '../../src/lib/app-api/stage-one.js';

const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
const provider = '/v1/apps/{appId}/internal-api/documents';
const catalog = '/v1/teams/{teamId}/api-catalog';
const schemas = spec.components.schemas;
const ref = (schema: any) => schemas[schema.$ref.split('/').at(-1)];

test('catalog operations require authentication, describe permission failures and close write DTOs', () => {
  for (const [path, verb] of [
    [provider + '/validate', 'post'], [provider, 'post'], [provider + '/{id}/diff', 'get'],
    [provider + '/{id}/publish', 'post'], [catalog, 'get'], [catalog + '/{operationId}', 'get'],
  ]) {
    const operation = spec.paths[path]?.[verb];
    assert.ok(operation, path);
    assert.deepEqual(operation.security ?? spec.security, [{ bearerAuth: [] }]);
    for (const code of [401, 403, 404, 422]) assert.ok(operation.responses[code], path + ' ' + code);
    const parameters = operation.parameters.map((p: any) =>
      p.$ref ? spec.components.parameters[p.$ref.split('/').at(-1)] : p);
    for (const [, name] of path.matchAll(/\{(\w+)\}/g)) {
      assert.ok(parameters.some(p => p.in === 'path' && p.name === name && p.required));
    }
    const success = operation.responses[200] ?? operation.responses[201];
    assert.ok(ref(success.content['application/json'].schema)?.required.length);
    if (verb !== 'post') continue;
    const body = ref(operation.requestBody.content['application/json'].schema);
    assert.equal(body.additionalProperties, false);
    for (const key of ['actor', 'teamId', 'role', 'environmentId', 'gatewayEnvironmentId', 'callerAppIds']) {
      assert.ok(!Object.hasOwn(body.properties, key));
    }
    if (path.endsWith('/validate')) {
      assert.ok(ref(success.content['application/json'].schema).required.includes('version'));
      continue;
    }
    assert.ok(parameters.some(p => p.in === 'header' && p.name === 'Idempotency-Key' && p.required));
    assert.ok(operation.responses[409]);
    assert.ok(body.required.includes('expectedVersion'));
  }
});

test('team reads exclude private metadata and authorization evidence is separate from discovery', () => {
  const page = ref(spec.paths[catalog].get.responses[200].content['application/json'].schema);
  const detail = ref(spec.paths[catalog + '/{operationId}'].get.responses[200].content['application/json'].schema);
  for (const view of [ref(page.properties.items.items), detail]) {
    for (const key of ['callerAppIds', 'servers', 'sourceCommit', 'deploymentId', 'grantStatus']) {
      assert.ok(!Object.hasOwn(view.properties, key));
    }
  }
  for (const name of ['OperationRef', 'DocumentVersion', 'AccessRequest', 'Diagnostic']) assert.ok(schemas[name].required.length);
  for (const key of ['desired', 'effective', 'preparationState', 'preparationErrorCode', 'appliedGeneration', 'lastProbeAt']) {
    assert.ok(schemas.GrantStatus.required.includes(key));
  }
});

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
test('Stage 1B route clients still receive the legacy projection without catalog data', () => {
  const old = {
    id: id(1), targetAppId: id(2), method: 'GET', path: '/internal/api/v1/items', callerAppIds: [id(3)],
    enabled: true, version: 1, desiredGeneration: 1, appliedGeneration: 1, state: 'applied', riskCodes: [], errorCode: null,
  };
  assert.deepEqual(stageOneRouteCollection([{ ...old, operationId: id(4), documentVersion: 2 }]), [old]);
  assert.deepEqual(new Set(schemas.StageOneRouteView.required), new Set(Object.keys(old)));
});

const actor = { userId: id(1), teamIds: [id(2)] };
const gateway = id(3);
const context = (appEnvironmentId: string | null, ...gatewayEnvironmentIds: string[]) =>
  ({ appEnvironmentId, gatewayEnvironmentIds });
const caller = { appId: id(4), teamId: id(2), environments: [context(id(5), id(9), gateway)] };
const target = { appId: id(6), teamId: id(2), environments: [context(id(7), gateway)] };
const pair = { callerAppEnvironmentId: id(5), targetAppEnvironmentId: id(7) };

test('scope permits explicit cross-App environments only on a unique shared gateway', () => {
  const apps = { caller, target: { ...target, environments: [...target.environments, context(id(8), gateway)] } };
  assert.deepEqual(resolveApiScope(actor, apps, pair), {
    userId: id(1), teamId: id(2), callerAppId: id(4), targetAppId: id(6),
    callerAppEnvironmentId: id(5), targetAppEnvironmentId: id(7), gatewayEnvironmentId: gateway,
  });
  assert.throws(() => resolveApiScope(actor, apps, { ...pair, targetAppEnvironmentId: id(5) }), { statusCode: 404 });
  assert.throws(() => resolveApiScope(actor, apps, { ...pair, callerAppEnvironmentId: gateway }), { statusCode: 404 });
  for (const gateways of [[id(10)], [gateway, id(9)]]) {
    const other = { ...target, environments: [context(id(7), ...gateways)] };
    assert.throws(() => resolveApiScope(actor, { caller, target: other }, pair), { statusCode: 409 });
  }
});

test('scope rejects expired authentication, former members and cross-team references', () => {
  assert.throws(() => resolveApiScope(null, { caller, target }, pair), { statusCode: 401 });
  assert.throws(() => resolveApiScope({ ...actor, teamIds: [] }, { caller, target }, pair), { statusCode: 403 });
  const foreign = { ...caller, teamId: id(11) };
  assert.throws(() => resolveApiScope({ ...actor, teamIds: [id(2), id(11)] }, { caller: foreign, target }, pair),
    { statusCode: 404 });
});

test('legacy adapter never chooses a default environment or the first of multiple gateways', () => {
  const legacy = { ...target, environments: [context(null, gateway)] };
  assert.deepEqual(resolveApiScope(actor, { target: legacy }), {
    userId: id(1), teamId: id(2), targetAppId: id(6), targetAppEnvironmentId: null, gatewayEnvironmentId: gateway,
  });
  for (const environments of [[], [context(null, gateway, id(9))], [context(null, gateway), context(null, id(9))],
    [context(id(7), gateway)]]) {
    assert.throws(() => resolveApiScope(actor, { target: { ...target, environments } }), { statusCode: 409 });
  }
  assert.throws(() => resolveApiScope(actor, { caller, target }, { targetAppEnvironmentId: id(7) }), { statusCode: 409 });
});
