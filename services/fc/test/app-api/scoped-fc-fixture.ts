import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { setAppPlatformForTests, type AppPlatformResolution } from '../../src/lib/app-platform/index.js';
import type { ServingBinding } from '../../src/lib/app-api/scoped-fc-readback.js';
import { makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import { verifiedResources } from '../../src/lib/app-environments/resources.js';
import { finalizeDeploy, type FinalizeDeps, type FinalizeInput } from '../../src/lib/provisioning/app-deploy.js';
import { scopedObserverFixture } from './scoped-observer-fixture.js';

export function setup(provider = false, update = false, revoke = false, onChecksum?: () => void) {
  const { attempt, env, callerLive, targetLive } = scopedObserverFixture();
  const { teamId, caller: binding, gatewayHost } = attempt;
  const attemptId = provider ? attempt.targetDeploymentId : attempt.callerDeploymentId;
  const { appId, appEnvironmentId: environmentId } = provider ? attempt.target : binding;
  const code = 'e-k7m2q9vx4n8p',
    orgId = randomUUID();
  const app = {
    id: appId,
    org_id: orgId,
    slug: 'demo',
    app_code: 'a-k7m2q9vx4n8p',
    infra_profile: null,
    function_naming_mode: 'environment_code' as const,
    fc_function_name: code,
    fc_region: 'cn-hangzhou',
    oss_bucket: null,
  };
  const operationId = randomUUID();
  const resources = verifiedResources(
    { appId, environmentId, mode: 'active' },
    attemptId,
    {
      app,
      environmentId,
      code,
      initial: false,
      generation: provider ? 7 : 8,
      bindings: [],
      currentDeploymentId: null,
    },
    { ALIYUN_ACCOUNT_ID: '123', APPS_REGION: app.fc_region, APPS_OSS_BUCKET: 'archive' },
    undefined,
    {
      appId,
      environmentId,
      attemptId,
      operationId,
      generation: provider ? '7' : '8',
      token: 'test',
    },
  );
  const releaseBucket = resources.artifactBucket;
  const versionHash = createHash('sha256')
    .update(JSON.stringify([resources.artifactBucket, resources.artifactKey, 'version-1'])).digest('hex');
  const releaseKey = `app-releases/${appId}/${attemptId}/${versionHash}/code.zip`;
  const digest = (provider ? attempt.targetArtifact : attempt.callerArtifact)[1]!;
  const target = {
    teamId,
    appId,
    appEnvironmentId: environmentId,
    attemptId,
    revision: digest,
    sealedArchive: { locator: `oss://${releaseBucket}/${releaseKey}`, digest },
    generation: provider ? '7' : '8',
    artifactKey: resources.artifactKey,
    image: null,
    gitCommitSha: null,
  };
  const material = {
    target: structuredClone(target),
    callers: provider ? [] : [{ binding, secret: attempt.callerSecret, targets: [gatewayHost] }],
    providers: provider ? [{ binding: attempt.target, key: attempt.targetPublicKey }] : [],
  };
  const events: string[] = [];
  const writes: Record<string, string>[] = [];
  if (update) resources.functionId = 'fn';
  let body: any = update ? { layers: [] } : undefined;
  const archive = {
    checksum: '1234567890',
    error: undefined as Error | undefined,
    check: (_bucket: string, _key: string, value: string, _proof: FinalizeInput["archiveEvidence"]): string | undefined => value,
  };
  function assertCode(request: any) {
    if (input.declaration?.build.kind === 'container') {
      assert.equal(request.body.code, undefined);
      assert.equal(request.body.customContainerConfig.image, input.image);
      return;
    }
    assert.equal(request.body.code.ossBucketName, releaseBucket);
    assert.equal(request.body.code.ossObjectName, input.ossObjectName);
    assert.equal(request.body.code.checksum, '1234567890');
    if (archive.error) throw archive.error;
  }
  const ops = makeFcOps(
    {
      async getFunction() {
        if (!body) throw { statusCode: 404 };
        return {
          body: {
            ...body,
            functionId: 'fn',
            functionName: code,
            functionArn: 'acs:fc:' + resources.region + ':' + resources.account + ':functions/' + code,
            state: 'Active',
            lastUpdateStatus: 'Successful',
            codeChecksum: '1234567890',
            customContainerConfig: body.customContainerConfig && { ...body.customContainerConfig, resolvedImageUri: body.customContainerConfig.image },
            layers: (body.layers ?? []).map((arn: string) => ({ arn })),
          },
        };
      },
      async updateFunctionWithOptions(_: string, request: any) {
        events.push('update');
        assertCode(request);
        body = request.body;
        writes.push(body.environmentVariables);
      },
      async createFunctionWithOptions(request: any) {
        events.push('write');
        assertCode(request);
        body = request.body;
        writes.push(body.environmentVariables);
      },
    },
    {
      bucket: resources.artifactBucket,
      role: 'fixture-role',
      region: app.fc_region,
      async readArchiveChecksum(key, _, bucket) {
        assert.equal(bucket, releaseBucket);
        assert.equal(key, input.ossObjectName);
        onChecksum?.();
        if (revoke) {
          events.push('revoke');
          material.callers[0].secret.revoked_at = 'now';
        }
        return archive.check(bucket, key, archive.checksum, input.archiveEvidence);
      },
    },
  );
  const deps: FinalizeDeps = {
    env,
    scopedDeployment: {
      target,
      read: async () => {
        events.push('read');
        return material;
      },
    },
    fcOps: {
      ensureFunction: ops.ensureFunction.bind(ops),
      ensureScopedFunction: ops.ensureScopedFunction,
      ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
      ensureCustomDomain: async (_, domain) => 'http://' + domain,
      readHttpTriggerId: async () => 'trigger',
    },
  };
  const input: FinalizeInput = {
    appId,
    orgId,
    slug: app.slug,
    appType: 'static_web',
    functionNamingMode: 'environment_code',
    environmentCode: code,
    resources,
    deploymentEnvironmentId: environmentId,
    fcFunctionName: code,
    ossObjectName: releaseKey,
    ossBucketName: releaseBucket,
    archiveEvidence: { kind: 'zip', ...target.sealedArchive, versionId: 'version-2', crc64: '1234567890', size: 1024 },
    requireConfirmedDeployment: true,
    declaration: {
      build: { kind: 'node', output: 'dist' },
      start: {
        port: 8000,
        fcRuntime: 'custom.debian10',
        command: ['/opt/nodejs20/bin/node'],
        args: ['server/index.mjs'],
        layers: ['Nodejs20:3'],
      },
    },
    verifyRuntimeSecrets: async () => {
      events.push('verify');
    },
  };
  return {
    operationId,
    archive,
    fc: archive,
    deps,
    input,
    events,
    writes,
    material,
    target,
    callerLive,
    targetLive,
    release: () => finalizeDeploy(deps, input),
  };
}

export function servingFixture(t: TestContext) {
  const { attempt, env, deps, callerLive, targetLive } = scopedObserverFixture();
  const gateway = attempt.gatewayEnvironmentId;
  const scope = {
    appId: callerLive.appId,
    appEnvironmentId: callerLive.appEnvironmentId,
    gatewayEnvironmentId: gateway,
  };
  const receipt = {
    functionId: 'func-1',
    deployMarker: 'a'.repeat(32),
    artifactKind: 'fc-zip-checksum' as const,
    artifactIdentity: '457',
  };
  const binding = (live: typeof callerLive | typeof targetLive): ServingBinding => ({
    state: 'serving',
    initial: live === callerLive,
    teamId: live.teamId,
    appId: live.appId,
    appEnvironmentId: live.appEnvironmentId,
    deploymentId: live.deploymentId,
    snapshotRevision: live.snapshotRevision,
    artifact: live.artifact,
    target: {
      appId: live.appId,
      ...(live === targetLive && { originEnvironmentId: live.appEnvironmentId }),
      slug: 'demo',
      fcFunctionName: 'tc-' + live.appId,
    },
    upstreamOrigin: live === targetLive ? attempt.upstreamOrigin : 'https://caller.cn-hangzhou-vpc.fcapp.run',
    receipt,
    profile: null,
    region: 'cn-hangzhou',
    callers:
      live === callerLive
        ? [{ binding: attempt.caller, secret: attempt.callerSecret, targets: [attempt.gatewayHost] }]
        : [],
    providers: live === targetLive ? [{ binding: attempt.target, key: attempt.targetPublicKey }] : [],
  });
  const caller = binding(callerLive),
    target = binding(targetLive);
  const fc = { codeChecksum: '457', functionId: 'func-1', state: 'Active', lastUpdateStatus: 'Successful' };
  let protectedTrigger = true;
  setAppPlatformForTests(
    () =>
      ({
        platform: {
          region: 'cn-hangzhou',
          compute: {
            ops: () => ({
              async readHttpTriggerId() { return 'trigger-1'; },
              async readPrivateOriginSecurity() {
                return {
                  status: protectedTrigger ? 'protected' : 'drift',
                  internetUrlDisabled: true,
                  httpsOnly: true,
                  driftFields: [],
                };
              },
            }),
            async getFunction(functionName: string) {
              const live = functionName === caller.target.fcFunctionName ? callerLive : targetLive;
              return {
                ...fc,
                functionName,
                environmentVariables: {
                  ...live.variables,
                  TEAMCLU_DEPLOY_MARKER: 'a'.repeat(32),
                  UNRELATED: 'redact-me',
                },
              };
            },
          },
        },
      }) as unknown as AppPlatformResolution,
  );
  t.after(() => setAppPlatformForTests(null));
  return { attempt, env, deps, callerLive, targetLive, gateway, scope, caller, target, fc, drift() { protectedTrigger = false; } };
}
