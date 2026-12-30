import { isInternalApiRoute, stageOneUuid, STAGE_ONE_MAX_BODY_BYTES } from '../app-api/stage-one.js';
import { ApiError } from '../http-utils.js';

export const environmentGrantsPath = '/v1/apps/:targetAppId/environments/:targetAppEnvironmentId/internal-api/grants';
const reauthorize = '/v1/apps/:callerAppId/environments/:callerAppEnvironmentId/internal-api/reauthorize';
const options = { rawBody: true, maxBodyBytes: STAGE_ONE_MAX_BODY_BYTES, noStore: true };
const invalid = () => new ApiError(422, 'validation_failed', 'Invalid environment grant');
const fields = ['callerAppId', 'callerAppEnvironmentId', 'operationId', 'method', 'path', 'requestId'];

function target(ctx) {
  if (ctx.event.rawQueryString) throw invalid();
  return {
    targetAppId: stageOneUuid(ctx.params.targetAppId),
    targetAppEnvironmentId: stageOneUuid(ctx.params.targetAppEnvironmentId),
  };
}

function key(ctx) {
  if (ctx.rawBody.length) throw invalid();
  return { ...target(ctx), edgeId: stageOneUuid(ctx.params.edgeId) };
}

function caller(ctx) {
  if (ctx.event.rawQueryString) throw invalid();
  return {
    callerAppId: stageOneUuid(ctx.params.callerAppId),
    callerAppEnvironmentId: stageOneUuid(ctx.params.callerAppEnvironmentId),
  };
}

function readBody(ctx, required: string[]) {
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(ctx.rawBody)); }
  catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== required.length ||
      required.some(field => !Object.hasOwn(value, field))) throw invalid();
  return value;
}

export function registerEnvironmentApiGrants(router) {
  router.get(reauthorize, options, async ctx => {
    if (ctx.rawBody.length) throw invalid();
    return { body: await ctx.repository.getEnvironmentApiKeyStatus(caller(ctx)) };
  });
  router.post(reauthorize, options, async ctx => {
    const value = readBody(ctx, ['requestId', 'reservationId']);
    const input = { ...caller(ctx), requestId: stageOneUuid(value.requestId), reservationId: stageOneUuid(value.reservationId) };
    return { statusCode: 202, body: await ctx.repository.reauthorizeEnvironmentApiKey(input) };
  });
  router.post(environmentGrantsPath, options, async ctx => {
    const provider = target(ctx);
    const value = readBody(ctx, fields);
    if (!isInternalApiRoute(value.method, value.path) ||
        value.path === '/internal/api/v1/teamclu-readiness') throw invalid();
    const input = {
      ...provider, callerAppId: stageOneUuid(value.callerAppId),
      callerAppEnvironmentId: stageOneUuid(value.callerAppEnvironmentId),
      operationId: stageOneUuid(value.operationId), method: value.method, path: value.path,
    };
    return { statusCode: 202, body: await ctx.repository.prepareEnvironmentApiGrant(input, stageOneUuid(value.requestId)) };
  });
  router.get(environmentGrantsPath + '/:edgeId', options, async ctx => ({
    body: await ctx.repository.getEnvironmentApiGrant(key(ctx)),
  }));
  router.delete(environmentGrantsPath + '/:edgeId', options, async ctx => ({
    statusCode: 202, body: await ctx.repository.revokeEnvironmentApiGrant(key(ctx)),
  }));
}
