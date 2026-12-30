import { createHash } from 'node:crypto';
import { isApigOperation } from './internal-path.js';
import { resolveApigTransport } from '../app-platform/index.js';
import { privateFcTriggerUrl } from '../apps-origin-auth.js';
import { openOriginKey, type SecretRow } from '../provisioning/environment-secrets.js';
import { createApigClient, type ApigCall, type ApigConfig, type ApigIds, type ApigWithdrawal } from './apig-client.js';
import { check, id } from './apig-client-transport.js';
import { compileBoundApigRoute, compileOriginRoute, type OriginBackend, type ApigRouteContext } from './apig-routes.js';
import type { ScopedBinding } from './scoped-bindings.js';
import { apigCallerCredentials } from './caller-credentials.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';

type Config = ApigConfig & NonNullable<ApigRouteContext['gateway']>;
type Edge = Parameters<typeof compileBoundApigRoute>[0];
type Claim = Edge & Omit<ApigWithdrawal, 'current'> & {
  jobId: string; edgeId: string; lease: string; revision: string; withdrawal: boolean;
  namespace: Pick<ApigConfig, 'accountId' | 'region' | 'environmentId' | 'httpApiId'>;
  context: Edge & {
    callerDeploymentId: string; targetDeploymentId: string; apigReady: boolean;
    callerIdentity: ScopedBinding;
    originBinding?: ApigWithdrawal['previousOrigin'];
  };
};
type Material = { secret: SecretRow } & (
  { backend: Parameters<typeof compileBoundApigRoute>[2] } |
  { backend: OriginBackend; originSecret: SecretRow }
);

export function readApigConfig(env: NodeJS.ProcessEnv): Config | null {
  if (env.APP_API_APIG_CONFIG === undefined && env.APP_API_APIG_ADMISSION_ENABLED !== 'true') return null;
  try {
    const cfg: Config = JSON.parse(env.APP_API_APIG_CONFIG);
    assertUuid(cfg.gatewayEnvironmentId);
    id(cfg.instanceId);
    id(cfg.httpApiId);
    id(cfg.environmentId);
    check(cfg.region === 'cn-hangzhou' && typeof cfg.accountId === 'string' && /^[1-9][0-9]{0,19}$/.test(cfg.accountId));
    check(cfg.quotaVerified === true && cfg.privateDnsVerified === true && typeof cfg.privateSuffix === 'string' &&
      cfg.privateSuffix.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)));
    check(cfg.domainIds && typeof cfg.domainIds === 'object' && !Array.isArray(cfg.domainIds));
    for (const [host, domain] of Object.entries(cfg.domainIds)) {
      assertUuid(host.slice(0, 36));
      check(host.slice(36) === '.' + cfg.privateSuffix && host.length <= 253);
      id(domain);
    }
    if (cfg.originDomainIds !== undefined) {
      const origins = cfg.originDomainIds;
      check(origins && typeof origins === 'object' && !Array.isArray(origins));
      const aliases = Object.values(cfg.domainIds);
      const domains = Object.values(origins);
      check(new Set(aliases).size === aliases.length && new Set(domains).size === domains.length);
      for (const [host, domain] of Object.entries(origins)) {
        const url = 'https://' + host;
        check(aliases.includes(domain) && privateFcTriggerUrl(url, cfg.region) === url);
      }
    }
    check(env.APP_API_DIRECT_KONG_ENABLED !== 'true' || env.APP_API_GATEWAY_ENVIRONMENT_ID !== cfg.gatewayEnvironmentId);
    return cfg;
  } catch {
    throw Error('Invalid APIG controller configuration');
  }
}

export function admittedApigGateway(env: NodeJS.ProcessEnv, appEnvironmentId: string): string | null {
  if (env.APP_API_APIG_ADMISSION_ENABLED !== 'true') return null;
  const config = readApigConfig(env);
  return config && Object.hasOwn(config.domainIds, appEnvironmentId + '.' + config.privateSuffix)
    ? config.gatewayEnvironmentId : null;
}

function verifyClaim(job: Claim, config: Config) {
  for (const key of ['reservationId','jobId','edgeId','lease','teamId','callerAppId','callerAppEnvironmentId',
    'targetAppId','targetAppEnvironmentId','operationId'] as const) assertUuid(job[key]);
  // After a lost create receipt, absence is meaningful only in the original
  // namespace. Check it even for withdrawals with no pinned resource IDs.
  for (const key of ['accountId', 'region', 'environmentId', 'httpApiId'] as const) {
    check(typeof job.namespace?.[key] === 'string' && job.namespace[key] === config[key]);
  }
  check(typeof job.revision === 'string' && /^[1-9][0-9]{0,18}$/.test(job.revision) &&
    typeof job.withdrawal === 'boolean' && job.gatewayEnvironmentId === config.gatewayEnvironmentId &&
    job.instanceId === config.instanceId && isApigOperation(job.method, job.path) &&
    job.routeKey === [job.gatewayEnvironmentId, job.targetAppEnvironmentId, job.method, job.path].join(':'));
}

