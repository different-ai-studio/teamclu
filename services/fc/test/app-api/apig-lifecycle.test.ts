import { servingFixture } from './scoped-fc-fixture.js';
import { buildScopedDeployment } from '../../src/lib/app-api/deploy-receipt.js';
import { createScopedFcReadback } from '../../src/lib/app-api/scoped-fc-readback.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { deployment } from './b1-deployment-fixture.js';
import { grantArguments } from '../../src/lib/app-api/b1-grants.js';
import { openScoped } from '../../src/lib/provisioning/environment-secrets.js';
import { servingRow } from './b1-serving-fixture.js';
import * as api from '../../src/lib/app-environments/api.js';
import { getFunctionForVerification } from '../../src/lib/app-platform/aliyun/fc.js';
import { setAppPlatformForTests, type AppPlatformResolution } from '../../src/lib/app-platform/index.js';

function config(gatewayEnvironmentId: string, target: string) {
  return {
    APP_API_APIG_ADMISSION_ENABLED: 'true',
    APP_API_APIG_CONFIG: JSON.stringify({
      gatewayEnvironmentId,
      instanceId: 'gw',
      httpApiId: 'api',
      environmentId: 'env',
      accountId: '123',
      region: 'cn-hangzhou',
      domainIds: { [target + '.internal.example']: 'dom' },
      privateSuffix: 'internal.example',
      privateDnsVerified: true,
      quotaVerified: true,
    }),
  };
}

function lifecycle(provider = false) {
  const f = deployment(false, provider);
  const target = f.targetLive.appEnvironmentId;
  const gateway = (provider ? f.row.providers[0] : f.row.callers[0]).binding.gatewayEnvironmentId;
  const env = { ...f.deps.env, ...config(gateway, target) };
  f.deps.env = env;
  if (provider) {
    f.row.providers = [];
    Object.assign(f.row, { apigTargets: [gateway] });
  } else {
    const { binding, secret } = f.row.callers[0];
    const { p_ciphertext, p_secret } = grantArguments(
      {
        callerAppId: binding.appId,
        callerAppEnvironmentId: binding.appEnvironmentId,
        targetAppId: f.targetLive.appId,
        targetAppEnvironmentId: target,
        operationId: randomUUID(),
        method: 'GET',
        path: '/internal/api/v1/demo',
      },
      env,
    );
    Object.assign(binding, { secretId: p_secret });
    Object.assign(secret, { id: p_secret, ciphertext: p_ciphertext });
    Object.assign(f.row.callers[0], { mode: 'apig', targets: [target] });
  }
  return { ...f, targetEnvironment: target, gateway, env };
}

test('APIG delivers only the enrolled Key, pinned host and fingerprint to the approved B2 attempt', async (t) => {
  t.after(installOriginEnv());
  const f = lifecycle();
  const { binding, secret } = f.row.callers[0];
  const key = openScoped(
    { appId: binding.appId, appEnvironmentId: binding.appEnvironmentId, kind: secret.kind },
    secret,
    f.env,
  );
  const op = await f.prepare(false);
  f.input.b1Deployment = op!.source;
  const result = await f.release();
  const actual = f.writes[0];
  assert.deepEqual(JSON.parse(actual.TEAMCLU_INTERNAL_API_GATEWAYS), {
    [f.gateway]: {
      caller: {
        mode: 'apig',
        apiKey: key,
        version: 1,
        fingerprint: createHash('sha256').update(key).digest('hex'),
        targets: [f.targetEnvironment + '.internal.example'],
      },
    },
  });
  assert.equal(actual.TEAMCLU_INTERNAL_API_ISSUER, undefined);
  const receipt = op!.gateway(result.deploymentEvidence, actual, f.env);
  assert.ok(!JSON.stringify(receipt).includes(key));
  assert.throws(() =>
    op!.gateway(result.deploymentEvidence, { ...actual, TEAMCLU_INTERNAL_API_ATTEMPT_ID: randomUUID() }, f.env),
  );
});

test('APIG target needs no signing enrollment or Kong variables', async (t) => {
  t.after(installOriginEnv());
  const f = lifecycle(true);
  const op = await f.prepare(false);
  f.input.b1Deployment = op!.source;
  const result = await f.release();
  assert.deepEqual(JSON.parse(f.writes[0].TEAMCLU_INTERNAL_API_GATEWAYS), {
    [f.gateway]: { provider: { mode: 'apig' } },
  });
  assert.equal(f.writes[0].TEAMCLU_INTERNAL_API_ISSUER, undefined);
  assert.ok(op!.gateway(result.deploymentEvidence, f.writes[0], f.env));
});

