import type { B1DenialProbes } from '../../src/lib/app-api/b1-denial.js';
import { createHash, randomBytes, randomUUID, sign, verify } from 'node:crypto';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createGuard } from '../../../../examples/internal-api/guard.mjs';
import { createB1Readback } from '../../src/lib/app-api/b1-serving-runtime.js';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { servingReader } from '../../src/lib/app-api/b1-evidence.js';
import type { ServingFacts } from '../../src/lib/app-api/b1-serving.js';
import { buildScopedDeployment } from '../../src/lib/app-api/deploy-receipt.js';
import { createScopedEvidence } from '../../src/lib/app-api/scoped-evidence.js';
import { startScopedEvidencePeer, type EvidenceSources } from '../../src/lib/app-api/scoped-evidence-peer.js';
import { createScopedFcReadback, type ServingBinding } from '../../src/lib/app-api/scoped-fc-readback.js';
import { createScopedObserver, type Scope } from '../../src/lib/app-api/scoped-observer.js';
import type { WithdrawalProbes } from '../../src/lib/app-api/scoped-withdrawal.js';
import { setAppPlatformForTests, type AppPlatformResolution } from '../../src/lib/app-platform/index.js';
import { normalizeRelease } from '../../src/lib/app-environments/releases.js';

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
const caller = '00000000-0000-0010-0000-000000000011';
const provider = '00000000-0000-0010-0000-000000000012';
const actor = '00000000-0000-0010-0000-000000000401';
const region = 'cn-hangzhou';
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('B1 joint evidence unavailable');
}

// Reflected CRC64-ECMA (OSS). The joint SQL fixture seals UTF-8(attemptId).
function checksum(bytes: Buffer) {
  const mask = (1n << 64n) - 1n;
  let crc = mask;
  for (const byte of bytes) {
    crc ^= BigInt(byte);
    for (let bit = 0; bit < 8; bit++) crc = (crc >> 1n) ^ (crc & 1n ? 0xc96c5795d7870f42n : 0n);
  }
  return (crc ^ mask).toString();
}

// One SQL statement for the current B2 pointer, independent admission pin,
// physical resources and current scoped identities. No projection attempt input.
const servingSql = `
select e.app_id, e.latest_attempt_id, e.id=amux.initial_app_environment(e.app_id) as initial,
  a.team_id, a.slug, a.function_naming_mode, a.app_code, e.code,
  (select array_agg(distinct p.gateway_host order by p.gateway_host)
    from amux.app_api_deploy_scopes s join amux.app_api_environment_edges x on x.id=s.edge_id
    join amux.app_api_scoped_placements p on p.app_environment_id=x.target_app_environment_id
      and p.gateway_environment_id=s.gateway_environment_id
    where s.attempt_id=d.id and s.gateway_environment_id=$1 and x.caller_app_environment_id=e.id) targets, a.fc_endpoint, a.fc_function_name, f.external_id as function_id,
  t.external_id as trigger_id, d.id, d.environment_id, d.generation::text, d.git_sha,
  d.artifact_digest, d.config_ref, d.release_id, d.verified_id, d.version, d.status,
  r.manifest_digest, r.manifest, o.snapshot->'sourcePin' as pin,
  amux.read_environment_snapshot($3,e.app_id,e.id) as snapshot,
  amux.app_api_scoped_binding($1,e.app_id,e.id,$4) as identity,
  case when $4='provider' then amux.app_api_scoped_origin($1,e.app_id,e.id) end as origin,
  case when $4='provider' then amux.app_api_scoped_public_key($1,e.app_id,e.id) end as public_key,
  (select jsonb_build_object('id',s.id,'app_id',s.app_id,'app_environment_id',s.app_environment_id,
    'kind',s.kind,'credential_revision',s.credential_revision,'encryption_version',s.encryption_version,
    'revoked_at',s.revoked_at,'ciphertext',s.ciphertext)
   from amux.app_secrets s where s.app_id=e.app_id and s.app_environment_id=e.id and s.revoked_at is null
    and s.id=(amux.app_api_scoped_binding($1,e.app_id,e.id,'caller')->>'secretId')::uuid) as secret
from amux.app_environments e
join lateral amux.runtime_app(e.app_id,e.id) a on a.id=e.app_id
join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=e.current_deployment_id
  and d.id=e.current_deployment_id and d.finished_at is not null and d.status='succeeded'
join amux.app_environment_operations o on o.app_id=e.app_id and o.environment_id=e.id and o.attempt_id=d.id
  and o.generation=d.generation and o.kind='deploy' and o.state='succeeded' and o.finished_at is not null
  and o.snapshot->>'configRevision' is not distinct from d.config_ref
join amux.app_releases r on r.id=d.release_id and r.app_id=e.app_id
  and r.manifest_digest='sha256:'||encode(sha256(convert_to(r.manifest::text,'UTF8')),'hex')
join amux.app_environment_bindings f on f.environment_id=e.id and f.purpose='function'
  and f.evidence->>'functionName'=a.fc_function_name
join amux.app_environment_bindings t on t.environment_id=e.id and t.purpose='trigger'
join amux.app_environment_bindings n on n.environment_id=e.id and n.purpose='function_address'
  and n.external_id=a.fc_function_name
where e.id=$2 and a.fc_region='cn-hangzhou' and a.fc_status='live'
  and (f.region,t.region,n.region)=(a.fc_region,a.fc_region,a.fc_region)
  and (f.account_id,t.account_id,n.account_id)=('123','123','123')
  and f.is_exclusive and t.is_exclusive and n.is_exclusive
  and greatest(f.generation,t.generation,n.generation)<=d.generation`;

