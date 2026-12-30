import { environmentGrantsPath } from './app-api-environment-grants.js';
import { body, invalid } from '../app-api/catalog-input.js';
import { stageOneUuid, type StageOneManagementConfig } from '../app-api/stage-one.js';

export function registerApiDiagnostics(router, config: StageOneManagementConfig | null) {
  const origin = '/v1/apps/:targetAppId/environments/:targetAppEnvironmentId/internal-api/origin';
  const options = { noStore: true, rawBody: true, maxBodyBytes: 1024 };
  const scope = ctx => ({
    appId: stageOneUuid(ctx.params.targetAppId),
    appEnvironmentId: stageOneUuid(ctx.params.targetAppEnvironmentId),
  });
  router.get(origin, options, async ctx => {
    if (ctx.event.rawQueryString || ctx.rawBody.length || ctx.headers['transfer-encoding'] !== undefined ||
        (ctx.headers['content-length'] !== undefined && ctx.headers['content-length'] !== '0')) invalid();
    return { body: await ctx.repository.environmentApiOrigin(scope(ctx), 'status') };
  });
  router.post(origin + '/recheck', options, async ctx => {
    body(ctx, []);
    return { body: await ctx.repository.environmentApiOrigin(scope(ctx), 'recheck') };
  });
  router.post(origin + '/reset', options, async ctx => {
    const { expectedRevision } = body(ctx, ['expectedRevision']);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) invalid();
    return { body: await ctx.repository.resetEnvironmentApiOrigin(scope(ctx), expectedRevision) };
  });
  // Scoped checks remain available when legacy management or new grants are disabled.
  router.get(environmentGrantsPath, { noStore: true }, async ctx => {
    const query = new URLSearchParams(ctx.event.rawQueryString);
    const length = ctx.headers['content-length'];
    if (query.size !== 3 || ctx.event.body || ctx.headers['transfer-encoding'] !== undefined ||
        (length !== undefined && length !== '0')) invalid();
    return { body: await ctx.repository.diagnoseEnvironmentApiGrant({
      targetAppId: stageOneUuid(ctx.params.targetAppId),
      targetAppEnvironmentId: stageOneUuid(ctx.params.targetAppEnvironmentId),
      callerAppId: stageOneUuid(query.get('callerAppId')),
      callerAppEnvironmentId: stageOneUuid(query.get('callerAppEnvironmentId')),
      operationId: stageOneUuid(query.get('operationId')),
    }) };
  });
  if (!config?.defaultAccess) return;
  const gateway = stageOneUuid(config.environmentId);
  router.get('/v1/apps/:appId/internal-api/entry-evidence', { noStore:true }, async ctx => {
    const length = ctx.headers['content-length'];
    if (ctx.event.rawQueryString || ctx.event.body || ctx.headers['transfer-encoding'] !== undefined ||
        (length !== undefined && length !== '0')) invalid();
    return { body: await ctx.repository.readEntryEvidence(stageOneUuid(ctx.params.appId), gateway) };
  });
  router.get('/v1/apps/:appId/internal-api/access/:operationId/diagnose', { noStore:true }, async ctx => {
    if (ctx.event.rawQueryString) invalid();
    return { body: await ctx.repository.diagnoseAccess(stageOneUuid(ctx.params.appId),
      stageOneUuid(ctx.params.operationId),gateway) };
  });
  // Leave POST /invoke unregistered until a trusted caller-bound executor exists.
}
