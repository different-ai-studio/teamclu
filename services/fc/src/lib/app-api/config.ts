import { timingSafeEqual } from 'node:crypto';
import { assertUuid, type ServiceIdentity } from './runtime-types.js';
export interface StageOneConfig { environmentId: string; serviceId: string; serviceToken: string }
/** No table/client/Secret dependency is constructed unless explicitly enabled. Not wired into existing Apps. */
export function createStageOneFeature<T>(env: NodeJS.ProcessEnv, create: (config: StageOneConfig) => T): T | null {
  if (env.APP_API_STAGE_ONE_ENABLED === undefined || env.APP_API_STAGE_ONE_ENABLED === 'false') return null;
  if (env.APP_API_STAGE_ONE_ENABLED !== 'true') throw Error('invalid Stage 1 configuration');
  const environmentId = env.APP_API_GATEWAY_ENVIRONMENT_ID;
  const serviceId = env.APP_API_RUNTIME_SERVICE_ID;
  const serviceToken = env.APP_API_RUNTIME_SERVICE_TOKEN;
  try { assertUuid(environmentId); } catch { throw Error('invalid Stage 1 configuration'); }
  if (!serviceId || !/^[A-Za-z0-9._-]{1,100}$/.test(serviceId) || !serviceToken || !/^[A-Za-z0-9_-]{43,256}$/.test(serviceToken) || Buffer.from(serviceToken, 'base64url').length < 32 || Buffer.from(serviceToken, 'base64url').toString('base64url') !== serviceToken) throw Error('invalid Stage 1 configuration');
  return create({ environmentId, serviceId, serviceToken });
}
export function authenticateStageOneService(config: StageOneConfig, authorization: string | undefined, environmentId: string, serviceId: string): ServiceIdentity {
  const actual = Buffer.from(authorization ?? '');
  const expected = Buffer.from(`Bearer ${config.serviceToken}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected) || environmentId !== config.environmentId || serviceId !== config.serviceId) throw Error('service access denied');
  return { environmentId: config.environmentId, serviceId: config.serviceId };
}
