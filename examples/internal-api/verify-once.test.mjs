import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

const host = 'a-0123456789ab.qa-app-api.dev.teamclu.cn';
const id = '0123456789abcdef0123456789abcdef';

// Run a deployment copy with a loopback transport. Never resolve the private ALB.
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
  const caller = (await read('caller.mjs'))
    .replace("'alb-xhso7vqg0h2z2oari0.cn-hangzhou.alb.aliyuncsslb.com'", "'127.0.0.1'")
    .replace('18080', String(server.address().port));
  assert.ok(caller.includes("'127.0.0.1'") && !caller.includes('aliyuncsslb.com'));
  await writeFile(join(dir, 'caller.mjs'), caller);
  const file = join(dir, 'verify-once.mjs');
  const source = await read('verify-once.mjs');
  await writeFile(file, source.replace('REPLACE_WITH_GATEWAY_HOST', host));
  const template = join(dir, 'template.mjs');
  await writeFile(template, source);
  for (const [key, value] of Object.entries({
    TEAMCLU_INTERNAL_API_USERNAME: 'example',
    TEAMCLU_INTERNAL_API_PASSWORD: 'secret',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const {verifyOnce} = await import(pathToFileURL(file));
  return {calls, verifyOnce, template: await import(pathToFileURL(template))};
}

test('one fixed authenticated GET, no inputs or response data', async t => {
  const {calls, verifyOnce} = await fixture(t, res => {
    res.writeHead(200, {'X-Kong-Request-ID': id, 'Set-Cookie': 'sensitive'});
    res.end('private');
  });
  await assert.rejects(verifyOnce({url: '/', host, headers: {}, body: 'x'}), /Invalid/);
  assert.equal(calls.length, 0);
  const result = await verifyOnce();
  assert.equal(new Date(result.startedAt).toISOString(), result.startedAt);
  assert.deepEqual(result, {startedAt: result.startedAt, status: 200, requestId: id});
  assert.equal(calls.length, 1);
  const [{method, path, headers, body}] = calls;
  assert.deepEqual([method, path, headers.host, body], ['GET', '/internal/api/v1/items', host, '']);
  assert.equal(headers.authorization, 'Basic ' + Buffer.from('example:secret').toString('base64'));
});

test('missing credentials and unconfigured deployment never send', async t => {
  const {calls, verifyOnce, template} = await fixture(t, res => res.end());
  await assert.rejects(template.verifyOnce(), /Invalid/);
  delete process.env.TEAMCLU_INTERNAL_API_PASSWORD;
  await assert.rejects(verifyOnce(), /Caller not deployed/);
  assert.equal(calls.length, 0);
});

test('redirect is terminal and arbitrary request ID text is discarded', async t => {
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
