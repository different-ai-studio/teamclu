import { originHostFor } from './apig-routes.js';
import { isInternalApiVariable, ORIGIN_KEY } from './internal-variables.js';
import type { ScopedBinding } from './scoped-bindings.js';
import { scopedProviderJwks, type ScopedProvider } from './scoped-key-jobs.js';
import { openOriginKey, type SecretRow } from '../provisioning/environment-secrets.js';
import type { StageOneManagementConfig } from "./stage-one.js";
import { createHash } from "node:crypto";
import type { FunctionDeployEvidence } from "../app-platform/provider.js";
import { ApiError } from "../http-utils.js";
import { readApigConfig } from './apig-controller.js';
import { apigCallerCredentials, scopedCallerCredentials, callerCredentialKind, openCaller } from "./caller-credentials.js";
import { validatePublicKeyMetadata } from "./public-keys.js";
import { APP_INTERNAL_JWT_ISSUER, assertUuid, type CallerBinding } from "./runtime-types.js";

const USERNAME = "TEAMCLU_INTERNAL_API_USERNAME";
const PASSWORD = "TEAMCLU_INTERNAL_API_PASSWORD";
const APP_ID = "TEAMCLU_INTERNAL_API_APP_ID";
const ISSUER = "TEAMCLU_INTERNAL_API_ISSUER";
const JWKS = "TEAMCLU_INTERNAL_API_JWKS";
const REVISION = "TEAMCLU_INTERNAL_API_DEPLOY_REVISION";
const BUILD_REVISION = "TEAMCLU_INTERNAL_API_BUILD_REVISION";

export function stripStageOneDeployEnv(env: Record<string, string>) {
  for (const key of Object.keys(env)) {
    if (isInternalApiVariable(key)) delete env[key];
  }
}

