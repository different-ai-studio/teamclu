import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashKongSnapshot, compileKongRoute, appJwtSigningKey } from '../dist/index.js';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const environmentId = uuid(1), teamId = uuid(2), targetAppId = uuid(3), callerAppId = uuid(4);
const serviceId = 'isolated-test', token = Buffer.alloc(32, 123).toString('base64url');
const job = { environmentId, id: uuid(5), generation: 1, leaseToken: uuid(6), mode: 'stage-one-internal', requiredRoles: ['internal'] };
const oldRoute = 'tc-app-api-111111111111111111111111', tags = ['teamclu-app-api-stage-one', `teamclu-app-api-env-${environmentId}`];
const key = appJwtSigningKey(targetAppId);
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const projectedPem = privateKey.export({ format: 'pem', type: 'pkcs8' });
const signingKeys = [{ environmentId, teamId, appId: targetAppId, keyId: key.keyId, revision: 1, publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }) }];
const route = { environmentId, teamId, targetAppId, gatewayHost: 'provider.example.test', upstreamOrigin: 'https://origin.example.test', method: 'GET', path: '/internal/api/v1/items', callerAppIds: [callerAppId], keyId: key.keyId, privateKeyPath: key.privateKeyPath };
const caller = { environmentId, teamId, appId: callerAppId, id: uuid(7), username: `app-${uuid(7)}`, password: 'fixture-password-1234567890', credentialRevision: 1 };
const desired = compileKongRoute(route);
const snapshot = (published = true, generation = 1) => {
  const draft = { environmentId, mode: 'stage-one-internal', generation, routes: published ? [route] : [], callers: published ? [caller] : [] };
  return { ...draft, snapshotHash: hashKongSnapshot(draft) };
};
const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const empty = () => new Response(null, { status: 204 });

function deferred() {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
}