function grantMaterial(job: Claim, config: Config, material: Material, env: NodeJS.ProcessEnv, dns: boolean, current: () => Promise<boolean>) {
  const { context } = job;
  for (const key of ['teamId','gatewayEnvironmentId','callerAppId','callerAppEnvironmentId',
    'targetAppId','targetAppEnvironmentId','operationId','method','path'] as const) check(context[key] === job[key]);
  assertUuid(context.callerDeploymentId);
  const binding = context.callerIdentity;
  check(context.apigReady === true && binding.reservationId === job.reservationId && binding.role === 'caller' && binding.teamId === job.teamId &&
    binding.appId === job.callerAppId && binding.appEnvironmentId === job.callerAppEnvironmentId &&
    binding.gatewayEnvironmentId === job.gatewayEnvironmentId);
  const { apiKey } = apigCallerCredentials(binding, material.secret, env);
  const proof = context.originBinding;
  if (dns) {
    check(proof && proof.specVersion === 1 && proof.appId === job.targetAppId && 'originSecret' in material);
    const { backend, originSecret } = material;
    check(backend.sourceType === 'DNS' && originSecret.id === proof.secretId &&
      originSecret.app_id === job.targetAppId && originSecret.app_environment_id === job.targetAppEnvironmentId &&
      originSecret.kind === 'app_api_origin_key' && originSecret.revoked_at === null && originSecret.encryption_version === 2 &&
      Number.isSafeInteger(proof.credentialRevision) && proof.credentialRevision > 0 &&
      proof.credentialRevision === originSecret.credential_revision);
    assertUuid(proof.secretId);
    for (const key of ['appEnvironmentId','attemptId','bindingRevision','functionName','triggerId','endpoint'] as const)
      check(backend[key] === proof[key]);
    const route = compileOriginRoute(job, config, backend, context.targetDeploymentId);
    return { route, apiKey, originBinding: proof, resolveOriginKey: async () => {
      check(await current());
      return openOriginKey({ appId: job.targetAppId, appEnvironmentId: job.targetAppEnvironmentId }, originSecret, env);
    } };
  }
  check(!proof && !('originSecret' in material));
  const route = compileBoundApigRoute(job, config, material.backend, context.targetDeploymentId);
  return { route, apiKey };
}

/** One lease only. Unconfirmed work remains durable and retryable after expiry. */
export async function runApigOnce({ config, rpc, owner, call, env = process.env, signal, dns = false }: {
  config: Config; rpc: ServiceRpc; owner: string; dns?: boolean; call?: ApigCall; env?: NodeJS.ProcessEnv; signal?: AbortSignal;
}): Promise<boolean> {
  let repairJob: string | undefined;
  try {
    const deadline = AbortSignal.timeout(45_000);
    const running = () => !signal?.aborted && !deadline.aborted;
    check(running());
    const job = await rpc(dns ? 'app_api_apig_origin_next' : 'app_api_apig_next', {
      p_gateway: config.gatewayEnvironmentId, p_owner: owner, p_seconds: 60,
    }) as Claim | null;
    if (job === null) return false;
    verifyClaim(job, config);
    const lease = { p_job: job.jobId, p_revision: job.revision, p_lease: job.lease };
    const current = async (closing = false) => running() && await rpc('app_api_apig_current',
      closing && job.withdrawal ? { ...lease, p_check_withdrawal: true } : lease) === true && running();
    const send = call ?? resolveApigTransport(config.region, config.accountId);
    const client = createApigClient(config, request => {
      check(running());
      if (!job.withdrawal && request.method !== 'GET') repairJob = job.jobId;
      return send(request);
    });
    const input = { ...job, current, dns };
    let ids: ApigIds | null = null;
    if (job.withdrawal) {
      await client.revoke(input);
    } else {
      const material = await rpc('app_api_apig_material', lease) as Material;
      ids = await client.grant({ ...input, ...grantMaterial(job, config, material, env, dns, current) });
    }
    const hash = createHash('sha256').update(JSON.stringify([
      job.gatewayEnvironmentId, job.instanceId, job.routeKey, job.callerAppEnvironmentId,
      config.httpApiId, config.environmentId, job.edgeId, job.revision, job.withdrawal, ids,
    ])).digest('hex');
    check(await current(true) && await rpc('app_api_apig_finish', {
      ...lease, p_hash: hash, p_consumer: ids?.consumerId ?? null, p_service: ids?.serviceId ?? null,
      p_route: ids?.routeId ?? null, p_rule: ids?.ruleId ?? null,
    }) === true);
    return true;
  } catch {
    // A late write can race even a completed withdrawal. SQL checks supersession
    // and newer intents. Its interrupted-lease sweep also covers process death.
    if (repairJob) await rpc('app_api_apig_repair', { p_job: repairJob }).catch(() => {});
    throw Error('apig_unconfirmed');
  }
}
