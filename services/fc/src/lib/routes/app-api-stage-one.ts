import {
  parseStageOnePut, stageOneEnvironment, stageOneIdempotencyKey,
  stageOneRouteCollection, stageOneRouteView, stageOneUuid,
  STAGE_ONE_MAX_BODY_BYTES, type StageOneManagementConfig,
} from '../app-api/stage-one.js';
import { ApiError } from '../http-utils.js';

/** Management only. No snapshot, secrets, worker or publisher endpoints. */
export function registerAppApiStageOne(router, config: StageOneManagementConfig | null) {
  if (!config) return;
  stageOneUuid(config.environmentId);
  router.get('/v1/apps/:appId/internal-api/routes', { noStore: true }, async (ctx) => {
    const appId = stageOneUuid(ctx.params.appId);
    const query = new URLSearchParams(ctx.event.rawQueryString);
    if ([...query.keys()].some(key => key !== 'environmentId') || query.getAll('environmentId').length !== 1) throw new ApiError(422, 'validation_failed', 'Invalid internal API authorization query');
    const environmentId = stageOneEnvironment(ctx.query.get('environmentId'), config);
    const items = stageOneRouteCollection(await ctx.repository.listStageOneRoutes(appId, environmentId));
    return { body: { items, nextCursor: null } };
  });
  router.put('/v1/apps/:appId/internal-api/routes/:routeId', { rawBody: true, maxBodyBytes: STAGE_ONE_MAX_BODY_BYTES, noStore: true }, async (ctx) => {
    const appId = stageOneUuid(ctx.params.appId), routeId = stageOneUuid(ctx.params.routeId);
    const { input, expectedVersion, environmentId } = parseStageOnePut(ctx.rawBody, config);
    const key = stageOneIdempotencyKey(ctx.getHeader('idempotency-key'));
    return { body: stageOneRouteView(await ctx.repository.putStageOneRoute(appId, routeId, input, expectedVersion, key, environmentId)) };
  });
}