test('publish is inert unless both exact flags are on, and rejects non-loopback HTTP', async () => {
  const { readPublisherConfig } = await import('../dist/publisher-config.js');
  const cwd = new URL('..', import.meta.url);
  for (const flags of [{}, { APP_API_STAGE_ONE_ENABLED: 'true' }, { APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true' }]) {
    const run = spawnSync(process.execPath, ['dist/main.js', 'publish'], {
      cwd, env: { ...flags, APP_API_RUNTIME_STATE_DIRECTORY: '/absent', APP_API_RUNTIME_SIGNING_KEY_DIRECTORY: '/absent' }, encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, '');
  }
  await fixture(async ({ env }) => {
    for (const url of ['http://127.1:8080', 'http://localhost:8080', 'http://127.0.0.2', 'https://fixture.invalid/path', 'https://user@fixture.invalid', 'https://fixture.invalid/#a']) {
      assert.throws(() => readPublisherConfig({ ...env, APP_API_RUNTIME_CONTROL_PLANE_URL: url }), /configuration/);
    }
    assert.equal(readPublisherConfig(env).controlPlaneOrigin, 'http://127.0.0.1:8754');
  });
});

async function fixture(fn, { mountKey = true } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'stage-one-runtime-'));
  const keys = join(tmp, 'keys'), state = join(tmp, 'state');
  try {
    await mkdir(keys, { mode: 0o700 });
    await mkdir(state, { mode: 0o700 });
    if (mountKey) await writeFile(join(keys, key.filename), projectedPem, { mode: 0o600 });
    const env = {
      APP_API_STAGE_ONE_ENABLED: 'true', APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true',
      APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_RUNTIME_SERVICE_ID: serviceId,
      APP_API_RUNTIME_SERVICE_TOKEN: token, APP_API_RUNTIME_CONTROL_PLANE_URL: 'http://127.0.0.1:8754',
      APP_API_RUNTIME_STATE_DIRECTORY: state, APP_API_RUNTIME_SIGNING_KEY_DIRECTORY: keys,
    };
    await fn({ env, keys, state });
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

function simulator({ desiredSnapshot = snapshot(), projected = signingKeys, claim = job, seedService = false } = {}) {
  const calls = [];
  const routes = new Map([[oldRoute, { name: oldRoute, id: uuid(8), expression: 'previous', tags }]]);
  const services = new Map(), consumers = new Map(), plugins = [], credentials = [], groups = [];
  if (seedService) {
    const serviceId = uuid(25);
    services.set(desired.service.name, { ...desired.service, id: serviceId });
    plugins.push(...desired.plugins.map((plugin, index) => ({ ...plugin, id: uuid(30 + index), service: { id: serviceId } })));
  }
  let finishAttempts = 0;
  const abort = new AbortController();
  const hooks = {};
  async function fetcher(input, init) {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ origin: url.origin, path: url.pathname, method, body });
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    if (url.port === '8754') {
      assert.equal(init.headers.authorization, `Bearer ${token}`);
      assert.equal(init.headers['content-type'], 'application/json');
      assert.equal(method, 'POST');
      assert.equal(body.environmentId, environmentId);
      assert.equal(body.serviceId, serviceId);
      const op = url.pathname.split('/').at(-1);
      const onOperation = await hooks[op]?.(body);
      if (onOperation) return onOperation;
      if (op === 'claim') {
        assert.match(body.publisherInstance, /^[A-Za-z0-9._-]{1,200}$/);
        assert.equal(body.leaseSeconds, 60);
        if (!claim) abort.abort();
        return json({ job: claim });
      }
      assert.equal(body.id, claim.id);
      assert.equal(body.generation, claim.generation);
      assert.equal(body.leaseToken, claim.leaseToken);
      if (op === 'renew') assert.equal(body.leaseSeconds, 60);
      if (op === 'snapshot') return json({ snapshot: desiredSnapshot, signingKeys: projected });
      if (op === 'finish') {
        finishAttempts++;
        if (hooks.finishReceipt) return hooks.finishReceipt(finishAttempts);
        abort.abort();
      }
      return json({ ok: true });
    }
    assert.equal(url.origin, 'http://127.0.0.1:8001');
    assert.equal(new Headers(init.headers).get('authorization'), null);
    if (method !== 'GET') assert.equal(calls.at(-2).path, '/internal/app-api/stage-one/renew');
    const onAdmin = await hooks.admin?.(method, url, body);
    if (onAdmin) return onAdmin;
    const [, resource, name, child, childId] = url.pathname.split('/');
    const parents = { routes, services, consumers }[resource];
    const row = parents?.get(name) ?? [...(parents?.values() ?? [])].find(item => item.id === name);
    if (method === 'GET') {
      if (!name) return json({ data: [...parents.values()] });
      if (child) {
        const data = resource === 'services' ? plugins : child === 'basic-auth' ? credentials : child === 'acls' ? groups : [];
        return json({ data });
      }
      return row ? json(row) : json({}, 404);
    }
    if (method === 'PATCH' && resource === 'routes') {
      Object.assign(row, body);
      return json(row);
    }
    if (method === 'PUT') {
      parents.set(name, { ...body, name, id: row?.id ?? uuid(parents === routes ? 10 : parents === services ? 11 : 12) });
      return empty();
    }
    if (method === 'PATCH' && resource === 'plugins') {
      const plugin = plugins.find(({ id }) => id === name);
      Object.assign(plugin, body);
      return json(plugin);
    }
    if (method === 'POST' && child) {
      const row = { ...body, id: uuid(13) };
      if (child === 'plugins') plugins.push(row);
      if (child === 'basic-auth') {
        row.password = 'opaque-kong-credential';
        credentials.push(row);
      }
      if (child === 'acls') groups.push(row);
      return json(row, 201);
    }
    throw Error(`unhandled fixture request ${method} ${url.pathname} ${childId}`);
  }
  return { calls, routes, abort, hooks, fetcher };
}

async function start(env, sim) {
  const { runPublisher } = await import('../dist/stage-one-publisher.js');
  return runPublisher(env, {
    signal: sim.abort.signal, controlPlaneFetch: sim.fetcher, adminFetch: sim.fetcher, log: () => {},
  });
}

const mutations = calls => calls.filter(({ origin, method }) => origin.endsWith(':8001') && method !== 'GET');
const finishes = calls => calls.filter(({ path }) => path.endsWith('/finish')).map(({ body }) => body);

test('trusted feed pins metadata, renews before each Admin write, withdraws first, opens last and acknowledges only internal', async () => {
  const sim = simulator();
  assert.equal(Object.hasOwn(desired.plugins[0].config, 'run_on_preflight'), false);
  await fixture(async ({ env }) => start(env, sim));
  const admin = mutations(sim.calls);
  assert.deepEqual(admin.map(({ method }) => method), ['PATCH', 'PUT', 'POST', 'POST', 'POST', 'POST', 'PUT', 'POST', 'POST', 'PUT']);
  assert.ok(sim.calls.findIndex(({ path }) => path.endsWith('/prepare')) < sim.calls.indexOf(admin[0]));
  assert.equal(sim.routes.get(oldRoute).expression, 'http.method == "GET" && http.method == "POST"');
  assert.equal(sim.routes.get(desired.route.name).expression, desired.route.expression);
  assert.deepEqual(finishes(sim.calls), [{ environmentId, serviceId, id: job.id, generation: 1, leaseToken: job.leaseToken, success: true, snapshotHash: snapshot().snapshotHash }]);
});

test('missing projected key withdraws old routes and does not pin or publish desired routes', async () => {
  const sim = simulator();
  await fixture(async ({ env }) => start(env, sim), { mountKey: false });
  assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
  assert.equal(sim.routes.get(oldRoute).expression, 'http.method == "GET" && http.method == "POST"');
  assert.equal(sim.calls.some(({ path }) => path.endsWith('/prepare')), false);
  assert.equal(finishes(sim.calls)[0].errorCode, 'SIGNING_KEY_UNAVAILABLE');
});

test('stale pin or expired mutation lease cannot restore routes and never acknowledges', async () => {
  for (const staleAt of ['prepare', 'renew']) {
    const sim = simulator();
    sim.hooks[staleAt] = () => { sim.abort.abort(); return json({ error: 'stale' }, 409); };
    await fixture(async ({ env }) => start(env, sim));
    assert.deepEqual(mutations(sim.calls), []);
    assert.deepEqual(finishes(sim.calls), []);
  }
});

test('lost lease during an Admin write blocks further withdrawals, opening and acknowledgement', async () => {
  for (const rejected of [false, true]) {
    const sim = simulator();
    const later = 'tc-app-api-222222222222222222222222';
    sim.routes.set(later, { name: later, id: uuid(23), expression: 'previous', tags });
    let patched = false;
    sim.hooks.admin = method => {
      if (method !== 'PATCH') return;
      patched = true;
      if (rejected) return json({}, 400);
    };
    sim.hooks.renew = () => {
      if (patched) { sim.abort.abort(); return json({ error: 'stale' }, 409); }
    };
    await fixture(async ({ env }) => start(env, sim));
    assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
    assert.equal(sim.routes.get(later).expression, 'previous');
    assert.deepEqual(finishes(sim.calls), []);
    assert.ok(sim.calls.at(-1).path.endsWith('/renew'));
  }
});

test('ambiguous successful finish retries only the exact receipt without renewing after the initial ACK', async () => {
  const sim = simulator({ desiredSnapshot: snapshot(false), projected: [] });
  sim.hooks.finishReceipt = attempts => {
    if (attempts === 1) throw Error('private response canary');
    sim.abort.abort();
    return json({ ok: true });
  };
  await fixture(async ({ env }) => start(env, sim));
  const receipts = finishes(sim.calls);
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(sim.calls.slice(-2).map(({ path }) => path.split('/').at(-1)), ['finish', 'finish']);
});

test('withdrawal continues past a rejected route without reopening or acknowledging success', async () => {
  const sim = simulator();
  const later = 'tc-app-api-222222222222222222222222';
  sim.routes.set(later, { name: later, id: uuid(23), expression: 'previous', tags });
  sim.hooks.admin = (method, url) => {
    if (method === 'PATCH' && url.pathname === `/routes/${uuid(8)}`) return json({}, 400);
  };
  await fixture(async ({ env }) => start(env, sim));
  assert.equal(sim.routes.get(oldRoute).expression, 'previous');
  assert.equal(sim.routes.get(later).expression, 'http.method == "GET" && http.method == "POST"');
  assert.ok(mutations(sim.calls).every(({ method }) => method === 'PATCH'));
  assert.deepEqual(finishes(sim.calls).map(({ success, errorCode }) => ({ success, errorCode })), [
    { success: false, errorCode: 'PUBLISH_FAILED' },
  ]);
});

test('unknown Kong write stops all mutations and retains fence across restart', async () => {
  for (const result of [() => { throw Error('private payload'); }, () => json({ secret: 'private payload' }, 503)]) {
    const sim = simulator();
    const later = 'tc-app-api-222222222222222222222222';
    sim.routes.set(later, { name: later, id: uuid(23), expression: 'previous', tags });
    sim.hooks.admin = method => { if (method === 'PATCH') return result(); };
    await fixture(async ({ env, state }) => {
      await assert.rejects(start(env, sim), /outcome unknown/);
      assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
      assert.equal(sim.routes.get(later).expression, 'previous');
      assert.deepEqual(finishes(sim.calls), []);
      assert.ok((await readdir(state)).includes('publisher.lock'));
      const successor = simulator({ claim: null });
      await assert.rejects(start(env, successor), /fence unavailable/);
      assert.deepEqual(successor.calls, []);
    });
  }
});

test('existing owned service plugins stay installed while the new ACL becomes authoritative', async () => {
  const sim = simulator({ seedService: true });
  await fixture(async ({ env }) => start(env, sim));
  const pluginWrites = mutations(sim.calls).filter(({ path }) => path.startsWith('/plugins/') || path.endsWith('/plugins'));
  assert.deepEqual(pluginWrites.map(({ method }) => method), ['PATCH', 'PATCH', 'PATCH', 'PATCH']);
  assert.ok(finishes(sim.calls)[0].success);
});

test('wrong key at the canonical filename or wrong metadata cannot open routes', async () => {
  const { privateKey: wrongKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  for (const projected of [signingKeys, [{ ...signingKeys[0], teamId: uuid(999) }]]) {
    const sim = simulator({ projected });
    await fixture(async ({ env, keys }) => {
      if (projected === signingKeys) await writeFile(join(keys, key.filename), wrongKey.export({ type: 'pkcs8', format: 'pem' }));
      await start(env, sim);
    });
    assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
    assert.equal(finishes(sim.calls)[0].errorCode, 'SIGNING_KEY_UNAVAILABLE');
  }
});

test('bad snapshot generation, unavailable response or oversized body withdraws before reporting failure', async () => {
  for (const respond of [
    () => json({ snapshot: snapshot(true, 2), signingKeys }),
    () => json({ secret: 'private canary' }, 503),
    () => new Response(JSON.stringify({ snapshot: snapshot(), signingKeys }), { headers: { 'content-type': 'application/json', 'content-length': '10485761' } }),
  ]) {
    const sim = simulator();
    sim.hooks.snapshot = respond;
    await fixture(async ({ env }) => start(env, sim));
    assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
    assert.equal(finishes(sim.calls)[0].errorCode, 'SNAPSHOT_UNAVAILABLE');
  }
});

test('malformed or dual-role claims never reach Admin, renewal, or acknowledgment', async () => {
  for (const invalidJob of [
    { ...job, environmentId: uuid(999) },
    { ...job, generation: Number.MAX_SAFE_INTEGER + 1 },
    { ...job, requiredRoles: ['internal', 'external'] },
    { ...job, id: '' },
  ]) {
    const sim = simulator();
    sim.hooks.claim = () => {
      sim.abort.abort();
      return json({ job: invalidJob });
    };
    await fixture(async ({ env }) => start(env, sim));
    assert.equal(sim.calls.length, 1);
  }
});

test('known Kong rejection releases the physical fence and records a retryable failure', async () => {
  const sim = simulator();
  sim.hooks.admin = (method, url) => {
    if (method === 'PUT' && url.pathname.startsWith('/services/')) return json({ canary: 'sensitive response' }, 400);
  };
  await fixture(async ({ env, state }) => {
    await start(env, sim);
    assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH', 'PUT']);
    assert.equal(finishes(sim.calls)[0].errorCode, 'PUBLISH_FAILED');
    assert.equal((await readdir(state)).includes('publisher.lock'), false);
  });
});

test('current process drains a pending write before releasing its exclusive fence for restart', async () => {
  const sim = simulator({ desiredSnapshot: snapshot(false), projected: [] });
  const held = deferred();
  const writing = deferred();
  sim.hooks.admin = async method => {
    if (method !== 'PATCH') return;
    writing.resolve();
    await held.promise;
  };
  await fixture(async ({ env, state }) => {
    const original = start(env, sim);
    await writing.promise;
    sim.abort.abort();

    const competing = simulator({ claim: null });
    await assert.rejects(start(env, competing), /fence unavailable/);
    assert.ok((await readdir(state)).includes('publisher.lock'));
    assert.equal(competing.calls.length, 0);

    held.resolve();
    await original;
    assert.equal(finishes(sim.calls)[0].success, true);
    assert.equal((await readdir(state)).includes('publisher.lock'), false);
    await start(env, competing);
    assert.equal(competing.calls.length, 1);
    assert.equal((await readdir(state)).includes('publisher.lock'), false);
  });
});

test('process crash leaves the synchronized physical marker and blocks a replacement', { timeout: 5000 }, async () => {
  await fixture(async ({ env, state }) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { runPublisher } from './dist/stage-one-publisher.js';
      await runPublisher(process.env, {
        signal: new AbortController().signal,
        controlPlaneFetch(url) {
          process.send(new URL(url).pathname);
          setInterval(() => {}, 1000);
          return new Promise(() => {});
        },
      });
    `], { cwd: new URL('..', import.meta.url), env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const close = once(child, 'close');
    try {
      await Promise.race([
        once(child, 'message').then(([path]) => assert.equal(path, '/internal/app-api/stage-one/claim')),
        close.then(() => assert.fail('publisher exited before acquiring fence')),
      ]);
      child.kill('SIGKILL');
      assert.deepEqual(await close, [null, 'SIGKILL']);
      assert.ok((await readdir(state)).includes('publisher.lock'));
      const successor = simulator({ claim: null });
      await assert.rejects(start(env, successor), /fence unavailable/);
      assert.equal(successor.calls.length, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
});