test('APIG rejects lost or foreign secrets, unknown hosts, and revocation between archive check and write', async (t) => {
  t.after(installOriginEnv());
  for (const change of ['loss', 'sibling', 'gateway', 'host', 'revoke']) {
    const f = lifecycle();
    const caller = f.row.callers[0];
    if (change === 'loss') caller.secret.ciphertext = '';
    if (change === 'sibling') caller.secret.app_environment_id = randomUUID();
    if (change === 'gateway') Object.assign(caller.binding, { gatewayEnvironmentId: randomUUID() });
    if (change === 'host') caller.targets = [randomUUID()];
    if (change === 'revoke')
      f.archive.check = (_, __, checksum) => {
        f.row.callers = [];
        return checksum;
      };
    await assert.rejects(async () => {
      const op = await f.prepare(false);
      f.input.b1Deployment = op!.source;
      await f.release();
    });
    assert.equal(f.writes.length, 0);
  }
});

test('only immutable numeric versions can reach GetFunction verification', async () => {
  const client = {
    async getFunctionWithOptions(_: string, request: { qualifier: string }) {
      return request.qualifier;
    },
  };
  assert.equal(await getFunctionForVerification(client, 'demo', AbortSignal.timeout(1000), '17'), '17');
});

test('APIG observes a fixed version against B1 current release and rejects alias, drift and obsolete receipt', async (t) => {
  const { row, scope, id, env } = servingRow(t);
  const { gatewayEnvironmentId, appId, appEnvironmentId } = scope;
  const settings = {
    ...env,
    ...config(gatewayEnvironmentId, appEnvironmentId),
    ALIYUN_ACCOUNT_ID: '123',
    APP_API_APIG_VERSIONS: JSON.stringify([{ appId, appEnvironmentId, qualifier: '17' }]),
  };
  Object.assign(row, { apiServingEpoch: '5', scopedBindings: null });
  Object.assign(row.material, { callers: [], apigTargets: [gatewayEnvironmentId] });
  let seen = 0;
  const actual = {
    functionName: row.fcFunctionName,
    functionId: 'func-1',
    codeChecksum: '457',
    functionArn: 'acs:fc:cn-hangzhou:123:functions/' + row.fcFunctionName,
    environmentVariables: {
      TEAMCLU_DEPLOY_MARKER: 'a'.repeat(32),
      TEAMCLU_INTERNAL_API_VERSION: '2',
      TEAMCLU_INTERNAL_API_APP_ID: appId,
      TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID: appEnvironmentId,
      TEAMCLU_INTERNAL_API_ATTEMPT_ID: id,
      TEAMCLU_INTERNAL_API_DEPLOY_REVISION: row.deployment.artifactDigest,
      TEAMCLU_INTERNAL_API_GATEWAYS: JSON.stringify({ [gatewayEnvironmentId]: { provider: { mode: 'apig' } } }),
    },
  };
  setAppPlatformForTests(
    () =>
      ({
        platform: {
          region: 'cn-hangzhou',
          compute: {
            async getFunctionVersion(name: string, region: string, qualifier: string) {
              assert.deepEqual([name, region, qualifier], [row.fcFunctionName, 'cn-hangzhou', '17']);
              seen++;
              return actual;
            },
          },
        },
      }) as unknown as AppPlatformResolution,
  );
  const records: unknown[] = [];
  let race = false;
  const rpc = async (name: string, args: Record<string, unknown>) => {
    if (name === 'app_api_b1_serving') {
      if (race && seen > 1) Object.assign(row, { apiServingEpoch: '7' });
      return structuredClone(row);
    }
    assert.equal(name, 'app_api_apig_verified');
    records.push(args);
    return true;
  };
  const verify = () => api.verifyApigDeployment(rpc, settings, AbortSignal.timeout(2000));
  await verify();
  assert.equal(seen, 1);
  assert.deepEqual(records, [
    {
      p_gateway: gatewayEnvironmentId,
      p_environment: appEnvironmentId,
      p_attempt: id,
      p_qualifier: '17',
      p_epoch: '5',
      p_binding_revision: '1',
    },
  ]);
  race = true;
  await assert.rejects(verify());
  race = false;
  actual.codeChecksum = '777';
  await assert.rejects(verify());
  actual.codeChecksum = '457';
  row.deployment.verifiedId = randomUUID();
  await assert.rejects(verify());
  row.deployment.verifiedId = id;
  settings.APP_API_APIG_VERSIONS = JSON.stringify([{ appId, appEnvironmentId, qualifier: 'LATEST' }]);
  await assert.rejects(verify());
  assert.equal(records.length, 1);
});

