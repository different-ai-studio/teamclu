import { createPublicKey } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolveAppPlatform } from '../app-platform/index.js';
import { infraEnv } from '../app-platform/infra.js';
import type { FunctionDeployEvidence } from '../app-platform/provider.js';
import { resolveAppFunctionName } from '../apps-function-identity.js';
import { privateFcTriggerUrl, signOriginToken, usesPrivateFcOrigin, type OriginSecuritySummary } from '../apps-origin-auth.js';
import { validateAppOrigin } from '../provisioning/app-runtime-info.js';
import {
  qaCallerCredentialSha256, type DeploymentReceiptHandoffScope, type ProviderCheckedDeployment,
} from '../app-api/deployment-receipt-handoff.js';
import { validatePublicKeyMetadata } from '../app-api/public-keys.js';
import { appJwtSigningKey } from '../app-api/runtime-types.js';
import { createServiceRoleClient } from '../supabase.js';
import { appFunctionTargetFromRow } from './shared.js';

const REGION = 'cn-hangzhou';
const DEPLOY_MARKER = 'TEAMCLU_DEPLOY_MARKER';
const APP_COLUMNS = 'id, slug, app_code, function_naming_mode, infra_profile, fc_region, fc_function_name, fc_endpoint, deploy_attempt_id, deployed_revision, runtime, updated_at';
const RECEIPT_COLUMNS = 'operation_id, attempt_id, environment_id, app_id, team_id, app_revision, build_revision, function_name, provider_function_id, provider_deploy_marker, artifact_kind, artifact_identity, caller_id, public_key_thumbprint';

type HandoffApp = {
  id: string;
  team_id: string;
  slug: string;
  app_code: string | null;
  function_naming_mode: string;
  infra_profile: string | null;
  fc_region: string | null;
  fc_function_name: string;
  fc_endpoint: string;
  deploy_attempt_id: string;
  deployed_revision: string;
  runtime: string;
  updated_at: string;
};
type CommittedDeployment = {
  operation_id: string;
  attempt_id: string;
  environment_id: string;
  app_id: string;
  team_id: string;
  app_revision: string;
  build_revision: string;
  function_name: string;
  provider_function_id: string;
  provider_deploy_marker: string;
  artifact_kind: FunctionDeployEvidence['artifactKind'];
  artifact_identity: string;
  caller_id: string | null;
  public_key_thumbprint: string | null;
};
type FunctionReadback = {
  functionId?: string;
  functionName?: string;
  state?: string;
  lastUpdateStatus?: string;
  codeChecksum?: string;
  runtime?: string;
  customContainerConfig?: { image?: string };
  environmentVariables?: Record<string, string>;
};
type PrivateOrigin = {
  endpoint: string;
  security?: OriginSecuritySummary;
  mintToken: (now: Date) => Promise<string>;
};

export type DeploymentReceiptHandoffSources = {
  readApps(scope: DeploymentReceiptHandoffScope, signal: AbortSignal): Promise<HandoffApp[]>;
  readReceipts(scope: DeploymentReceiptHandoffScope, signal: AbortSignal): Promise<CommittedDeployment[]>;
  readFunction(app: HandoffApp, signal: AbortSignal): Promise<FunctionReadback>;
  readPrivateOrigin(app: HandoffApp, signal: AbortSignal, auditEntrypoints: boolean): Promise<PrivateOrigin>;
};

export class DeploymentReceiptEvidenceMismatch extends Error {
  constructor() {
    super('Current deployment evidence does not match the limited handoff scope');
  }
}

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new DeploymentReceiptEvidenceMismatch();
}

function evidenceFrom(receipt: CommittedDeployment): FunctionDeployEvidence {
  return {
    functionId: receipt.provider_function_id,
    deployMarker: receipt.provider_deploy_marker,
    artifactKind: receipt.artifact_kind,
    artifactIdentity: receipt.artifact_identity,
  };
}

