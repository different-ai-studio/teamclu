import { readApigConfig } from './apig-controller.js';
import { sealedCallerCandidate } from './caller-credentials.js';
import type { ApiEdgeInput } from './environment-scope.js';
import { isInternalApiRoute, stageOneUuid } from './stage-one.js';

/** The trusted gateway pins AAD. SQL checks the unique live intersection and
 * issues the candidate only after validating the provider administrator. */
export function grantArguments(input: ApiEdgeInput, env: NodeJS.ProcessEnv) {
  const config = readApigConfig(env);
  const { callerAppId, callerAppEnvironmentId, targetAppEnvironmentId, operationId, method, path } = input;
  if (!config || env.APP_API_APIG_ADMISSION_ENABLED !== 'true' ||
      !config.domainIds[targetAppEnvironmentId + '.' + config.privateSuffix]) throw Error('Admission unavailable');
  if (!isInternalApiRoute(method, path) || path === '/internal/api/v1/teamclu-readiness') {
    throw Object.assign(Error('Invalid grant'), { code: 'PT422' });
  }
  const { secretId, ciphertext } = sealedCallerCandidate(config.gatewayEnvironmentId,
    stageOneUuid(callerAppId), stageOneUuid(callerAppEnvironmentId), env);
  return {
    p_gateway: config.gatewayEnvironmentId, p_secret: secretId, p_ciphertext: ciphertext,
    p_input: { callerAppId, callerAppEnvironmentId, operationId: stageOneUuid(operationId), method, path },
  };
}
