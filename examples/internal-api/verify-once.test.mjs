import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

const uuid = n => '12345678-1234-4234-8234-' + String(n).padStart(12, '0');
const callerAppEnvironmentId = uuid(1), targetAppEnvironmentId = uuid(2);
const host = targetAppEnvironmentId + '.internal.example';
const apiKey = Buffer.alloc(32, 42).toString('base64url');
const origin = 'sample.cn-hangzhou-vpc.fcapp.run';
const caller = {mode: 'apig', hostHeaders: {[host]:origin}, apiKey, version: 1, targets: [uuid(6) + '.internal.example', host],
  fingerprint: createHash('sha256').update(apiKey).digest('hex')};
const env = {
  TEAMCLU_INTERNAL_API_VERSION: '2',
  TEAMCLU_INTERNAL_API_APP_ID: uuid(3),
  TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID: callerAppEnvironmentId,
  TEAMCLU_INTERNAL_API_ATTEMPT_ID: uuid(4),
  TEAMCLU_INTERNAL_API_DEPLOY_REVISION: 'revision-1',
  TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify({[uuid(5)]: {caller}}),
};
const operation = {protocol: 'https', callerAppEnvironmentId, targetAppEnvironmentId, method: 'GET', path: '/internal/api/v1/items'};

// Keep the Node request and response handling. Redirect both transports only to loopback.
async function fixture(t, respond) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      calls.push({method: req.method, path: req.url, headers: req.headers, body});
      respond(res);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const dir = await mkdtemp(join(tmpdir(), 'caller-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const read = file => readFile(new URL(file, import.meta.url), 'utf8');
  for (const protocol of ['http', 'https']) await writeFile(join(dir, protocol + '.mjs'), `
    const transport = '${protocol}';
    import {request as http, validateHeaderValue} from 'node:http';
    export {validateHeaderValue};
    export function request(options, callback) {
      if (transport === 'https' && (options.rejectUnauthorized !== true || options.servername !== options.hostname)) throw Error('Unverified TLS');
      return http({...options, hostname: '127.0.0.1', port: ${server.address().port},
        headers: {host: options.hostname, 'x-test-endpoint': options.hostname, ...options.headers, 'x-test-transport': transport}}, callback);
    }
  `);
  await writeFile(join(dir, 'caller.mjs'), (await read('caller.mjs')).replaceAll(/node:(https?)/g, './$1.mjs'));
  const file = join(dir, 'verify-once.mjs');
  const source = await read('verify-once.mjs');
  await writeFile(file, source.replace('REPLACE_WITH_CALLER_APP_ENVIRONMENT_ID', callerAppEnvironmentId)
    .replace('REPLACE_WITH_TARGET_APP_ENVIRONMENT_ID', targetAppEnvironmentId));
  const template = join(dir, 'template.mjs');
  await writeFile(template, source);
  const previous = process.env;
  process.env = {...env};
  t.after(() => { process.env = previous; });
  const {verifyOnce} = await import(pathToFileURL(file));
  const {callApigProvider} = await import(pathToFileURL(join(dir, 'caller.mjs')));
  return {calls, verifyOnce, callApigProvider, template: await import(pathToFileURL(template))};
}

test('manual check sends one fixed GET and suppresses all response data and credentials', async t => {
  const {calls, verifyOnce} = await fixture(t, res => {
    res.writeHead(200, {'X-Request-Id': apiKey, 'X-Kong-Request-ID': 'a'.repeat(32), 'Set-Cookie': 'sensitive'});
    res.end('private');
  });
  await assert.rejects(verifyOnce({url: '/', host, headers: {}, body: 'x'}), /Invalid/);
  assert.equal(calls.length, 0);
  const result = await verifyOnce();
  assert.equal(new Date(result.startedAt).toISOString(), result.startedAt);
  assert.deepEqual(result, {startedAt: result.startedAt, status: 200, requestId: null});
  assert.equal(calls.length, 1);
  const [{method, path, headers, body}] = calls;
  assert.deepEqual([method, path, headers.host, body], ['GET', '/internal/api/v1/items', origin, '']);
  assert.equal(headers['x-api-key'], apiKey);
  assert.equal(headers['x-test-endpoint'], host);
  assert.equal(headers['x-teamclu-origin-key'], undefined);
  assert.equal(headers.authorization, undefined);
  assert.equal(headers['x-test-transport'], 'http');
});

test('APIG preserves dots in nested literal path segments', async t => {
  const {calls, callApigProvider} = await fixture(t, res => res.end());
  const path = '/internal/api/v1/items/report.json';
  await callApigProvider({...operation, path}, env);
  assert.deepEqual(calls.map(call => call.path), [path]);
});

test('APIG rejects reserved readiness and invalid dot segments before sending credentials', async t => {
  const {calls, callApigProvider} = await fixture(t, res => res.end());
  for (const suffix of ['teamclu-readiness', 'items/./report', 'items/../report']) {
    await assert.rejects(callApigProvider({...operation, path: '/internal/api/v1/' + suffix}, env), /Invalid/);
  }
  assert.equal(calls.length, 0);
});

test('mixed deployment passes business Authorization intact, denial never falls back to Basic', async t => {
  const {calls, callApigProvider} = await fixture(t, res => res.writeHead(403).end(apiKey));
  const authorization = 'Bearer user.token';
  const mixed = {...env, TEAMCLU_INTERNAL_API_ISSUER: 'teamclu-app-internal-kong',
    TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify({
      [uuid(8)]: {caller: {username: uuid(9), password: 'secret', targets: ['e-' + 'a'.repeat(32) + '.internal.example']}},
      [uuid(5)]: {caller},
    })};
  const result = await callApigProvider({...operation, authorization}, mixed);
  assert.equal(result.status, 403);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.host, origin);
  assert.equal(calls[0].headers['x-test-transport'], 'https');
  assert.equal(calls[0].headers.authorization, authorization);
  assert.equal(calls[0].headers['x-api-key'], apiKey);
});