export async function startEvidence(t: TestContext, gateway: string, query: Query, keys: Map<string, string>,
  pid: string, inspect: WithdrawalProbes['inspect'], inspectDenial: B1DenialProbes['inspectDenial']) {
  check(process.env.APP_API_SCOPED_LIVE === '1');
  const inventory: { app_id: string; app_environment_id: string; gateway_host: string; initial: boolean }[] =
    (await query(`select jsonb_agg(p) as placements from (select app_id, app_environment_id, gateway_host,
    app_environment_id=amux.initial_app_environment(app_id) as initial
    from amux.app_api_scoped_placements where gateway_environment_id=$1 and app_id in ($2,$3)) p`,
    [gateway, caller, provider])).rows[0].placements;
  check(inventory.length === 4 && new Set(inventory.map(r => [r.app_id, r.initial].join())).size === 4);
  const providers = inventory.filter(r => r.app_id === provider);
  const hosts = new Map(providers.map(r => [r.gateway_host, r.app_environment_id]));
  const token = randomBytes(32).toString('base64url');
  const shutdown = new AbortController();
  const originKey = randomBytes(32);
  const proxyId = createHash('sha256').update(pid).digest('hex');
  check(pid.trim());

  async function load(id: string) {
    const placement = inventory.find(r => r.app_environment_id === id);
    check(placement);
    const role = placement.app_id === caller ? 'caller' : 'provider';
    const { rows } = await query(servingSql, [gateway, id, actor, role]);
    const r = rows[0];
    check(rows.length === 1 && r.app_id === placement.app_id && r.initial === placement.initial && r.identity);
    const appId: string = r.app_id;
    const scope = { appId, appEnvironmentId: id, gatewayEnvironmentId: gateway };
    const deployment = { id: r.id, environmentId: r.environment_id, generation: r.generation,
      verifiedId: r.verified_id, gitSha: r.git_sha, artifactDigest: r.artifact_digest,
      configRef: r.config_ref, releaseId: r.release_id };
    const release = { id: r.release_id, appId, manifestDigest: r.manifest_digest };
    const facts: ServingFacts = { scope, teamId: r.team_id, source: r.pin, deployment, release,
      currentDeploymentId: r.snapshot.currentDeploymentId, latestAttemptId: r.latest_attempt_id };
    const manifest = normalizeRelease(r.manifest, appId, id);
    const bytes = Buffer.from(r.id, 'utf8');
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    check(manifest.artifact.kind === 'zip' && manifest.artifact.digest === digest);
    const stageKey = (r.initial ? 'apps/' + appId + '/deploys/' : 'env-deployments/' + id + '/') + r.id + '/code.zip';
    const archive = { stageBucket: 'archive', stageKey, versionId: 'version-1', releaseBucket: 'archive',
      sealedVersionId: manifest.artifact.versionId, size: bytes.length, recovery: null,
      digest, archiveChecksum: checksum(bytes) };
    const sealed = { ...release, manifest, archive, configRef: r.config_ref };
    const receipt = { appEnvironmentId: id, attemptId: r.id, status: r.status, artifactDigest: digest,
      releaseId: release.id, configRef: r.config_ref, manifestDigest: r.manifest_digest, artifactLocator: manifest.artifact.locator };
    if (role === 'provider') check(r.origin?.gatewayHost === placement.gateway_host &&
      r.origin.attemptId === r.id && r.origin.upstreamOrigin === r.fc_endpoint && r.public_key);
    // Capture only destinations actually admitted before this deployment.
    const targets = r.targets;
    const binding: ServingBinding = {
      ...scope, teamId: r.team_id, initial: r.initial, state: 'serving', deploymentId: r.id,
      snapshotRevision: r.snapshot.revision, artifact: [r.generation, digest, r.version, r.git_sha],
      target: { appId, slug: r.slug, appCode: r.app_code, environmentCode: r.code,
        functionNamingMode: r.function_naming_mode, fcFunctionName: r.fc_function_name, ...(!r.initial && { originEnvironmentId: id }) },
      region, profile: null, upstreamOrigin: r.fc_endpoint,
      receipt: { functionId: r.function_id, artifactKind: 'fc-zip-checksum', artifactIdentity: archive.archiveChecksum,
        deployMarker: r.id.replaceAll('-', '') },
      callers: role === 'caller' ? [{ binding: r.identity, secret: r.secret, targets }] : [],
      providers: role === 'provider' ? [{ binding: r.identity, key: r.public_key }] : [],
    };
    return { facts, binding, snapshot: r.snapshot, sealed, receipt, scopedBindings: [r.identity], trigger: r.trigger_id };
  }

  // Capture once per deployment, independently of observe(). No read can
  // create a function, refresh its environment, or advance a serving pointer.
  const functions = new Map<string, { expected: ServingFacts; trigger: string; binding: ServingBinding;
    variables: Record<string, string> }>();
  async function capture(id: string, install: (deployment: string, variables: Record<string, string>) => void) {
    const { facts, binding, trigger } = await load(id);
    const name = binding.target.fcFunctionName;
    const previous = functions.get(name);
    if (previous) {
      check(previous.binding.appEnvironmentId === id);
      if (previous.binding.deploymentId === binding.deploymentId) return;
    }
    const variables = buildScopedDeployment({ teamId: binding.teamId, appId: binding.appId,
      appEnvironmentId: id, attemptId: binding.deploymentId, revision: binding.artifact[1]! },
      binding.callers, binding.providers);
    install(binding.deploymentId, structuredClone(variables));
    functions.set(name, structuredClone({ expected: facts, trigger, binding, variables }));
  }
  setAppPlatformForTests(() => ({ platform: { region, compute: {
    ops: () => ({
      async readHttpTriggerId(name: string) { return functions.get(name)?.trigger; },
      async readPrivateOriginSecurity(name: string, target: ServingBinding['target'], endpoint: string) {
        const fc = functions.get(name);
        check(fc?.trigger && isDeepStrictEqual(fc.binding.target, target) && fc.binding.upstreamOrigin === endpoint);
        return { status: 'protected', internetUrlDisabled: true, httpsOnly: true, driftFields: [] };
      },
    }),
    async getFunction(name: string, requestedRegion: string) {
      const fc = functions.get(name);
      check(fc && requestedRegion === region);
      const { functionId, deployMarker, artifactIdentity } = fc.binding.receipt;
      return { functionName: name, functionId, codeChecksum: artifactIdentity, state: 'Active',
        lastUpdateStatus: 'Successful', environmentVariables: { ...fc.variables, TEAMCLU_DEPLOY_MARKER: deployMarker } };
    },
  } } }) as unknown as AppPlatformResolution);
  t.after(() => {
    shutdown.abort();
    functions.clear();
    setAppPlatformForTests(null);
  });
  const serving = servingReader(async scope => {
    const current = await load(scope.appEnvironmentId);
    const fc = functions.get(current.binding.target.fcFunctionName);
    check(fc && fc.trigger === current.trigger &&
      isDeepStrictEqual(fc.binding.callers, current.binding.callers) &&
      isDeepStrictEqual(fc.binding.providers, current.binding.providers));
    return { ...current, expected: fc.expected };
  });
  const readDeployment = createScopedFcReadback(serving, process.env,
    () => ({ routeDomain: 'origin.test', activeKey: { version: 'a', masterKey: originKey } }));
  async function readiness(scope: Scope, nonce: string, signal: AbortSignal) {
    const live = await readDeployment(scope, signal);
    const fc = [...functions.values()].find(x => x.binding.deploymentId === live.deploymentId);
    check(fc && fc.binding.providers.length === 1);
    const path = '/internal/api/v1/teamclu-readiness';
    const result = createGuard(fc.variables)({ method: 'GET', url: path, headers: {
      'x-teamclu-readiness-nonce': nonce, 'x-teamclu-gateway-environment-id': gateway,
    } }, 'GET', path);
    check(result.status === 401 && result.body);
    return { status: result.status, body: result.body, provider: fc.binding.providers[0] };
  }
  const sources: EvidenceSources = {
    readDeployment,
    async claimNonce(nonce) {
      // Shared across routes for the lifetime of this ephemeral peer key.
      return (await query('select pg_temp.b1_claim_nonce($1) as claimed', [nonce])).rows[0].claimed === true;
    },
    async allowsHost(host) {
      return hosts.has(host);
    },
    // The readiness transport and signing worker are local substitutes. Use
    // the actual deployed guard and verify the challenge against its pinned PEM.
    async isolatedProxy({ gatewayHost, headers }, signal) {
      const id = hosts.get(gatewayHost);
      check(id);
      const { status, body } = await readiness({ appId: provider, appEnvironmentId: id, gatewayEnvironmentId: gateway },
        headers['x-teamclu-readiness-nonce'], signal);
      return { status, body, redirected: false };
    },
    async observeProvider({ appId, appEnvironmentId, gatewayEnvironmentId, nonce, keyId }, signal) {
      const { body, status, provider } = await readiness({ appId, appEnvironmentId, gatewayEnvironmentId }, nonce, signal);
      const privateKey = keys.get(keyId);
      check(privateKey && provider.key.keyId === keyId);
      const proof = { ...body, keyId, reservationId: provider.binding.reservationId };
      const bytes = Buffer.from(JSON.stringify(proof));
      const signature = sign('RSA-SHA256', bytes, privateKey);
      const verified = verify('RSA-SHA256', bytes, provider.key.publicKeyPem, signature);
      check(verified);
      return { attemptId: body.attemptId, keyId, pluginVersion: 2, mountedThumbprint: provider.key.thumbprint,
        signedProbe: { ...proof, verified }, status, body };
    },
    async members(id) {
      check(id === gateway);
      return { revision: proxyId, proxyIds: [proxyId] };
    },
    inspect,
    inspectDenial,
    async denialChallenges(id, edge) {
      check(id === gateway);
      return (await query('select amux.app_api_b1_denial_challenges($1,$2) as proofs', [gateway, edge])).rows[0].proofs;
    },
    async withdrawalRpc(name, args) {
      check(name === 'app_api_scoped_withdrawal_challenges' && args.gateway === gateway);
      return (await query('select amux.app_api_scoped_withdrawal_challenges($1,$2) as proofs',
        [args.op, gateway])).rows[0].proofs;
    },
  };
  const duplicate = randomUUID();
  check(!await sources.allowsHost!('e-' + '0'.repeat(32) + '.foreign.test', shutdown.signal));
  const claims = await Promise.all([0, 1].map(() => sources.claimNonce(duplicate, shutdown.signal)));
  check(claims.filter(Boolean).length === 1);
  const stop = await startScopedEvidencePeer(gateway, token, sources);
  t.after(stop);
  t.after(installOriginEnv());
  const { scoped, probes } = createScopedEvidence(gateway, token, shutdown.signal, async nonce =>
    (await query('select amux.app_api_b1_claim_nonce($1) as claimed', [nonce])).rows[0].claimed === true);
  scoped.readDeployment = createB1Readback(async (name, args) => {
    check(name === 'app_api_b1_serving' && args.p_gateway === gateway);
    return (await query('select amux.app_api_b1_serving($1,$2,$3) as live',
      [args.p_app, args.p_environment, args.p_gateway])).rows[0].live;
  }, { ...process.env, ALIYUN_ACCOUNT_ID: '123' }, shutdown.signal);
  return { observer: createScopedObserver(scoped), probes, capture };
}
