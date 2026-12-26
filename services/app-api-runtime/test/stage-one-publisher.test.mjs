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
  let nextChildId = 100;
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
    if (method === 'DELETE' && resource === 'consumers' && childId) {
      const children = child === 'basic-auth' ? credentials : groups;
      const index = children.findIndex(({ id }) => id === childId);
      assert.notEqual(index, -1);
      children.splice(index, 1);
      return empty();
    }
    if (method === 'POST' && child) {
      const row = { ...body, id: uuid(nextChildId++) };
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

const runId = uuid(71);
const qaConfig = env => ({
  APP_API_RUNTIME_QA_ENVIRONMENT_ID: env.APP_API_GATEWAY_ENVIRONMENT_ID,
  APP_API_RUNTIME_QA_SERVICE_ID: env.APP_API_RUNTIME_SERVICE_ID,
  APP_API_RUNTIME_QA_SERVICE_TOKEN: env.APP_API_RUNTIME_SERVICE_TOKEN,
  APP_API_RUNTIME_QA_CONTROL_PLANE_URL: env.APP_API_RUNTIME_CONTROL_PLANE_URL,
  APP_API_RUNTIME_QA_STATE_DIRECTORY: env.APP_API_RUNTIME_STATE_DIRECTORY,
  APP_API_RUNTIME_QA_SIGNING_KEY_DIRECTORY: env.APP_API_RUNTIME_SIGNING_KEY_DIRECTORY,
});
const qaArgs = (deadlineMs = Date.now() + 10_000) => [environmentId, runId, new Date(deadlineMs).toISOString(), '1', '2'];
async function startOnce(env, sim, args = qaArgs()) {
  const { runBoundedPublisher } = await import('../dist/stage-one-publisher.js');
  return runBoundedPublisher(env, args, {
    signal: sim.abort.signal, controlPlaneFetch: sim.fetcher, adminFetch: sim.fetcher,
    log: entry => sim.events.push(entry),
  });
}

const mutations = calls => calls.filter(({ origin, method }) => origin.endsWith(':8001') && method !== 'GET');
const finishes = calls => calls.filter(({ path }) => path.endsWith('/finish')).map(({ body }) => body);

test('bounded CLI needs isolated configuration, exact generations and an absolute capped deadline', async () => {
  const cwd = new URL('..', import.meta.url);
  const run = spawnSync(process.execPath, ['dist/publish-once.js', ...qaArgs()], { cwd, env: {}, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /INVALID_CONFIGURATION/);
  await fixture(async ({ env, state }) => {
    const qa = qaConfig(env);
    const sim = { ...simulator(), events: [] };
    await assert.rejects(startOnce({ ...env, ...qa }, sim), /INVALID_CONFIGURATION/);
    await assert.rejects(startOnce({ ...qa, APP_API_RUNTIME_QA_CONTROL_PLANE_URL: 'https://fixture.invalid' }, sim), /INVALID_CONFIGURATION/);
    await assert.rejects(startOnce(qa, sim, [...qaArgs().slice(0, -1), '3']), /INVALID_CONFIGURATION/);
    await assert.rejects(startOnce(qa, sim, qaArgs(Date.now() + 13 * 60_000)), /INVALID_CONFIGURATION/);
    await assert.rejects(startOnce(qa, sim, qaArgs(Date.now() - 1)), /DEADLINE_EXCEEDED/);
    assert.deepEqual(sim.calls, []);
    assert.deepEqual(await readdir(state), []);
    const ordinary = spawnSync(process.execPath, ['dist/main.js', 'publish'], { cwd, env: qa, encoding: 'utf8' });
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.deepEqual(await readdir(state), []);
  });
});

test('bounded worker acknowledges the two expected generations in order and stops without another claim', async () => {
  const sim = { ...simulator(), events: [] };
  const next = { ...job, generation: 2, id: uuid(72), leaseToken: uuid(73) };
  const jobs = [job, null, next];
  sim.hooks.claim = ({ publisherInstance }) => {
    assert.equal(publisherInstance, runId);
    return json({ job: jobs.shift() });
  };
  for (const operation of ['snapshot', 'prepare', 'renew', 'finish']) {
    sim.hooks[operation] = body => {
      const expected = body.generation === 1 ? job : next;
      assert.equal(body.id, expected.id);
      assert.equal(body.leaseToken, expected.leaseToken);
      if (operation === 'snapshot') return json(body.generation === 1
        ? { snapshot: snapshot(), signingKeys }
        : { snapshot: snapshot(false, 2), signingKeys: [] });
      return json({ ok: true });
    };
  }
  await fixture(async ({ env, state }) => {
    await startOnce(qaConfig(env), sim);
    assert.deepEqual(jobs, []);
    assert.equal((await readdir(state)).includes('publisher.lock'), false);
    assert.equal(sim.routes.get(desired.route.name).expression, 'http.method == "GET" && http.method == "POST"');
    assert.deepEqual(finishes(sim.calls).map(entry => [entry.generation, entry.snapshotHash]), [[1, snapshot().snapshotHash], [2, snapshot(false, 2).snapshotHash]]);
    assert.deepEqual(sim.events.filter(event => event.event === 'receipt'), [
      { event: 'receipt', environmentId, runId, jobId: job.id, generation: 1, snapshotHash: snapshot().snapshotHash },
      { event: 'receipt', environmentId, runId, jobId: next.id, generation: 2, snapshotHash: snapshot(false, 2).snapshotHash },
    ]);
    assert.doesNotMatch(JSON.stringify(sim.events), new RegExp(`${token}|${job.leaseToken}|fixture-password|PRIVATE KEY`));
  });
});

test('bounded worker rejects an unplanned claim or stale lease without touching Kong', async () => {
  for (const stale of [false, true]) {
    const sim = { ...simulator(), events: [] };
    if (stale) sim.hooks.prepare = () => json({ error: 'private canary' }, 409);
    else sim.hooks.claim = () => json({ job: { ...job, generation: 2 } });
    await fixture(async ({ env }) => {
      await assert.rejects(startOnce(qaConfig(env), sim), stale ? /STALE_PUBLICATION/ : /UNEXPECTED_GENERATION/);
      assert.equal(sim.calls.some(({ origin }) => origin.endsWith(':8001')), false);
      assert.deepEqual(finishes(sim.calls), []);
      assert.doesNotMatch(JSON.stringify(sim.events), /private canary/);
    });
  }
});

test('bounded worker withdraws and refuses a positive G1 ACK for a missing or empty grant', async () => {
  for (const privateInput of [{ signingKeys: [] }, { snapshot: snapshot(false), signingKeys: [] }]) {
    const sim = { ...simulator(), events: [] };
    sim.hooks.snapshot = () => json(privateInput);
    sim.hooks.finish = () => json({ ok: true });
    await fixture(async ({ env }) => {
      await assert.rejects(startOnce(qaConfig(env), sim), /SNAPSHOT_UNAVAILABLE/);
      assert.deepEqual(finishes(sim.calls).map(({ generation, success, errorCode }) =>
        ({ generation, success, errorCode })), [{ generation: 1, success: false, errorCode: 'SNAPSHOT_UNAVAILABLE' }]);
      assert.equal(sim.calls.some(({ path }) => path.endsWith('/prepare')), false);
      assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
      assert.equal(sim.routes.get(oldRoute).expression, 'http.method == "GET" && http.method == "POST"');
      assert.equal(sim.events.some(event => event.event === 'receipt'), false);
    });
  }
});

test('bounded worker withdraws and refuses a positive G2 ACK while a grant remains', async () => {
  const sim = { ...simulator(), events: [] };
  const next = { ...job, generation: 2, id: uuid(72), leaseToken: uuid(73) };
  const jobs = [job, next];
  sim.hooks.claim = () => json({ job: jobs.shift() });
  sim.hooks.snapshot = ({ generation }) => json({ snapshot: snapshot(true, generation), signingKeys });
  for (const operation of ['prepare', 'renew', 'finish']) sim.hooks[operation] = () => json({ ok: true });
  await fixture(async ({ env }) => {
    await assert.rejects(startOnce(qaConfig(env), sim), /SNAPSHOT_UNAVAILABLE/);
    assert.deepEqual(finishes(sim.calls).map(({ generation, success, errorCode }) =>
      ({ generation, success, errorCode })), [
      { generation: 1, success: true, errorCode: undefined },
      { generation: 2, success: false, errorCode: 'SNAPSHOT_UNAVAILABLE' },
    ]);
    assert.deepEqual(sim.events.filter(event => event.event === 'receipt').map(event => event.generation), [1]);
    assert.equal(sim.calls.some(({ path, body }) => path.endsWith('/prepare') && body.generation === 2), false);
    assert.equal(sim.routes.get(desired.route.name).expression, 'http.method == "GET" && http.method == "POST"');
  });
});

test('bounded worker aborts a pending claim without continuing a late claim or polling again', { timeout: 5000 }, async () => {
  const sim = { ...simulator(), events: [] };
  const fetcher = sim.fetcher;
  sim.fetcher = async (input, init) => {
    if (!input.endsWith('/claim')) return fetcher(input, init);
    const response = await fetcher(input, init);
    if (!init.signal.aborted) await once(init.signal, 'abort');
    return response;
  };
  await fixture(async ({ env, state }) => {
    await assert.rejects(startOnce(qaConfig(env), sim, qaArgs(Date.now() + 150)), /DEADLINE_EXCEEDED/);
    assert.deepEqual(sim.calls.map(({ path }) => path), ['/internal/app-api/stage-one/claim']);
    assert.equal((await readdir(state)).includes('publisher.lock'), false);
  });
});

test('bounded worker reports no authenticated receipt when finish confirms only after the cutoff', { timeout: 5000 }, async () => {
  const sim = { ...simulator(), events: [] };
  sim.hooks.finish = () => json({ ok: true });
  const fetcher = sim.fetcher;
  sim.fetcher = async (input, init) => {
    const response = await fetcher(input, init);
    if (input.endsWith('/finish') && !init.signal.aborted) await once(init.signal, 'abort');
    return response;
  };
  await fixture(async ({ env, state }) => {
    await assert.rejects(startOnce(qaConfig(env), sim, qaArgs(Date.now() + 500)), /DEADLINE_EXCEEDED/);
    assert.equal(finishes(sim.calls).length, 1);
    assert.equal(finishes(sim.calls)[0].snapshotHash, snapshot().snapshotHash);
    assert.equal(sim.events.some(event => event.event === 'receipt'), false);
    assert.equal((await readdir(state)).includes('publisher.lock'), false);
    assert.ok(sim.calls.at(-1).path.endsWith('/finish'));
  });
});

test('bounded worker keeps the fence and emits no receipt when the deadline interrupts an Admin write', { timeout: 5000 }, async () => {
  const sim = { ...simulator(), events: [] };
  const fetcher = sim.fetcher;
  sim.fetcher = async (input, init) => {
    const response = await fetcher(input, init);
    if (new URL(input).port === '8001' && init.method === 'PATCH') {
      if (!init.signal.aborted) await once(init.signal, 'abort');
      init.signal.throwIfAborted();
    }
    return response;
  };
  await fixture(async ({ env, state }) => {
    await assert.rejects(startOnce(qaConfig(env), sim, qaArgs(Date.now() + 500)), /outcome unknown/);
    assert.deepEqual(mutations(sim.calls).map(({ method }) => method), ['PATCH']);
    assert.deepEqual(finishes(sim.calls), []);
    assert.equal(sim.events.some(event => event.event === 'receipt'), false);
    assert.equal((await readdir(state)).includes('publisher.lock'), true);
    const rival = { ...simulator(), events: [] };
    await assert.rejects(startOnce(qaConfig(env), rival), /fence unavailable/);
    assert.deepEqual(rival.calls, []);
  });
});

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
