import assert from 'node:assert/strict';
import http, { type RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createDirectKongFetch, createDirectKongReader } from '../../src/lib/app-api/direct-kong-admin.js';
import { environmentOwnerTags } from '../../src/lib/app-api/runtime-types.js';

const environmentId = '12345678-0000-4000-8000-000000000001';
const host = 'dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local';
const origin = `http://${host}:8001`;
const route = 'tc-app-api-' + 'a'.repeat(24);
const tags = environmentOwnerTags(environmentId);
const config = () => ({ origin });

async function fixture(t: TestContext, handler: RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const request = http.request;
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, cb: Parameters<typeof request>[2]) => {
    assert.equal(url.origin, origin);
    assert.equal(url.port, '8001');
    return request(url, { ...options, hostname: '127.0.0.1', port: address.port }, cb);
  });
}

test('direct Admin pins the exact dev origin and requires bounded deadlines', () => {
  for (const bad of [origin + '/', origin + '?x', origin + '#', origin.replace('http:', 'https:'),
    origin.replace(host, '127.0.0.1'), origin.replace(host, 'x@' + host), origin.replace('8001', '8444')]) {
    assert.throws(() => createDirectKongReader(environmentId, { ...config(), origin: bad }), /origin/);
  }
  for (const invalid of [{ timeoutMs: 0 }, { timeoutMs: 10001 }]) {
    assert.throws(() => createDirectKongReader(environmentId, { ...config(), ...invalid }));
  }
});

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
  const admin = createDirectKongReader(environmentId, config());
  assert.deepEqual(await admin.listManaged('routes'), [route]);
  for (const reason of [/302/, /pagination/, /pagination/, /ownership/, /503/, /transport|invalid Kong Admin response/]) {
    await assert.rejects(admin.listManaged('routes'), err =>
      err instanceof Error && !err.message.includes('PRIVATE') && reason.test(err.message));
  }
  assert.equal(cases.length, 0);
});

test('historical audit rejects non-GET methods and request bodies before opening a socket', async t => {
  const request = t.mock.method(http, 'request', () => { throw Error('unexpected network request'); });
  const send = createDirectKongFetch(config());
  await assert.rejects(send('https://other.invalid'), /origin/);
  await assert.rejects(send(origin, { headers: { Host: 'other.invalid' } }), /headers/);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'post', '']) {
    await assert.rejects(send(origin, { method }), /read-only/);
  }
  for (const body of ['', '{}']) {
    await assert.rejects(send(origin, { method: 'GET', body }), /read-only/);
  }
  assert.equal(request.mock.callCount(), 0);
});

test('read-only transport discards redirect bodies and never follows redirects', async t => {
  let count = 0;
  await fixture(t, (req, res) => {
    count++;
    assert.equal(req.method, 'GET');
    res.writeHead(302, { location: origin + '/other' }).end('PRIVATE');
  });
  const response = await createDirectKongFetch(config())(origin + '/routes');
  assert.equal(response.status, 302);
  assert.equal(await response.text(), '');
  assert.equal(count, 1);
});

test('scoped route names and version ownership tags must agree when reading inventory',async t=>{
  const name='tc-app-api-v2-'+'b'.repeat(32);
  let scoped=true;
  await fixture(t,(req,res)=>{
    assert.equal(req.method,'GET');
    const row={name,id:'route',tags:scoped?[...tags,'teamclu-app-api-v2']:tags};
    res.end(JSON.stringify(req.url?.includes('?')?{data:[row]}:row));
  });
  const admin=createDirectKongReader(environmentId,config());
  assert.deepEqual(await admin.listManaged('routes'),[name]);
  scoped=false;
  await assert.rejects(admin.listManaged('routes'),/ownership/);
});

test('incomplete page or ambiguous owner tags cannot be treated as complete inventory',async t=>{
  const cases=[
    {data:[],offset:'missing'},
    {data:[{name:route,tags:[...tags,'teamclu-app-api-v3']}]},
  ];
  await fixture(t,(_,res)=>res.end(JSON.stringify(cases.shift())));
  const admin=createDirectKongReader(environmentId,config());
  await assert.rejects(admin.listManaged('routes'),/pagination/);
  await assert.rejects(admin.listManaged('routes'),/ownership/);
});
