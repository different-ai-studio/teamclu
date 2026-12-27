import { parseEnrollment } from '../app-api/enrollment-types.js';
import {
  parseStageOnePut, stageOneAppAllowed, stageOneEnvironment, stageOneIdempotencyKey,
  stageOneRouteCollection, stageOnePutReceipt, stageOneUuid,
  STAGE_ONE_MAX_BODY_BYTES, type StageOneManagementConfig,
} from '../app-api/stage-one.js';
import { ApiError } from '../http-utils.js';

/** Management only. No snapshot, secrets, worker or publisher endpoints. */
export function registerAppApiStageOne(router, config: StageOneManagementConfig | null) {
  if (!config) return;
  stageOneUuid(config.environmentId);
  const appAllowlist = config.appAllowlist && [...config.appAllowlist];
  const requireAllowedApp = (appId: string) => {
    if (!stageOneAppAllowed(config, appId)) throw new ApiError(404, 'not_found', 'App not found');
  };
  const registry = config.defaultAccess ? 'default' : config.teamAllowlist && [...config.teamAllowlist];
  const scope = registry ? [registry] as const : [] as const;
  const requireEnabled = () => {
    if (config.disabled) throw new ApiError(403, 'forbidden', 'Internal API access is disabled');
    if (config.controllerUnavailable) throw new ApiError(503, 'unavailable', 'Internal API controller is unavailable');
  };
  const queryEnvironment = (rawQueryString: string) => {
    const query = new URLSearchParams(rawQueryString);
    if ([...query.keys()].some(key => key !== 'environmentId') || query.getAll('environmentId').length !== 1) throw new ApiError(422, 'validation_failed', 'Invalid internal API authorization query');
    return stageOneEnvironment(query.get('environmentId'), config);
  };
  if (registry && (registry === 'default' || (registry.length && appAllowlist?.length))) {
    router.get('/v1/apps/:appId/internal-api/enrollment', { noStore: true }, async (ctx) => {
      const appId = stageOneUuid(ctx.params.appId);
      requireAllowedApp(appId);
      const environmentId = queryEnvironment(ctx.event.rawQueryString);
      return { body: await ctx.repository.getEnrollment(appId, environmentId, registry) };
    });
    for (const operation of ['caller', 'provider', 'actions'] as const) {
      if (config.defaultAccess && operation !== 'actions') continue;
      const path = operation === 'actions' ? 'enrollment/actions' : operation;
      router.post('/v1/apps/:appId/internal-api/' + path,
        { rawBody: true, maxBodyBytes: STAGE_ONE_MAX_BODY_BYTES, noStore: true }, async (ctx) => {
          const appId = stageOneUuid(ctx.params.appId);
          requireAllowedApp(appId);
          if (ctx.event.rawQueryString) throw new ApiError(422, 'validation_failed', 'Unexpected enrollment query');
          const key = stageOneIdempotencyKey(ctx.getHeader('idempotency-key'));
          const command = parseEnrollment(ctx.rawBody, config, appId, key, operation);
          if (!('action' in command) || command.action !== 'suspend') requireEnabled();
          const body = 'action' in command
            ? await ctx.repository.applyEnrollmentAction(command)
            : await ctx.repository.enrollAppRole(command);
          return { statusCode: 202, body };
        });
    }
  }
  router.get('/v1/apps/:appId/internal-api/routes', { noStore: true }, async (ctx) => {
    const appId = stageOneUuid(ctx.params.appId);
    requireAllowedApp(appId);
    const environmentId = queryEnvironment(ctx.event.rawQueryString);
    const items = stageOneRouteCollection(await ctx.repository.listStageOneRoutes(appId, environmentId, ...scope), config.defaultAccess ? appId : undefined);
    return { body: {
      items: items.filter(item => stageOneAppAllowed(config, item.targetAppId) &&
        item.callerAppIds.every(id => stageOneAppAllowed(config, id))),
      nextCursor: null,
    } };
  });
  router.put('/v1/apps/:appId/internal-api/routes/:routeId', { rawBody: true, maxBodyBytes: STAGE_ONE_MAX_BODY_BYTES, noStore: true }, async (ctx) => {
    const appId = stageOneUuid(ctx.params.appId), routeId = stageOneUuid(ctx.params.routeId);
    requireAllowedApp(appId);
    if (ctx.event.rawQueryString) throw new ApiError(422, 'validation_failed', 'Unexpected authorization query');
    const { input, expectedVersion, environmentId } = parseStageOnePut(ctx.rawBody, config);
    if (input.enabled) requireEnabled();
    input.callerAppIds.forEach(requireAllowedApp);
    const key = stageOneIdempotencyKey(ctx.getHeader('idempotency-key'));
    return { body: stageOnePutReceipt(await ctx.repository.putStageOneRoute(appId, routeId, input, expectedVersion, key, environmentId, appAllowlist, ...scope)) };
  });
}
