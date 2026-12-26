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
  if (enabled !== 'true' || publisher !== 'true') throw Error('Invalid Stage 1 publisher configuration');
  return parsePublisherConfig(
    env.APP_API_GATEWAY_ENVIRONMENT_ID, env.APP_API_RUNTIME_SERVICE_ID, env.APP_API_RUNTIME_SERVICE_TOKEN,
    env.APP_API_RUNTIME_STATE_DIRECTORY, env.APP_API_RUNTIME_SIGNING_KEY_DIRECTORY, env.APP_API_RUNTIME_CONTROL_PLANE_URL,
  );
}

function parsePublisherConfig(
  environmentId: string | undefined, serviceId: string | undefined, serviceToken: string | undefined,
  stateDirectory: string | undefined, signingKeyDirectory: string | undefined, controlPlaneUrl: string | undefined,
): PublisherConfig {
  try {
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

export function readBoundedPublisherConfig(env: NodeJS.ProcessEnv, args: string[]) {
  try {
    const [environmentId, runId, deadline, first, second] = args;
    if (args.length !== 5 || [env.APP_API_STAGE_ONE_ENABLED, env.APP_API_STAGE_ONE_PUBLISHER_ENABLED]
      .some(flag => flag !== undefined && flag !== 'false')) throw Error();
    assertUuid(runId);
    const config = parsePublisherConfig(
      env.APP_API_RUNTIME_QA_ENVIRONMENT_ID, env.APP_API_RUNTIME_QA_SERVICE_ID, env.APP_API_RUNTIME_QA_SERVICE_TOKEN,
      env.APP_API_RUNTIME_QA_STATE_DIRECTORY, env.APP_API_RUNTIME_QA_SIGNING_KEY_DIRECTORY,
      env.APP_API_RUNTIME_QA_CONTROL_PLANE_URL,
    );
    if (environmentId !== config.environmentId || new URL(config.controlPlaneOrigin).hostname !== '127.0.0.1') throw Error();
    const deadlineMs = Date.parse(deadline);
    if (new Date(deadlineMs).toISOString() !== deadline || deadlineMs - Date.now() > 12 * 60_000) throw Error();
    const generations = [first, second].map(value => {
      const generation = Number(value);
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(generation)) throw Error();
      return generation;
    });
    if (generations[1] !== generations[0] + 1) throw Error();
    return { config, runId, deadline, deadlineMs, generations };
  } catch {
    throw Error('INVALID_CONFIGURATION');
  }
}
