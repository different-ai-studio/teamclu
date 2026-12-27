import { invalid } from '../app-api/catalog-input.js';
import { stageOneUuid, type StageOneManagementConfig } from '../app-api/stage-one.js';

export function registerApiDiagnostics(router, config: StageOneManagementConfig | null) {
  if (!config?.defaultAccess) return;
  const gateway = stageOneUuid(config.environmentId);
  router.get('/v1/apps/:appId/internal-api/access/:operationId/diagnose', { noStore:true }, async ctx => {
    if (ctx.event.rawQueryString) invalid();
    return { body: await ctx.repository.diagnoseAccess(stageOneUuid(ctx.params.appId),
      stageOneUuid(ctx.params.operationId),gateway) };
  });
  // Leave POST /invoke unregistered until a trusted caller-bound executor exists.
}
