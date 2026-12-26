import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { createDirectKongAdmin, createDirectKongFetch, KongMutationUncertainError } from '../../src/lib/app-api/direct-kong-admin.js';
import { environmentOwnerTags } from '../../src/lib/app-api/runtime-types.js';

const environmentId = '12345678-0000-4000-8000-000000000001';
const host = 'dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local';
const origin = `https://${host}:8444`;
const route = 'tc-app-api-' + 'a'.repeat(24);
const tags = environmentOwnerTags(environmentId);
const hooks = { async beforeMutation() {}, async afterMutation() {} };
const directory = mkdtempSync(join(tmpdir(), 'kong-admin-'));
const pem = (name: string) => readFileSync(join(directory, name));
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: directory, stdio: 'pipe' });
const config = () => ({ origin, ca: pem('ca.pem'), cert: pem('client.pem'), key: pem('client.key') });

before(() => {
  for (const name of ['ca', 'other']) {
    openssl('req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + name,
      '-days', '1', '-out', name + '.pem', '-keyout', name + '.key');
  }
  for (const name of ['server', 'client', 'wrong']) {
    openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + name,
      '-out', name + '.csr', '-keyout', name + '.key');
    writeFileSync(join(directory, 'ext'), name === 'client' ? 'extendedKeyUsage=clientAuth' :
      'extendedKeyUsage=serverAuth\nsubjectAltName=DNS:' + (name === 'wrong' ? 'wrong.invalid' : host));
    openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-CAcreateserial', '-days', '1', '-extfile', 'ext', '-out', name + '.pem');
  }
});
after(() => rmSync(directory, { recursive: true, force: true }));

// Change only the destination socket. Keep the actual SNI, certificate checks and HTTP exchange.
async function fixture(t: TestContext, handler: RequestListener, identity = 'server') {
  const server = https.createServer({
    requestCert: true, rejectUnauthorized: true, ca: pem('ca.pem'),
    cert: pem(identity + '.pem'), key: pem(identity + '.key'),
  }, handler);
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const request = https.request;
  t.mock.method(https, 'request', (url: URL, options: https.RequestOptions, cb: Parameters<typeof request>[2]) => {
    assert.equal(url.origin, origin);
    assert.equal(options.servername, host);
    return request(url, { ...options, hostname: '127.0.0.1', port: address.port }, cb);
  });
}

test('direct Admin pins the exact dev origin and requires mTLS and bounded deadlines', () => {
  for (const bad of [origin + '/', origin + '?x', origin + '#', origin.replace('https:', 'http:'),
    origin.replace(host, '127.0.0.1'), origin.replace(host, 'x@' + host), origin.replace('8444', '443')]) {
    assert.throws(() => createDirectKongAdmin(environmentId, hooks, { ...config(), origin: bad }), /origin/);
  }
  for (const invalid of [{ cert: '' }, { ca: '' }, { key: '' }, { timeoutMs: 0 }, { timeoutMs: 10001 }]) {
    assert.throws(() => createDirectKongAdmin(environmentId, hooks, { ...config(), ...invalid }));
  }
});

for (const failure of ['wrong CA', 'wrong hostname', 'wrong client']) {
  test('direct Admin rejects ' + failure, async t => {
    let count = 0;
    await fixture(t, (_, res) => { count++; res.end('{"data":[]}'); }, failure === 'wrong hostname' ? 'wrong' : 'server');
    const tls = config();
    if (failure === 'wrong CA') tls.ca = pem('other.pem');
    if (failure === 'wrong client') { tls.cert = pem('server.pem'); tls.key = pem('server.key'); }
    await assert.rejects(createDirectKongAdmin(environmentId, hooks, tls).listManaged('routes'), /transport/);
    assert.equal(count, 0);
  });
}