function targetKeyThumbprint(raw: string | undefined, scope: DeploymentReceiptHandoffScope): string {
  requireEvidence(typeof raw === 'string' && raw.length <= 4096);
  try {
    const jwk = JSON.parse(raw);
    const keyId = appJwtSigningKey(scope.target.appId).keyId;
    requireEvidence(jwk?.kty === 'RSA' && typeof jwk.e === 'string' && typeof jwk.n === 'string'
      && Object.keys(jwk).every(key => ['kty', 'e', 'n', 'kid', 'alg', 'use'].includes(key))
      && (jwk.kid === undefined || jwk.kid === keyId)
      && (jwk.alg === undefined || jwk.alg === 'RS256')
      && (jwk.use === undefined || jwk.use === 'sig'));
    const publicKeyPem = createPublicKey({ key: jwk, format: 'jwk' }).export({ format: 'pem', type: 'spki' }).toString();
    const { thumbprint, jwks } = validatePublicKeyMetadata({
      environmentId: scope.environmentId, teamId: scope.teamId, appId: scope.target.appId,
      keyId, revision: 1, publicKeyPem,
    });
    // The application receives the exact canonical public parameters observed.
    requireEvidence(jwks.keys[0].e === jwk.e && jwks.keys[0].n === jwk.n);
    return thumbprint;
  } catch {
    throw new DeploymentReceiptEvidenceMismatch();
  }
}

function checkProvider(
  body: FunctionReadback,
  app: HandoffApp,
  receipt: CommittedDeployment,
  scope: DeploymentReceiptHandoffScope,
): ProviderCheckedDeployment {
  const evidence = evidenceFrom(receipt);
  const env = body?.environmentVariables;
  const archive = evidence.artifactKind === 'fc-zip-checksum';
  const artifactIdentity = archive
    ? body?.codeChecksum
    : /@sha256:([a-f0-9]{64})$/i.exec(body?.customContainerConfig?.image ?? '')?.[1]?.toLowerCase();
  requireEvidence((archive ? app.runtime !== 'container' && body?.runtime !== 'custom-container'
    : evidence.artifactKind === 'image-sha256' && app.runtime === 'container' && body?.runtime === 'custom-container')
    && env && body.functionName === app.fc_function_name && body.functionId === evidence.functionId
    && env[DEPLOY_MARKER] === evidence.deployMarker && artifactIdentity === evidence.artifactIdentity
    && env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION === receipt.app_revision
    && env.TEAMCLU_INTERNAL_API_BUILD_REVISION === receipt.build_revision
    && (body.state === 'Active' || (archive && body.state == null))
    && (body.lastUpdateStatus === 'Successful' || (archive && body.lastUpdateStatus == null)));

  const common = {
    appId: app.id, teamId: app.team_id, attemptId: receipt.attempt_id, operationId: receipt.operation_id,
    functionName: receipt.function_name, appRevision: receipt.app_revision, buildRevision: receipt.build_revision,
    fcEndpoint: app.fc_endpoint, evidence,
  };
  if (app.id === scope.caller.appId) {
    const id = scope.caller.credentialId;
    const password = env.QA_INTERNAL_API_PASSWORD;
    let credentialSha256: string;
    try {
      credentialSha256 = qaCallerCredentialSha256(password);
    } catch {
      throw new DeploymentReceiptEvidenceMismatch();
    }
    // The normal receipt establishes deployment provenance. Its shared caller
    // is never imported, and neither its identifier nor its password can be reused.
    requireEvidence(receipt.caller_id && receipt.caller_id !== id
      && env.QA_INTERNAL_API_USERNAME === `app-${id}`
      && typeof env.TEAMCLU_INTERNAL_API_PASSWORD === 'string' && env.TEAMCLU_INTERNAL_API_PASSWORD !== password
      && credentialSha256 === scope.caller.credentialSha256);
    return { ...common, caller: { id, revision: 1, credentialSha256 }, signingKey: null };
  }

  const thumbprint = targetKeyThumbprint(env.QA_INTERNAL_JWK, scope);
  requireEvidence(receipt.public_key_thumbprint && receipt.public_key_thumbprint !== thumbprint
    && thumbprint === scope.target.keyThumbprint);
  return { ...common, caller: null, signingKey: { keyId: appJwtSigningKey(app.id).keyId, revision: 1, thumbprint } };
}

