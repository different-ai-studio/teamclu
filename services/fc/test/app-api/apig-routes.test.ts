import assert from 'node:assert/strict';
import test from 'node:test';
import { compileApigRoute, matchesApigRoute } from '../../src/lib/app-api/apig-routes.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const path = '/internal/api/v1/Orders';
function fixture(targetId = 22, method = 'GET', routePath = path, gateway = 5) {
  const input = {
    callerAppId: id(1), callerAppEnvironmentId: id(11),
    targetAppId: id(2), targetAppEnvironmentId: id(targetId),
    operationId: id(3), method, path: routePath,
  };
  const caller = {
    appId: id(1), appEnvironmentId: id(11), teamId: id(4), revision: '1',
    active: true, deleted: false, frozen: false, protected: false, environmentAdmin: false,
    gatewayEnvironmentIds: [id(5), id(6)], operations: [],
  };
  const operation = { operationId: id(3), method, path: routePath, gatewayEnvironmentId: id(gateway), active: true };
  const target = {
    ...caller, appId: id(2), appEnvironmentId: id(targetId), environmentAdmin: true,
    gatewayEnvironmentIds: [id(gateway)], operations: [operation],
  };
  const context = {
    inventory: { userId: id(8), teamId: id(4), environments: [caller, target] },
    grant: {
      ...input, gatewayEnvironmentId: id(gateway), teamId: id(4),
      state: 'active', granted: true, bindingVersion: 1, routeVersion: 2,
    },
    gateway: {
      gatewayEnvironmentId: id(gateway), privateSuffix: 'api.internal.example',
      quotaVerified: true, privateDnsVerified: true, accountId: '1234567890123456', region: 'cn-hangzhou',
    },
    serving: {
      teamId: id(4), appId: id(2), appEnvironmentId: id(targetId),
      currentDeploymentId: id(9), deploymentId: id(9), state: 'serving',
      accountId: '1234567890123456', region: 'cn-hangzhou', functionName: 'orders-' + targetId, qualifier: '7',
    },
  };
  return { input, context, caller, target, operation };
}

function route(...args: Parameters<typeof fixture>) {
  const { input, context } = fixture(...args);
  return compileApigRoute(input, context);
}

test('gateway, target environment, method and raw path each distinguish shared routes', () => {
  const first = route();
  assert.equal(first.routeKey, [id(5), id(22), 'GET', path].join(':'));
  const sibling = route(23);
  assert.notEqual(first.host, sibling.host);
  assert.equal(first.host, id(22) + '.api.internal.example');
  assert.equal(first.path, path);
  assert.equal(sibling.backend.functionName, 'orders-23');
  const post = route(22, 'POST');
  assert.equal(first.host, post.host);
  const keys = [first, sibling, post, route(22, 'GET', path.toLowerCase()), route(22, 'GET', path, 6)];
  assert.equal(new Set(keys.map(r => r.routeKey)).size, 5);
});

test('only an exact request matches, independent of query parameters', () => {
  const r = route();
  assert.ok(matchesApigRoute(r, r.host, 'GET', path + '?x=/other?y=1'));
  assert.ok(!matchesApigRoute(r, route(23).host, 'GET', path));
  for (const method of ['POST', 'HEAD', 'get']) assert.ok(!matchesApigRoute(r, r.host, method, path));
  for (const raw of [path + '/', path + '/1', path.toLowerCase(), path + '/../Orders', path + '%2F1']) {
    assert.ok(!matchesApigRoute(r, r.host, 'GET', raw));
  }
});

test('unregistered, inactive, malformed, query-bearing or reserved operations cannot publish', () => {
  const { input, context, operation } = fixture();
  assert.throws(() => compileApigRoute({ ...input, path: path + '/other' }, context));
  operation.active = false;
  assert.throws(() => compileApigRoute(input, context));
  for (const raw of ['/public', path + '/', path + '?q=1', path + '/..', '/internal/api/v1/teamclu-readiness']) {
    assert.throws(() => route(22, 'GET', raw));
  }
});

test('only the trusted serving record supplies FC3 backend coordinates and qualifier', () => {
  const { input, context } = fixture();
  context.serving.qualifier = 'stable';
  const spoof = { ...input, functionArn: 'other', functionName: 'other', host: 'bad', qualifier: 'LATEST' };
  const r = compileApigRoute(spoof, context);
  assert.deepEqual(r.backend, {
    accountId: '1234567890123456', region: 'cn-hangzhou', functionName: 'orders-22', qualifier: 'stable',
    serviceTls: 'SIMPLE',
  });
  assert.equal(r.host, id(22) + '.api.internal.example');
});

