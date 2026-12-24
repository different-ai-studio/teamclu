import { isAbsolute, resolve } from 'node:path';
import { assertUuid } from './runtime-types.js';

export interface PublisherConfig {
  environmentId: string;
  serviceId: string;
  serviceToken: string;
  controlPlaneOrigin: string;
  stateDirectory: string;
  signingKeyDirectory: string;
}

export function readPublisherConfig(env: NodeJS.ProcessEnv): PublisherConfig | null {
  const { APP_API_STAGE_ONE_ENABLED: enabled, APP_API_STAGE_ONE_PUBLISHER_ENABLED: publisher } = env;
  if (enabled === undefined || enabled === 'false' || publisher === undefined || publisher === 'false') return null;
  try {
    if (enabled !== 'true' || publisher !== 'true') throw Error();
    const environmentId = env.APP_API_GATEWAY_ENVIRONMENT_ID;
    const serviceId = env.APP_API_RUNTIME_SERVICE_ID;
    const serviceToken = env.APP_API_RUNTIME_SERVICE_TOKEN;
    const stateDirectory = env.APP_API_RUNTIME_STATE_DIRECTORY;
    const signingKeyDirectory = env.APP_API_RUNTIME_SIGNING_KEY_DIRECTORY;
    const controlPlaneUrl = env.APP_API_RUNTIME_CONTROL_PLANE_URL;
    assertUuid(environmentId);
    if (!serviceId || !/^[A-Za-z0-9._-]{1,100}$/.test(serviceId) ||
        !serviceToken || !/^[A-Za-z0-9_-]{43,256}$/.test(serviceToken) ||
        Buffer.from(serviceToken, 'base64url').toString('base64url') !== serviceToken) throw Error();
    if (!stateDirectory || !isAbsolute(stateDirectory) || resolve(stateDirectory) !== stateDirectory ||
        !signingKeyDirectory || !isAbsolute(signingKeyDirectory) || resolve(signingKeyDirectory) !== signingKeyDirectory ||
        stateDirectory === signingKeyDirectory || stateDirectory.includes('\0') || signingKeyDirectory.includes('\0')) throw Error();
    if (!controlPlaneUrl) throw Error();
    const url = new URL(controlPlaneUrl);
    // Compare the input as well: WHATWG URL normalizes shorthand IPv4, credentials and path aliases.
    if (controlPlaneUrl !== url.origin && controlPlaneUrl !== url.origin + '/') throw Error();
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw Error();
    return { environmentId, serviceId, serviceToken, stateDirectory, signingKeyDirectory, controlPlaneOrigin: url.origin };
  } catch {
    throw Error('Invalid Stage 1 publisher configuration');
  }
}