export async function readDeploymentReceiptHandoff(
  scope: DeploymentReceiptHandoffScope,
  sources: DeploymentReceiptHandoffSources,
  signal: AbortSignal,
  targetOnly = false,
) {
  const [apps, receipts] = await Promise.all([sources.readApps(scope, signal), sources.readReceipts(scope, signal)]);
  requireEvidence(apps.length === 2 && receipts.length === 2);
  const pairs = [scope.caller, scope.target].map(role => {
    const app = apps.find(row => row.id === role.appId);
    const receipt = receipts.find(row => row.app_id === role.appId);
    requireEvidence(app && receipt && app.team_id === scope.teamId && receipt.team_id === scope.teamId
      && receipt.environment_id === scope.sharedEnvironmentId && app.deploy_attempt_id === role.attemptId
      && receipt.attempt_id === role.attemptId && app.deployed_revision === receipt.app_revision
      && receipt.app_revision === receipt.build_revision && app.fc_function_name === receipt.function_name
      && app.fc_endpoint === role.fcEndpoint && privateFcTriggerUrl(app.fc_endpoint, REGION) === app.fc_endpoint
      && (app.fc_region == null || app.fc_region === REGION));
    return { app, receipt };
  });
  const observed = targetOnly ? pairs.slice(1) : pairs;
  const checked = await Promise.all(observed.map(async ({ app, receipt }) => {
    signal.throwIfAborted();
    const [body, origin] = await Promise.all([
      sources.readFunction(app, signal), sources.readPrivateOrigin(app, signal, targetOnly),
    ]);
    signal.throwIfAborted();
    requireEvidence(origin.endpoint === app.fc_endpoint);
    if (targetOnly) {
      const security = origin.security;
      requireEvidence(security?.status === 'protected' && security.internetUrlDisabled === true
        && security.httpsOnly === true && security.customDomainAuth === 'none' && security.driftFields.length === 0);
    }
    return { deployment: checkProvider(body, app, receipt, scope), mintToken: origin.mintToken };
  }));
  // Both app rows are fetched together again after the provider observations.
  // A normal deployment or undeploy that took over while checking fences the read.
  const current = await sources.readApps(scope, signal);
  requireEvidence(current.length === apps.length && apps.every(app => isDeepStrictEqual(app, current.find(row => row.id === app.id))));
  signal.throwIfAborted();
  return checked;
}

/** Factories are called by the private route only after successful run authorization. */
export function makeDeploymentReceiptHandoffSources(): DeploymentReceiptHandoffSources {
  const admin = createServiceRoleClient();
  const appIds = (scope: DeploymentReceiptHandoffScope) => [scope.caller.appId, scope.target.appId];
  function platformFor(app: HandoffApp) {
    const target = { ...appFunctionTargetFromRow(app), slug: app.slug };
    requireEvidence(/^[A-Za-z0-9_-]{1,128}$/.test(app.fc_function_name)
      && resolveAppFunctionName({ ...target, fcFunctionName: app.fc_function_name }) === app.fc_function_name);
    const { platform } = resolveAppPlatform(app.infra_profile);
    requireEvidence(platform?.region === REGION && usesPrivateFcOrigin(infraEnv(app.infra_profile)));
    return { platform, target };
  }
  return {
    async readApps(scope, signal) {
      const { data, error } = await admin.from('apps').select(`${APP_COLUMNS}, app_links!inner(team_id)`)
        .eq('app_links.team_id', scope.teamId).in('id', appIds(scope))
        .eq('fc_status', 'live').is('deploy_token', null).abortSignal(signal);
      if (error) throw Error('Deployment lookup unavailable');
      return (data ?? []).map(({ app_links, ...app }) => {
        const links = Array.isArray(app_links) ? app_links : [app_links];
        requireEvidence(links.some(link => link?.team_id === scope.teamId));
        return { ...app, team_id: scope.teamId };
      });
    },
    async readReceipts(scope, signal) {
      const { data, error } = await admin.from('app_api_stage_one_deploy_receipts').select(RECEIPT_COLUMNS)
        .eq('environment_id', scope.sharedEnvironmentId).eq('team_id', scope.teamId).in('app_id', appIds(scope))
        .in('attempt_id', [scope.caller.attemptId, scope.target.attemptId]).abortSignal(signal);
      if (error) throw Error('Deployment receipt lookup unavailable');
      return (data ?? []) as CommittedDeployment[];
    },
    async readFunction(app, signal) {
      return await platformFor(app).platform.compute.getFunction(app.fc_function_name, REGION, signal) as FunctionReadback;
    },
    async readPrivateOrigin(app, signal, auditEntrypoints) {
      const { platform, target } = platformFor(app);
      const { config } = validateAppOrigin(target, app.infra_profile);
      const ops = platform.compute.ops({ region: REGION, originAuth: config });
      const security = auditEntrypoints
        ? await ops.readPrivateOriginSecurity(app.fc_function_name, target, app.fc_endpoint, signal)
        : undefined;
      const endpoint = auditEntrypoints
        ? app.fc_endpoint // The security audit compares the fresh trigger with this exact endpoint.
        : await ops.readPrivateOrigin(app.fc_function_name, target, signal);
      return {
        endpoint,
        security,
        mintToken: now => signOriginToken(config, target, new URL(endpoint).hostname, now),
      };
    },
  };
}
