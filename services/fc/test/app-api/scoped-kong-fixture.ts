import { text } from 'node:stream/consumers';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createHash, generateKeyPairSync, randomUUID as id, randomBytes, createHmac } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createGuard } from '../../../../examples/internal-api/guard.mjs';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { mergeKongSnapshot } from '../../src/lib/app-api/kong-snapshot.js';
import {
  hashKongSnapshot,
  pruneScopedRoutes,
  publishApprovedKongSnapshot,
  verifyKongSnapshot,
} from '../../src/lib/app-api/kong-publication.js';
import { compileScopedKongRoute, type ScopedRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { appJwtSigningKey, APP_INTERNAL_JWT_ISSUER } from '../../src/lib/app-api/runtime-types.js';
import { withdrawScopedBinding } from '../../src/lib/app-api/scoped-admin-withdrawal.js';

const environmentId = '00000000-0000-4000-8000-000000000701',
  targetAppId = '00000000-0000-4000-8000-000000000702';
const path = '/internal/api/v1/items',
  origin = 'http://127.0.0.1:19541';
const secret = () => randomBytes(32).toString('base64url');
function key(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const { e, n } = publicKey.export({ format: 'jwk' });
  return {
    kid,
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    jwks: { keys: [{ e, n, kty: 'RSA', kid, alg: 'RS256', use: 'sig' }] },
    thumbprint: createHash('sha256')
      .update(JSON.stringify({ e, kty: 'RSA', n }))
      .digest('base64url'),
  };
}
type Auth = { username: string; password: string };
type Endpoint = {
  route: { gatewayHost: string; upstreamOrigin: string; attemptId: string };
  guard: ReturnType<typeof createGuard>;
  last?: string;
};
export async function fixture(t: TestContext) {
  const dir = mkdtempSync('/tmp/teamclu-api2-');
  const cleanup: (() => Promise<void> | void)[] = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const action of cleanup.reverse())
      try {
        await action();
      } catch (e) {
        errors.push(e);
      }
    if (errors.length) throw new AggregateError(errors, 'local fixture cleanup');
  });
  mkdirSync(dir + '/keys');
  const appId = id(),
    teamId = id(),
    credential = id();
  const common = { gatewayEnvironmentId: environmentId, teamId, revision: 1 };
  function caller(appEnvironmentId: string = id()) {
    const username = id();
    return {
      username,
      password: secret(),
      binding: {
        ...common,
        role: 'caller' as const,
        appId,
        appEnvironmentId,
        secretId: id(),
        reservationId: username,
      },
    };
  }
  const aTest = caller(),
    aProd = caller();
  const guardEnv = {
    TEAMCLU_INTERNAL_API_APP_ID: targetAppId,
    TEAMCLU_INTERNAL_API_DEPLOY_REVISION: 'local',
    TEAMCLU_INTERNAL_API_ISSUER: APP_INTERNAL_JWT_ISSUER,
  };
  const v1 = key(appJwtSigningKey(targetAppId).keyId);
  const legacy = {
    route: {
      environmentId,
      teamId,
      targetAppId,
      gatewayHost: 'legacy.gateway.internal',
      upstreamOrigin: 'https://legacy.local-vpc.fcapp.run',
      method: 'GET',
      path,
      callerAppIds: [appId],
      ...appJwtSigningKey(targetAppId),
      fcOriginAuth: true as const,
      attemptId: id(),
    },
    caller: {
      environmentId,
      teamId,
      appId,
      id: credential,
      username: 'app-' + credential,
      password: secret(),
      credentialRevision: 1,
    },
    guard: createGuard({ ...guardEnv, TEAMCLU_INTERNAL_API_JWKS: JSON.stringify(v1.jwks) }),
  };
  function target(label: string, c: ReturnType<typeof caller>, appEnvironmentId: string = id()) {
    const material = key('v2-' + id()),
      attemptId = id();
    const provider = { keyId: material.kid, jwks: material.jwks, thumbprint: material.thumbprint };
    const route: ScopedRoute = {
      version: 2,
      routeId: id(),
      bindingVersion: '1',
      attemptId,
      method: 'GET',
      path,
      gatewayHost: 'e-' + appEnvironmentId.replaceAll('-', '') + '.gateway.internal',
      upstreamOrigin: 'https://' + label + '.local-vpc.fcapp.run',
      keyId: material.kid,
      target: {
        ...common,
        role: 'provider',
        appId: targetAppId,
        appEnvironmentId,
        reservationId: id(),
        keyId: material.kid,
        thumbprint: material.thumbprint,
      },
      callers: [c.binding],
    };
    const guard = createGuard({
      ...guardEnv,
      TEAMCLU_INTERNAL_API_VERSION: '2',
      TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID: appEnvironmentId,
      TEAMCLU_INTERNAL_API_ATTEMPT_ID: attemptId,
      TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify({ [environmentId]: { provider } }),
    });
    return { route, material, guard };
  }
  const prod = target('prod', aTest),
    qa = target('test', aProd);
  type Target = typeof prod;
  const fresh = caller(aTest.binding.appEnvironmentId);
  const replacement = target('prod', fresh, prod.route.target.appEnvironmentId);
  const foreign = caller();
  foreign.binding.teamId = id();
  foreign.binding.appId = id();
  const remote = caller();
  remote.binding.gatewayEnvironmentId = id();
  const endpoints: Endpoint[] = [legacy, prod, qa];
  const hosts = endpoints.map((e) => new URL(e.route.upstreamOrigin).hostname);
  for (const k of [v1, prod.material]) writeFileSync(dir + '/keys/' + k.kid, k.pem, { mode: 0o600 });
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=' + hosts[0],
      '-addext',
      'subjectAltName=' + hosts.map((h) => 'DNS:' + h).join(','),
      '-keyout',
      dir + '/key.pem',
      '-out',
      dir + '/ca.pem',
    ],
    { stdio: 'ignore' },
  );
  const hits = new Map<string, number>(),
    business = new Map<string, number>();
  const tokens = new Map<string, string>();
  // Only collect timing on authenticated traffic. No JWT or claim values in diagnostics.
  const timing = { verified: 0, ahead: 0, maxLeadMs: 0 };
  t.after(() => t.diagnostic('upstream clock ' + JSON.stringify(timing)));
  const server = createServer(
    { key: readFileSync(dir + '/key.pem'), cert: readFileSync(dir + '/ca.pem') },
    (req, res) => {
      const trace = String(req.headers['x-test-request']);
      hits.set(trace, (hits.get(trace) ?? 0) + 1);
      const host = req.headers.host?.split(':')[0],
        endpoint = endpoints[hosts.indexOf(host!)];
      if (
        !endpoint ||
        !tokens.has(host!) ||
        req.headers['x-teamclu-origin-authorization'] !== 'Bearer ' + tokens.get(host!) ||
        req.headers.authorization ||
        req.headers['x-teamclu-caller-app']
      ) {
        res.writeHead(401).end();
        return;
      }
      const receivedAt = Date.now();
      const result = endpoint.guard(req, 'GET', path);
      if (result.status) {
        t.diagnostic('upstream guard rejection ' + result.status);
        res.writeHead(result.status).end();
        return;
      }
      endpoint.last = String(req.headers['x-teamclu-origin-token']);
      const { iat } = JSON.parse(Buffer.from(endpoint.last.split('.')[1], 'base64url').toString());
      timing.verified++;
      if (iat * 1000 > receivedAt) timing.ahead++;
      timing.maxLeadMs = Math.max(timing.maxLeadMs, iat * 1000 - receivedAt);
      business.set(trace, (business.get(trace) ?? 0) + 1);
      res.writeHead(200).end(JSON.stringify(result));
    },
  );
  server.listen(19543, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const child = spawn('bash', [fileURLToPath(new URL('./scoped-kong-local.sh', import.meta.url)), dir], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  cleanup.push(async () => {
    child.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0, 'local Kong runner and cleanup');
  });
  async function command(cmd: string, expected: string) {
    if (cmd) child.stdin.write(cmd + '\n');
    const line = await lines.next();
    assert.ok(!line.done && line.value.split(' ')[0] === expected, 'expected fixture ' + expected);
    return line.value;
  }
  await command('', 'READY1');
  const current = async () => {};
  const admin = createKongAdminAdapter(
    environmentId,
    origin,
    async (url, init) => {
      const r = await fetch(url, init);
      if (!r.ok && r.status !== 404) t.diagnostic([init.method, new URL(url).pathname, r.status].join(' '));
      return r;
    },
    current,
  );
  const hmac = randomBytes(32);
  async function authorize(e: Endpoint) {
    const originHost = new URL(e.route.upstreamOrigin).hostname,
      iat = Math.floor(Date.now() / 1000) - 1;
    const unsigned = [{ alg: 'HS256' }, { appId: targetAppId, originHost, iat, exp: iat + 60 }]
      .map((obj) => Buffer.from(JSON.stringify(obj)).toString('base64url'))
      .join('.');
    const token = unsigned + '.' + createHmac('sha256', hmac).update(unsigned).digest('base64url');
    const r = await fetch(origin + '/teamclu/origin-token', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ environmentId, targetAppId, originHost, attemptId: e.route.attemptId, token }),
    });
    assert.equal(r.status, 200, 'FC origin upload');
    tokens.set(originHost, token);
  }
  let generation = 0,
    phase = '',
    started = 0;
  async function publish(action: string, ...items: Target[]) {
    phase = action;
    started = Date.now();
    const raw = {
      mode: 'stage-one-internal' as const,
      environmentId,
      generation: ++generation,
      routes: [legacy.route],
      callers: [legacy.caller],
    };
    const base = { ...raw, snapshotHash: hashKongSnapshot(raw) };
    const routes = items.map((e) => e.route);
    const snapshot =
      action === 'legacy'
        ? base
        : mergeKongSnapshot(base, {
            gatewayEnvironmentId: environmentId,
            generation: String(generation),
            signerVersion: 2,
            routes,
            callers: [aTest, aProd, fresh]
              .filter((c) => routes.some((r) => r.callers.includes(c.binding)))
              .map(({ binding, password }) => ({ binding, password })),
          });
    if (action !== 'legacy') await pruneScopedRoutes(admin, current, routes);
    const receipt = await publishApprovedKongSnapshot(
      snapshot,
      () => admin,
      {
        withExclusivePublication: async (g, n, run) => {
          assert.equal(g, environmentId);
          assert.equal(n, generation);
          return run(current);
        },
      },
      {
        incremental: true,
        beforeOpeningRoutes: async () => {
          for (const row of [legacy, ...items])
            if (!tokens.has(new URL(row.route.upstreamOrigin).hostname)) await authorize(row);
        },
      },
    );
    assert.equal(await verifyKongSnapshot(snapshot, admin, current), snapshot.snapshotHash);
    t.diagnostic(
      JSON.stringify({
        phase,
        desired: generation,
        applied: receipt.generation,
        snapshot: snapshot.snapshotHash,
        attempts: [legacy, ...items].map((e) => e.route.attemptId),
      }),
    );
  }
  type Options = { method?: string; path?: string; host?: string; badPassword?: boolean };
  async function send(e: Endpoint, c: Auth, opts: Options) {
    const trace = id();
    const auth = Buffer.from(c.username + ':' + (opts.badPassword ? secret() : c.password)).toString(
      'base64',
    );
    const req = request({
      hostname: '127.0.0.1',
      port: 19540,
      path: opts.path ?? path,
      method: opts.method ?? 'GET',
      signal: AbortSignal.timeout(6000),
      headers: {
        host: opts.host ?? e.route.gatewayHost,
        authorization: 'Basic ' + auth,
        'x-test-request': trace,
        'x-teamclu-caller-app': id(),
        'x-teamclu-origin-token': 'spoof',
      },
    });
    req.end();
    const [res] = await once(req, 'response');
    const body = await text(res);
    return { trace, status: res.statusCode, body };
  }
  async function expect(e: Endpoint, c: Auth, status: number, opts: Options = {}, continuous = false) {
    const until = Date.now() + 12000;
    for (;;) {
      const { trace, status: actual, body } = await send(e, c, opts);
      assert.equal(hits.get(trace) ?? 0, actual === 200 ? 1 : 0, 'upstream hits');
      assert.equal(business.get(trace) ?? 0, actual === 200 ? 1 : 0, 'business hits');
      if (!continuous)
        t.diagnostic(
          JSON.stringify({
            phase,
            trace,
            expected: status,
            status: actual,
            ms: Date.now() - started,
            hits: hits.get(trace) ?? 0,
          }),
        );
      if (
        actual !== status &&
        !continuous &&
        Date.now() < until &&
        ((status === 200 && [403, 404, 503].includes(actual)) ||
          (status === 503 && actual === 404) ||
          (['withdraw', 'selective', 'final'].includes(phase) && actual === 200))
      ) {
        await delay(50);
        continue;
      }
      assert.equal(
        actual,
        status,
        phase + ' ' + e.route.gatewayHost + ' got ' + actual + ' hits ' + (hits.get(trace) ?? 0),
      );
      if (status === 200) {
        const expected = { callerAppId: appId, targetAppId };
        if (e !== legacy)
          Object.assign(expected, {
            gatewayEnvironmentId: environmentId,
            callerAppEnvironmentId: (c as ReturnType<typeof caller>).binding.appEnvironmentId,
            targetAppEnvironmentId: (e as Target).route.target.appEnvironmentId,
            callerReservationId: c.username,
          });
        assert.deepEqual(JSON.parse(body), expected);
      }

      return;
    }
  }
  return {
    legacy,
    prod,
    qa,
    aTest,
    aProd,
    publish,
    expect,
    async denied(e: Endpoint, c: Auth, status: number) {
      await expect(e, c, status);
      for (let i = 0; i < 5; i++) {
        await delay(200);
        await expect(e, c, status, {}, true);
      }
    },
    async negativeControls() {
      const binding = foreign.binding;
      const record = {
        binding,
        environmentId,
        appId: binding.appId,
        teamId: binding.teamId,
        id: foreign.username,
        username: foreign.username,
        password: foreign.password,
        credentialRevision: 1,
      };
      await admin.putConsumer(record);
      await admin.replaceCallerCredential(record);
      await admin.replaceCallerGroups(record.id, ['env-' + record.id]);
      assert.ok(await admin.readCaller(record));
      await expect(prod, foreign, 403);
      await expect(prod, remote, 401);
      await withdrawScopedBinding(admin, current, [prod.route], binding);
    },
    async reissue() {
      endpoints[1] = replacement;
      tokens.delete(hosts[1]);
      await this.install(replacement);
      this.rejectPriorToken(prod, replacement);
      await expect(replacement, fresh, 404);
      await publish('reissue', replacement);
      await expect(replacement, fresh, 200);
      await expect(replacement, aTest, 401);
      await publish('final');
      await this.denied(replacement, fresh, 404);
      await withdrawScopedBinding(admin, current, [], replacement.route.target);
      await withdrawScopedBinding(admin, current, [], fresh.binding);
    },
    async upgrade() {
      await command('upgrade', 'READY2');
      tokens.clear();
      await authorize(legacy);
    },
    async rejectV2() {
      const spec = compileScopedKongRoute(prod.route);
      await admin.putService(spec.service);
      const signer = spec.plugins.find((p) => p.name === 'kong-upstream-jwt')!;
      const r = await fetch(origin + '/services/' + spec.service.name + '/plugins', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: signer.name, config: signer.config }),
      });
      assert.equal(r.status, 400, 'v1-only schema must refuse v2');
      assert.ok(/version|target_app_environment_id/.test(await r.text()));
    },
    async install(e: Target) {
      writeFileSync(dir + '/keys/' + e.material.kid, e.material.pem, { mode: 0o600 });
      await command('key ' + e.material.kid, 'KEY');
    },
    async pid() {
      const line = await command('pid', 'PID');
      assert.match(line, /^PID [1-9]\d* .+/);
      return line;
    },
    rejectPriorToken(from: Endpoint, to: Endpoint) {
      assert.ok(from.last);
      assert.equal(
        to.guard({ url: path, method: 'GET', headers: { 'x-teamclu-origin-token': from.last } }, 'GET', path)
          .status,
        401,
      );
    },
    async continuous(run: () => Promise<void>, keep: 'both' | 'legacy' | 'all' = 'both') {
      let active = true,
        count = 0;
      const traffic = (async () => {
        while (active) {
          await expect(legacy, legacy.caller, 200, {}, true);
          count++;
          if (keep !== 'legacy') {
            await expect(prod, aTest, 200, {}, true);
            count++;
          }
          if (keep === 'all') {
            await expect(qa, aProd, 200, {}, true);
            count++;
          }
          await delay(30);
        }
      })();
      const done = traffic.then(
        () => null,
        (err) => err,
      );
      try {
        await run();
      } finally {
        active = false;
        const error = await done;
        if (error) throw error;
      }
      assert.ok(count >= 4);
      t.diagnostic(phase + ' retained requests ' + count);
    },
    async withdraw() {
      for (const b of [prod.route.target, qa.route.target, aProd.binding, aTest.binding])
        await withdrawScopedBinding(admin, current, [], b);
    },
  };
}