test('an APIG gateway cannot silently reinterpret a legacy enrollment as a Key or publish Basic', async (t) => {
  t.after(installOriginEnv());
  const f = deployment();
  const gateway = f.row.callers[0].binding.gatewayEnvironmentId;
  f.deps.env = { ...f.deps.env, ...config(gateway, f.targetLive.appEnvironmentId) };
  await assert.rejects(f.prepare(false));
  const op = await f.prepare(true);
  f.input.b1Deployment = op!.source;
  await assert.rejects(f.release(), { providerOutcome: 'not_written' });
  assert.equal(f.writes.length, 0);
});

test('ambiguous FC failure cannot finalize or redeliver a new APIG key', async (t) => {
  t.after(installOriginEnv());
  const f = lifecycle();
  const op = await f.prepare(false);
  f.input.b1Deployment = op!.source;
  f.fc.error = new Error('dispatch timeout');
  await assert.rejects(f.release(), { providerOutcome: 'unknown' });
  await assert.rejects(f.release(), { providerOutcome: 'not_written' });
  assert.equal(f.writes.length, 0);
});

test('the legacy Kong readback cannot export an APIG Key', async (t) => {
  const { caller, callerLive, scope, env } = servingFixture(t);
  const target = randomUUID();
  const settings = { ...env, ...config(scope.gatewayEnvironmentId, target) };
  Object.assign(caller.callers[0], { mode: 'apig', targets: [target] });
  callerLive.variables = buildScopedDeployment(
    { ...scope, teamId: caller.teamId, attemptId: caller.deploymentId, revision: caller.artifact[1]! },
    caller.callers,
    [],
    settings,
  );
  const legacy = createScopedFcReadback(
    async () => caller,
    settings,
    () => ({ routeDomain: 'origin.test', activeKey: { version: 'a', masterKey: Buffer.alloc(32, 1) } }),
  );
  await assert.rejects(legacy(scope, AbortSignal.timeout(2000)), /unavailable/);
});

test('DNS caller deploys the private endpoint and its distinct HTTP Host together', async t => {
  t.after(installOriginEnv());
  const f = lifecycle();
  const upstream = 'opaque.cn-hangzhou-vpc.fcapp.run';
  Object.assign(f.row.callers[0], { mode: 'apig-dns', originHosts: { [f.targetEnvironment]: upstream } });
  const endpoint = f.targetEnvironment + '.internal.example';
  f.env.APP_API_APIG_CONFIG = JSON.stringify({ ...JSON.parse(f.env.APP_API_APIG_CONFIG), originDomainIds: { [upstream]: 'dom' } });
  const op = await f.prepare(false);
  f.input.b1Deployment = op!.source;
  await f.release();
  const caller = JSON.parse(f.writes[0].TEAMCLU_INTERNAL_API_GATEWAYS)[f.gateway].caller;
  assert.deepEqual(caller.targets, [endpoint]);
  assert.deepEqual(caller.hostHeaders, { [endpoint]: upstream });
  assert.equal(f.writes[0].TEAMCLU_INTERNAL_ORIGIN_KEY, undefined);
});

test('DNS caller requires the pinned origin and the configured domain to agree before deployment', async t => {
  t.after(installOriginEnv());
  for (const mismatch of ['unconfigured', 'missing', 'changed', 'foreign']) {
    const f = lifecycle();
    const host = 'demo.cn-hangzhou-vpc.fcapp.run';
    Object.assign(f.row.callers[0], { mode: 'apig-dns' });
    if (mismatch !== 'missing') Object.assign(f.row.callers[0], {
      originHosts: { [mismatch === 'foreign' ? randomUUID() : f.targetEnvironment]: host },
    });
    if (mismatch !== 'unconfigured') {
      const expected = mismatch === 'changed' ? 'other.cn-hangzhou-vpc.fcapp.run' : host;
      f.env.APP_API_APIG_CONFIG = JSON.stringify({ ...JSON.parse(f.env.APP_API_APIG_CONFIG), originDomainIds: { [expected]: 'dom' } });
    }
    await assert.rejects(async () => {
      const op = await f.prepare(false);
      f.input.b1Deployment = op!.source;
      await f.release();
    }, mismatch);
    assert.equal(f.writes.length, 0);
  }
});
