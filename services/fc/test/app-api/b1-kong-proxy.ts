import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGuard } from '../../../../examples/internal-api/guard.mjs';
import { APP_INTERNAL_JWT_ISSUER, scopedSigningKey } from '../../src/lib/app-api/runtime-types.js';
import type { ScopedAttempt } from '../../src/lib/app-api/scoped-projection.js';

const environmentId = '00000000-0000-0010-0000-000000000101';
const targetAppId = '00000000-0000-0010-0000-000000000012';
const hosts = ['prod.cn-hangzhou-vpc.fcapp.run', 'test.cn-hangzhou-vpc.fcapp.run'];
type Options = { badPassword?: boolean; method?: string; path?: string; host?: string };
type Endpoint = {
  environment: string;
  attempt: string;
  guard: ReturnType<typeof createGuard>;
  tokens: Map<string, number>;
};

// Same offline runner as scoped-kong-fixture. Only the controller owns route publication.
export async function startProxy(t: TestContext) {
  assert.equal(process.env.APP_API_SCOPED_LIVE, '1');
  const dir = mkdtempSync('/tmp/teamclu-b1-proxy-');
  const cleanup: (() => void | Promise<void>)[] = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const action of cleanup.reverse()) {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'B1 proxy cleanup');
  });
  mkdirSync(dir + '/keys');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=' + hosts[0],
      '-addext', 'subjectAltName=' + hosts.map((h) => 'DNS:' + h).join(','),
      '-keyout', dir + '/key.pem', '-out', dir + '/ca.pem',
    ],
    { stdio: 'ignore' },
  );
  const endpoints = new Map<string, Endpoint>();
  const counts = new Map<string, number>();
  const server = createServer(
    { key: readFileSync(dir + '/key.pem'), cert: readFileSync(dir + '/ca.pem') },
    (req, res) => {
      const trace = String(req.headers['x-test-request']);
      counts.set(trace, (counts.get(trace) ?? 0) + 1);
      const endpoint = endpoints.get(req.headers.host?.split(':')[0] ?? '');
      const expires = endpoint?.tokens.get(String(req.headers['x-teamclu-origin-authorization']));
      if (!expires || expires <= Date.now() || req.headers.authorization || req.headers['x-teamclu-caller-app']) {
        res.writeHead(401).end();
        return;
      }
      const result = endpoint.guard(req, 'GET', '/internal/api/v1/items');
      res.writeHead(result.status ?? 200).end(JSON.stringify(result));
    },
  );
  server.listen(19543, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => {
    server.close();
    server.closeAllConnections();
    assert.equal(counts.size, 0, 'unattributed upstream hits');
  });

  const runner = fileURLToPath(new URL('./scoped-kong-local.sh', import.meta.url));
  const child = spawn('bash', [runner, dir, 'b1'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, APP_SECRETS_ENCRYPTION_KEY: undefined },
  });
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  cleanup.push(async () => {
    child.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0, 'Kong runner and cleanup');
  });
  async function command(cmd: string, expected: string) {
    if (cmd) child.stdin.write(cmd + '\n');
    const line = await lines.next();
    assert.ok(!line.done && line.value.split(' ')[0] === expected, 'expected fixture ' + expected);
    return line.value;
  }
  await command('', 'READY1');
  await command('upgrade', 'READY2');

  const hmac = randomBytes(32);
  const deployments = new Map<string, Readonly<Record<string, string>>>();
  cleanup.push(() => deployments.clear());
  function deployed(id: string, app: string, environment: string, revision: string | null) {
    const env = deployments.get(id);
    assert.ok(
      env && env.TEAMCLU_INTERNAL_API_VERSION === '2' &&
      env.TEAMCLU_INTERNAL_API_ISSUER === APP_INTERNAL_JWT_ISSUER &&
      env.TEAMCLU_INTERNAL_API_ATTEMPT_ID === id &&
      env.TEAMCLU_INTERNAL_API_APP_ID === app &&
      env.TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID === environment &&
      revision && env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION === revision,
      'missing or mismatched captured deployment',
    );
    return env;
  }
  function credentials(a: ScopedAttempt): { username: string; password: string } {
    const env = deployed(a.callerDeploymentId, a.callerAppId, a.callerAppEnvironmentId, a.callerArtifact[1]);
    try {
      const caller = JSON.parse(env.TEAMCLU_INTERNAL_API_GATEWAYS)[environmentId].caller;
      if (a.gatewayEnvironmentId === environmentId && caller.username === a.caller.reservationId &&
          typeof caller.password === 'string' && /^[\w-]{43}$/.test(caller.password) &&
          Array.isArray(caller.targets) && caller.targets.includes(a.gatewayHost)) {
        return { username: caller.username, password: caller.password };
      }
    } catch {
      // Discard parser errors, which may contain plaintext credentials.
    }
    throw Error('invalid captured caller configuration');
  }
  return {
    capture(deploymentId: string, variables: Record<string, string>) {
      assert.ok(!deployments.has(deploymentId), 'deployment already captured');
      deployments.set(deploymentId, Object.freeze({ ...variables }));
    },
    passwordChanged(old: ScopedAttempt, next: ScopedAttempt): boolean {
      return credentials(old).password !== credentials(next).password;
    },
    async pid(): Promise<string> {
      const line = await command('pid', 'PID');
      assert.match(line, /^PID [1-9]\d* .+/);
      return line;
    },
    async install(keyId: string, pem: string) {
      const file = dir + '/keys/' + scopedSigningKey(keyId).filename;
      writeFileSync(file, pem, { mode: 0o600, flag: 'wx' });
      try {
        await command('key ' + keyId, 'KEY');
      } finally {
        rmSync(file);
      }
    },
    async remove(keyId: string) {
      await command('remove ' + scopedSigningKey(keyId).filename, 'REMOVED');
    },
    async register(a: ScopedAttempt) {
      const { attemptId, targetAppEnvironmentId, upstreamOrigin } = a;
      assert.equal(a.gatewayEnvironmentId, environmentId);
      assert.equal(a.targetAppId, targetAppId);
      // Placement owns a separate opaque host_id, independent of the environment UUID.
      assert.match(a.gatewayHost, /^e-[0-9a-f]{32}\.gateway\.test$/);
      const originHost = new URL(upstreamOrigin).hostname;
      assert.ok(hosts.includes(originHost) && upstreamOrigin === 'https://' + originHost);
      const previous = endpoints.get(originHost);
      if (previous) assert.equal(previous.environment, targetAppEnvironmentId);
      assert.equal(attemptId, a.targetDeploymentId);
      const guard = createGuard(deployed(a.targetDeploymentId, targetAppId, targetAppEnvironmentId, a.targetArtifact[1]));
      const iat = Math.floor(Date.now() / 1000) - 1;
      const exp = iat + 60;
      const unsigned = [{ alg: 'HS256' }, { appId: targetAppId, originHost, attemptId, iat, exp }]
        .map((obj) => Buffer.from(JSON.stringify(obj)).toString('base64url'))
        .join('.');
      const token = unsigned + '.' + createHmac('sha256', hmac).update(unsigned).digest('base64url');
      // Keep valid tokens for in-flight traffic only within the same deployment.
      const tokens = previous?.attempt === attemptId ? previous.tokens : new Map<string, number>();
      for (const [k, expiry] of tokens) if (expiry <= Date.now()) tokens.delete(k);
      tokens.set('Bearer ' + token, exp * 1000);
      endpoints.set(originHost, { environment: targetAppEnvironmentId, attempt: attemptId, guard, tokens });
      const response = await fetch('http://127.0.0.1:19541/teamclu/origin-token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environmentId, targetAppId, originHost, attemptId, token }),
      });
      assert.equal(response.status, 200, 'FC origin upload');
      assert.deepEqual(await response.json(), { ok: true });
    },
    async send(a: ScopedAttempt, opts: Options = {}): Promise<{ requestId: string; status: number; hits: number }> {
      const requestId = randomUUID();
      const { username, password } = credentials(a);
      const auth = Buffer.from(username + ':' + (opts.badPassword ? randomBytes(32).toString('base64url') : password));
      const req = request({
        hostname: '127.0.0.1',
        port: 19540,
        path: opts.path ?? a.path,
        method: opts.method ?? a.method,
        signal: AbortSignal.timeout(6000),
        headers: {
          host: opts.host ?? a.gatewayHost,
          authorization: 'Basic ' + auth.toString('base64'),
          'x-test-request': requestId,
          'x-teamclu-caller-app': randomUUID(),
          'x-teamclu-origin-token': 'spoof',
        },
      });
      req.end();
      const [res] = await once(req, 'response');
      const body = await text(res);
      const status = res.statusCode;
      const hits = counts.get(requestId) ?? 0;
      counts.delete(requestId);
      assert.equal(hits, status === 200 ? 1 : 0, 'upstream hits for ' + requestId + ' status ' + status);
      if (status === 200) {
        assert.deepEqual(JSON.parse(body), {
          callerAppId: a.callerAppId,
          callerAppEnvironmentId: a.callerAppEnvironmentId,
          callerReservationId: a.caller.reservationId,
          targetAppId: a.targetAppId,
          targetAppEnvironmentId: a.targetAppEnvironmentId,
          gatewayEnvironmentId: a.gatewayEnvironmentId,
        });
      }
      return { requestId, status, hits };
    },
  };
}