test('unconfigured deployment, mismatched or ambiguous bindings and bad credentials send nothing', async t => {
  const {calls, verifyOnce, template, callApigProvider} = await fixture(t, res => res.end());
  await assert.rejects(template.verifyOnce(), /Invalid/);
  const invalid = error => error.name === 'Error' && error.message === 'Invalid internal request' && !error.cause;
  for (const key of Object.keys(env)) await assert.rejects(callApigProvider(operation, {...env, [key]: undefined}), invalid);
  for (const override of [{protocol: undefined}, {protocol: 'https://example.org'}, {callerAppEnvironmentId: uuid(9)}, {targetAppEnvironmentId: uuid(9)},
    {path: '/internal/api/v1/../items'}, {authorization: 'Bearer secret\r\nX-Other: bad'}]) {
    await assert.rejects(callApigProvider({...operation, ...override}, env), invalid);
  }
  for (const groups of [
    {[uuid(5)]: {caller}, [uuid(8)]: {caller}},
    ...[{mode: 'kong'}, {apiKey: 'secret'}, {fingerprint: 'a'.repeat(64)}, {version: 0},
      {targets: [host, host]}, {targets: [host + '@example.org']}, {targets: [host + ':80']}]
      .map(change => ({[uuid(5)]: {caller: {...caller, ...change}}})),
  ]) {
    process.env.TEAMCLU_INTERNAL_API_GATEWAYS = JSON.stringify(groups);
    await assert.rejects(verifyOnce(), invalid);
  }
  assert.equal(calls.length, 0);
});

test('redirect is terminal', async t => {
  const {calls, verifyOnce} = await fixture(t, res => {
    res.writeHead(307, {location: '/redirect', 'X-Kong-Request-ID': 'secret'});
    res.end('private');
  });
  const result = await verifyOnce();
  assert.deepEqual(result, {startedAt: result.startedAt, status: 307, requestId: null});
  assert.equal(calls.length, 1);
});

for (const [name, respond] of [
  ['upgrade', res => res.writeHead(101, {Connection: 'Upgrade', Upgrade: 'example'}).end()],
  ['disconnect', res => res.destroy()],
  ['timeout', res => res.write('partial response')],
]) {
  test(name + ' returns unknown without retry', {timeout: 10000}, async t => {
    const {calls, verifyOnce} = await fixture(t, respond);
    const result = await verifyOnce();
    assert.deepEqual(result, {startedAt: result.startedAt, status: 'unknown', requestId: null});
    assert.equal(calls.length, 1);
  });
}

test('DNS caller accepts exact v2 and unversioned paths, never probes a reserved endpoint', async t => {
  const {calls, callApigProvider} = await fixture(t, res => res.end());
  for (const path of ['/internal/api/health', '/internal/api/', '/internal/api/v1/teamclu-readiness',
    '/internal/api/items?a=b', '/internal/api/' + 'a'.repeat(500)]) {
    await assert.rejects(callApigProvider({...operation, path}, env), /Invalid/);
  }
  for (const path of ['/internal/api/v2/items.json', '/internal/api/items']) {
    await callApigProvider({...operation, path}, env);
  }
  assert.deepEqual(calls.map(c => c.path), ['/internal/api/v2/items.json', '/internal/api/items']);
});

test('missing, public or malformed Host never falls back to the endpoint hostname', async t => {
  const {calls, callApigProvider} = await fixture(t, res => res.end());
  for (const hostHeaders of [undefined, {}, {[host]: 'demo.cn-hangzhou.fcapp.run'}, {[host]: origin + ':443'},
    {[host]: 'https://' + origin}, {[host]: origin + '\r\nX-Extra: value'}]) {
    const groups = {[uuid(5)]: {caller: {...caller, hostHeaders}}};
    await assert.rejects(callApigProvider(operation, {...env, TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify(groups)}), /Invalid/);
  }
  const direct = host.split('.')[0] + '.cn-hangzhou-vpc.fcapp.run';
  const groups = {[uuid(5)]: {caller: {...caller, targets: [direct], hostHeaders: {[direct]: origin}}}};
  await assert.rejects(callApigProvider(operation, {...env, TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify(groups)}), /Invalid/);
  assert.equal(calls.length, 0);
});