test('direct Admin constrains pagination, ownership and response sizes and never follows redirects', async t => {
  const cases: RequestListener[] = [
    (req, res) => res.end(JSON.stringify({ data: [], next: origin + req.url + '&offset=2' })),
    (_, res) => res.end(JSON.stringify({ data: [{ name: route, tags }] })),
    (_, res) => res.writeHead(302, { location: origin + '/other' }).end('PRIVATE'),
    (req, res) => res.end(JSON.stringify({ data: [], next: 'https://other.invalid' + req.url })),
    (req, res) => res.end(JSON.stringify({ data: [], next: req.url + '&tags=other' })),
    (_, res) => res.end(JSON.stringify({ data: [{ name: route, tags: [] }] })),
    (_, res) => res.writeHead(503).end('PRIVATE'),
    (_, res) => { res.write('{"data":[]}'); res.end(' '.repeat(4194304)); },
  ];
  await fixture(t, (req, res) => cases.shift()!(req, res));
  const admin = createDirectKongAdmin(environmentId, hooks, config());
  assert.deepEqual(await admin.listManaged('routes'), [route]);
  for (const reason of [/302/, /pagination/, /pagination/, /ownership/, /503/, /transport|invalid Kong Admin response/]) {
    await assert.rejects(admin.listManaged('routes'), err =>
      err instanceof Error && !err.message.includes('PRIVATE') && reason.test(err.message));
  }
  assert.equal(cases.length, 0);
});

test('proof transport sends JSON only to the pinned origin and discards error bodies', async t => {
  let count = 0;
  await fixture(t, (req, res) => {
    count++;
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['content-type'], 'application/json');
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      assert.equal(body, '{"proof":true}');
      res.writeHead(302, { location: origin + '/other' }).end('PRIVATE');
    });
  });
  const send = createDirectKongFetch(config());
  await assert.rejects(send('https://other.invalid'), /origin/);
  await assert.rejects(send(origin, { headers: { Host: 'other.invalid' } }), /headers/);
  const response = await send(origin + '/proof', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"proof":true}',
  });
  assert.equal(response.status, 302);
  assert.equal(await response.text(), '');
  assert.equal(count, 1);
});

for (const outcome of ['success', 'stale', '400', '202', '302', '408', '503', 'timeout', 'truncated', 'ack lost']) {
  test('direct Admin mutation lifecycle ' + outcome, async t => {
    const events: string[] = [];
    let expression = 'active';
    await fixture(t, (req, res) => {
      events.push(req.method!);
      if (req.method === 'GET') return res.end(JSON.stringify({ id: 'id', name: route, tags, expression }));
      if (outcome === 'timeout') return void res.write('slow');
      if (outcome === 'truncated') {
        res.writeHead(200, { 'content-length': '123' });
        res.write('partial', () => res.destroy());
        return;
      }
      if (/^\d+$/.test(outcome)) return res.writeHead(Number(outcome), { location: origin }).end('PRIVATE');
      expression = 'http.method == "GET" && http.method == "POST"';
      res.end('{}');
    });
    const admin = createDirectKongAdmin(environmentId, {
      async beforeMutation() { events.push('begin'); if (outcome === 'stale') throw Error('stale'); },
      async afterMutation() { events.push('end'); if (outcome === 'ack lost') throw Error('lost'); },
    }, { ...config(), timeoutMs: outcome === 'timeout' ? 350 : 5000 });
    const withdraw = () => admin.withdrawRoute!(route);
    if (outcome === 'success') {
      await withdraw();
      assert.deepEqual(events, ['GET', 'begin', 'PATCH', 'end', 'GET']);
    } else if (outcome === 'stale') {
      await assert.rejects(withdraw(), /stale/);
      assert.deepEqual(events, ['GET', 'begin']);
    } else if (outcome === '400') {
      await assert.rejects(withdraw(), /400/);
      assert.deepEqual(events, ['GET', 'begin', 'PATCH', 'end']);
    } else {
      await assert.rejects(withdraw(), KongMutationUncertainError);
      assert.deepEqual(events, ['GET', 'begin', 'PATCH', ...(outcome === 'ack lost' ? ['end'] : [])]);
      await assert.rejects(withdraw(), KongMutationUncertainError);
    }
  });
}