type RpcClient = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: any; error: any }>;
};
type DeploymentAttempt = {
  environmentId: string;
  appId: string;
  userId: string;
  operationId: string;
  token: string;
  functionName: string;
  attemptId: string;
  buildRevision: string;
};
type Enrollment = {
  appRevision: string;
  env: Record<string, string>;
  caller: null | (CallerBinding & { id: string; revision: 1; ciphertextHash: string });
  signingKey: null | { keyId: string; revision: 1; pemHash: string; thumbprint: string };
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function registryDeploymentAllowed(
  admin: RpcClient, { environmentId, teamAllowlist, defaultAccess, disabled, controllerUnavailable }: StageOneManagementConfig, appId: string,
) {
  if (disabled || controllerUnavailable) return false;
  if (!defaultAccess && !teamAllowlist) return true;
  try {
    const { data, error } = await admin.rpc(defaultAccess ? "app_api_default_allowed" : "app_api_registry_allowed", {
      p_environment_id: environmentId, p_app_id: appId,
      ...(!defaultAccess && teamAllowlist && { p_team_allowlist: [...teamAllowlist] }),
    });
    if (error || typeof data !== "boolean") throw Error();
    return data;
  } catch {
    throw new ApiError(503, "stage_one_deploy_scope_unavailable", "App deployment scope could not be verified");
  }
}

export async function readStageOneDeploymentEnrollment(
  admin: RpcClient, { environmentId, teamAllowlist, defaultAccess, disabled, controllerUnavailable }: StageOneManagementConfig, appId: string,
  appRevision: string | null, buildRevision: string,
): Promise<Enrollment | null> {
  if (disabled || controllerUnavailable) return null;
  const rpc = defaultAccess ? "app_api_default_deploy_enrollment"
    : teamAllowlist ? "app_api_registry_deploy_enrollment" : "app_api_stage_one_deploy_enrollment";
  try {
    const { data, error } = await admin.rpc(rpc, {
      ...(!defaultAccess && teamAllowlist && { p_team_allowlist: [...teamAllowlist] }),
      p_environment_id: environmentId, p_app_id: appId,
    });
    if (error || !data) throw Error();
    const { caller, signingKey } = data;
    if (caller === null && signingKey === null) return null;
    if (!appRevision) {
      throw new ApiError(409, "stage_one_deploy_revision_required", "An enrolled App requires a verified deployment revision");
    }
    const enrollment: Enrollment = { appRevision, env: { [REVISION]: appRevision, [BUILD_REVISION]: buildRevision.toLowerCase() }, caller: null, signingKey: null };
    if (caller) {
      assertUuid(caller.id);
      const kind = callerCredentialKind(environmentId, appId);
      if (caller.revision !== 1 || caller.username !== `app-${caller.id}` ||
          caller.secretKind !== kind || typeof caller.ciphertext !== "string" || caller.ciphertext.length > 1500) throw Error();
      const password = openCaller(environmentId, appId, caller);
      if (!/^[A-Za-z0-9_-]{43}$/.test(password) || Buffer.from(password, "base64url").toString("base64url") !== password) throw Error();
      Object.assign(enrollment.env, { [USERNAME]: caller.username, [PASSWORD]: password });
      enrollment.caller = { id: caller.id, revision: 1, ciphertextHash: digest(caller.ciphertext),
        ...(caller.encryptionVersion === 2 && {
          secretId: caller.secretId, appEnvironmentId: caller.appEnvironmentId, encryptionVersion: 2,
        }) };
    }
    if (signingKey) {
      if (typeof signingKey.publicKeyPem !== "string" || signingKey.publicKeyPem.length > 4096) throw Error();
      const key = validatePublicKeyMetadata({ ...signingKey, environmentId, appId });
      if (teamAllowlist && !teamAllowlist.has(key.teamId)) throw Error();
      Object.assign(enrollment.env, { [APP_ID]: appId, [ISSUER]: APP_INTERNAL_JWT_ISSUER, [JWKS]: JSON.stringify(key.jwks) });
      enrollment.signingKey = { keyId: key.keyId, revision: 1, pemHash: digest(key.publicKeyPem), thumbprint: key.thumbprint };
    }
    if (!enrollment.caller && !enrollment.signingKey) throw Error();
    return enrollment;
  } catch (error) {
    if (error instanceof ApiError && error.code === "stage_one_deploy_revision_required") throw error;
    throw new ApiError(503, "stage_one_deploy_enrollment_unavailable", "App deployment enrollment could not be loaded");
  }
}

export async function finishStageOneDeployment(
  admin: RpcClient,
  attempt: DeploymentAttempt,
  enrollment: Enrollment,
  evidence: FunctionDeployEvidence | undefined,
  deployment: Record<string, unknown>,
  readCommittedDeployment: (attempt: DeploymentAttempt, evidence: FunctionDeployEvidence) => Promise<unknown>,
) {
  if (!evidence) throw new ApiError(502, "stage_one_deploy_unverified", "Function deployment could not be verified");
  let result: Awaited<ReturnType<RpcClient["rpc"]>> | undefined;
  try {
    result = await admin.rpc("app_api_stage_one_finalize_deploy", {
      p_environment_id: attempt.environmentId, p_app_id: attempt.appId, p_user_id: attempt.userId,
      p_operation_id: attempt.operationId, p_token: attempt.token, p_function_name: attempt.functionName,
      p_attempt_id: attempt.attemptId, p_build_revision: attempt.buildRevision.toLowerCase(),
      p_caller: enrollment.caller, p_signing_key: enrollment.signingKey, p_evidence: evidence, p_deployment: deployment,
    });
  } catch {
    // Transport failure can race a transaction that already committed.
  }
  const { data, error } = result ?? {};
  const verify = "The function may have changed. Ask an administrator to verify the running deployment before retrying.";
  if (error?.code === "PT403") throw new ApiError(403, "app_admin_required", "App admin access required. " + verify);
  if (error?.code === "PT409" || /^23[0-9A-Z]{3}$/.test(error?.code ?? "")) {
    throw new ApiError(409, "stage_one_deploy_receipt_conflict", "App deployment receipt could not be committed. " + verify);
  }
  if (!error && data) return data;
  try {
    const committed = await readCommittedDeployment(attempt, evidence);
    if (committed) return committed;
  } catch {
    // When a read also fails, keep the attempt fenced for reconciliation.
  }
  throw unknownReceiptOutcome();
}

function unknownReceiptOutcome() {
  return Object.assign(new ApiError(503, "stage_one_deploy_receipt_unknown", "App deployment receipt outcome could not be confirmed"),
    { providerOutcomeUnknown: true });
}


export type ScopedDeployment = {
  teamId: string; appId: string; appEnvironmentId: string; attemptId: string; revision: string;
};
type ScopedCaller = {mode?: 'apig' | 'apig-dns'; originHosts?: Record<string, string>; binding: ScopedBinding; secret: SecretRow; targets: readonly string[]};

/** Trusted deployment worker only. Targets come from resolved placements.
 * The returned environment is secret material, never a deployment receipt. */
export function buildScopedDeployment(
  deployment: ScopedDeployment, callers: ScopedCaller[], providers: ScopedProvider[], env = process.env, apigTargets: string[] = [],
  originSecret?: SecretRow,
) {
  const {appId,appEnvironmentId,teamId,attemptId,revision} = deployment;
  for (const id of [appId,appEnvironmentId,teamId,attemptId]) assertUuid(id);
  const fail = () => Error('invalid scoped deployment');
  if (typeof revision !== 'string' || !revision.trim() || !(callers.length || providers.length || apigTargets.length || originSecret)) throw fail();
  const gateways = new Map<string, Record<string,unknown>>();
  const hosts = new Set<string>();
  const reservations = new Set<string>();
  function put(b: ScopedBinding, role: ScopedBinding['role'], value: unknown) {
    assertUuid(b.gatewayEnvironmentId);
    const group = gateways.get(b.gatewayEnvironmentId) ?? {};
    if (b.teamId !== teamId || b.appId !== appId || b.appEnvironmentId !== appEnvironmentId ||
        b.role !== role || group[role] || reservations.has(b.reservationId)) throw fail();
    reservations.add(b.reservationId);
    group[role] = value;
    gateways.set(b.gatewayEnvironmentId,group);
  }
  const legacy = providers.length > 0 || callers.some(c => c.mode === undefined);
  const config = readApigConfig(env);
  function apigHost(gateway: string, target: string) {
    assertUuid(target);
    if (!config || config.gatewayEnvironmentId !== gateway) throw fail();
    const host = target + '.' + config.privateSuffix;
    if (!Object.hasOwn(config.domainIds, host)) throw fail();
    return host;
  }
  for (const gateway of apigTargets) {
    apigHost(gateway, appEnvironmentId);
    if (gateways.has(gateway)) throw fail();
    gateways.set(gateway, {provider: {mode: 'apig'}});
  }
  for (const {binding,secret,targets,mode,originHosts} of callers) {
    if (!Array.isArray(targets) || !targets.length) throw fail();
    if (mode === 'apig') {
      if (!config || (originHosts !== undefined && (!originHosts || typeof originHosts !== 'object' ||
          Array.isArray(originHosts) || Object.keys(originHosts).some(id => !targets.includes(id))))) throw fail();
      const hostHeaders: Record<string,string> = {};
      const destinations = [...targets].sort().map(id => {
        const endpoint = apigHost(binding.gatewayEnvironmentId, id);
        // Delivery is bound to the exact Host captured in the deployment scope.
        // Old FC3 targets have neither a pinned Host nor a DNS mapping.
        const host = originHostFor(config, endpoint);
        if (host !== originHosts?.[id]) throw fail();
        if (host) hostHeaders[endpoint] = host;
        return endpoint;
      });
      if (new Set(destinations).size !== destinations.length) throw fail();
      put(binding,'caller',{...apigCallerCredentials(binding,secret,env),targets:destinations,
        ...(Object.keys(hostHeaders).length && {hostHeaders})});
      continue;
    }
    if (mode !== undefined || binding.gatewayEnvironmentId === config?.gatewayEnvironmentId) throw fail();
    for (const host of targets) {
      if (typeof host !== 'string' || host.length>253 || hosts.has(host) ||
          !/^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) throw fail();
      hosts.add(host);
    }
    put(binding,'caller',{...scopedCallerCredentials(binding,secret,env),targets:[...targets].sort()});
  }
  const keys = new Set<string>();
  const fingerprints = new Set<string>();
  for (const provider of providers) {
    if (provider.binding.gatewayEnvironmentId === config?.gatewayEnvironmentId) throw fail();
    const {keyId,thumbprint} = provider.key;
    if (keys.has(keyId) || fingerprints.has(thumbprint)) throw fail();
    keys.add(keyId);
    fingerprints.add(thumbprint);
    put(provider.binding,'provider',{keyId,thumbprint,jwks:scopedProviderJwks(provider)});
  }
  return {
    ...(originSecret && { [ORIGIN_KEY]: openOriginKey({ appId, appEnvironmentId }, originSecret, env) }),
    TEAMCLU_INTERNAL_API_VERSION:'2', TEAMCLU_INTERNAL_API_ATTEMPT_ID:attemptId, [APP_ID]:appId, TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID:appEnvironmentId,
    ...(legacy && {[ISSUER]:APP_INTERNAL_JWT_ISSUER}), [REVISION]:revision,
    TEAMCLU_INTERNAL_API_GATEWAYS:JSON.stringify(Object.fromEntries([...gateways].sort(([a],[b])=>a.localeCompare(b)))),
  };
}