test('wrong ownership, protected target or ambiguous gateway cannot publish', () => {
  for (const patch of [{ appId: id(7) }, { teamId: id(7) }, { environmentAdmin: false }, { protected: true },
    { gatewayEnvironmentIds: [id(7)] }, { gatewayEnvironmentIds: [id(5), id(6)] }]) {
    const { input, context, target } = fixture();
    Object.assign(target, patch);
    assert.throws(() => compileApigRoute(input, context));
  }
});

test('missing or mismatched grant, unverified private host or stale serving record fails closed', () => {
  const cases = {
    grant: [{ granted: false }, { state: 'retiring' }, { routeVersion: -1 }, { operationId: id(6) },
      { callerAppId: id(7) }, { callerAppEnvironmentId: id(7) }, { targetAppEnvironmentId: id(7) },
      { targetAppId: id(7) }, { teamId: id(7) }, { gatewayEnvironmentId: id(6) }, { method: 'POST' }, { path: '/' }],
    gateway: [{ gatewayEnvironmentId: id(6) }, { privateSuffix: '*.example' }, { privateDnsVerified: false }, { quotaVerified: false }],
    serving: [{ currentDeploymentId: null }, { deploymentId: id(7) }, { state: 'deploying' },
      { appEnvironmentId: id(7) }, { appId: id(7) }, { teamId: id(7) }, { accountId: '9999999999999999' },
      { region: 'other' }, { qualifier: '' }, { qualifier: 'LATEST' }, { functionName: 'fc/other' }],
  };
  for (const key of ['grant', 'gateway', 'serving'] as const) {
    const { input, context } = fixture();
    assert.throws(() => compileApigRoute(input, { ...context, [key]: null }));
    for (const patch of cases[key]) {
      const invalid = { ...context, [key]: { ...context[key], ...patch } };
      assert.throws(() => compileApigRoute(input, invalid), JSON.stringify(patch));
    }
  }
});

test('APIG accepts literal versioned and unversioned operations while Kong remains v1-only', async () => {
  const { isInternalApiRoute } = await import('../../src/lib/app-api/stage-one.js');
  for (const raw of ['/internal/api/v2/Orders', '/internal/api/orders', '/internal/api/logs.json', '/internal/api/' + 'x'.repeat(498)]) {
    assert.equal(isInternalApiRoute('GET', raw), false);
    const compiled = route(22, 'GET', raw);
    assert.equal(compiled.path, raw);
    assert.ok(matchesApigRoute(compiled, compiled.host, 'GET', raw + '?q=2'));
  }
});

test('APIG refuses ambiguous paths, method aliases and platform probes', () => {
  for (const raw of ['/internal/api', '/internal/api/', '/internal/apix/orders', '/Internal/api/name',
    '/internal/api/health', '/internal/api/v1/teamclu-readiness', '/internal/api/' + 'x'.repeat(499),
    ...['{id}', '*', ':id', 'a%2fb', 'a?x=1', 'a#b', 'a//b', 'a\\b', './b', 'a/../b'].map(tail => path + '/' + tail)]) {
    assert.throws(() => route(22, 'POST', raw), raw);
  }
  for (const method of ['TRACE', 'get', 'CONNECT']) assert.throws(() => route(22, method));
});

test('only explicitly scoped catalog documents accept APIG paths and exclude probe endpoints', async () => {
  const { parseDocument } = await import('../../src/lib/app-api/catalog-documents.js');
  const doc = (raw: string) => JSON.stringify({
    openapi: '3.1.0', info: { title: 'Orders', version: '1' },
    paths: { [raw]: { get: { responses: { 200: { description: 'OK' } } } } },
  });
  const raw = '/internal/api/v2/Orders';
  assert.throws(() => parseDocument(doc(raw)));
  assert.equal(parseDocument(doc(raw), 'apig').operations[0].path, raw);
  for (const probe of ['/internal/api/health', '/internal/api/v1/teamclu-readiness']) {
    assert.throws(() => parseDocument(doc(probe), 'apig'));
  }
});
