import { readApigConfig } from '../app-api/apig-controller.js';
import { parseDocument } from '../app-api/catalog-documents.js';
import { stageOneIdempotencyKey, stageOneUuid, type StageOneManagementConfig } from '../app-api/stage-one.js';
import { invalid, body, text, version, retirementPreviews } from '../app-api/catalog-input.js';

function environmentQuery(raw: string) {
  const query = new URLSearchParams(raw);
  if (!query.size) return {};
  if (query.size !== 1 || !query.has('appEnvironmentId')) invalid();
  return { appEnvironmentId: stageOneUuid(query.get('appEnvironmentId')) };
}

function search(raw: string) {
  const input: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (Object.hasOwn(input, key)) invalid();
    switch (key) {
      case 'appEnvironmentId': input.appEnvironmentId = stageOneUuid(value); break;
      case 'appId': input.appId = stageOneUuid(value); break;
      case 'q': input.q = text(value, 200); break;
      case 'method':
        if (!['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(value)) invalid();
        input.method = value;
        break;
      case 'path': input.path = text(value, 512); break;
      case 'cursor': input.cursor = text(value, 1024); break;
      case 'limit':
        if (!/^(?:[1-9][0-9]?|100)$/.test(value)) invalid();
        input.limit = Number(value);
        break;
      default: invalid();
    }
  }
  return { limit: 20, ...input };
}

// Provider writes never accept a client-controlled actor, team or gateway.
export function registerApiCatalog(router, config: StageOneManagementConfig | null) {
  const legacy = config?.defaultAccess && !config.disabled && !config.catalogDisabled;
  if (!legacy && (config?.catalogDisabled || (process.env.APP_API_CATALOG_ENABLED ?? 'true') !== 'true' ||
      process.env.APP_API_APIG_ADMISSION_ENABLED !== 'true')) return;
  const accessDisabled = legacy ? config.catalogAccessDisabled :
    (process.env.APP_API_CATALOG_ACCESS_ENABLED ?? 'true') !== 'true';
  const gatewayEnvironmentId = stageOneUuid(legacy ? config.environmentId : readApigConfig(process.env)?.gatewayEnvironmentId);
  function providerScope(ctx, data) {
    const appId = stageOneUuid(ctx.params.appId);
    if (data.appEnvironmentId === undefined && legacy) return { appId };
    return { appId, appEnvironmentId: stageOneUuid(data.appEnvironmentId) };
  }
  const documents = '/v1/apps/:appId/internal-api/documents';
  const directory = '/v1/teams/:teamId/api-catalog';
  const read = { noStore: true };
  const write = { ...read, rawBody: true, maxBodyBytes: 2 * 1024 * 1024 + 4096 };
  for (const draft of [false, true]) {
    router.post(documents + (draft ? '' : '/validate'), write, async ctx => {
      const data = body(ctx, draft ? ['content','expectedVersion','sourceCommit','deploymentId','appEnvironmentId'] : ['content','appEnvironmentId']);
      const provider = providerScope(ctx, data);
      const content = text(data.content, 1048576);
      const metadata = draft ? {
        idempotencyKey: stageOneIdempotencyKey(ctx.getHeader('idempotency-key')),
        expectedVersion: version(data.expectedVersion),
        ...(data.deploymentId !== undefined && { deploymentId: stageOneUuid(data.deploymentId) }),
        ...(data.sourceCommit !== undefined && { sourceCommit: text(data.sourceCommit, 64) }),
      } : undefined;
      if (metadata?.sourceCommit && !/^[a-f0-9]{7,64}$/i.test(metadata.sourceCommit)) invalid();
      // Authenticate before parsing untrusted YAML. The draft RPC checks again under lock.
      const { version: currentVersion } = await ctx.repository.catalog('validate', provider, { gatewayEnvironmentId });
      const { digest, operations } = parseDocument(content, 'appEnvironmentId' in provider ? 'apig' : 'kong');
      if (!draft) return { body: { digest, operationCount: operations.length, version: currentVersion } };
      return { body: await ctx.repository.catalog('draft', provider, { gatewayEnvironmentId, ...metadata, digest, operations }) };
    });
  }
  router.get(documents + '/:id/diff', read, async ctx => {
    const provider = providerScope(ctx, environmentQuery(ctx.event.rawQueryString));
    return { body: await ctx.repository.catalog('diff', provider,
      { gatewayEnvironmentId, documentId: stageOneUuid(ctx.params.id) }) };
  });
  router.post(documents + '/:id/publish', { ...write, maxBodyBytes: 65536 }, async ctx => {
    const data = body(ctx, ['appEnvironmentId','expectedVersion','digest','confirmTeamVisibility','compatibilityPolicy','migrationNotes',
      ...(accessDisabled ? [] : ['retirementPreviews'])]);
    if (data.expectedVersion === 0 || data.confirmTeamVisibility !== true || !/^[0-9a-f]{64}$/.test(text(data.digest, 64))) invalid();
    return { body: await ctx.repository.catalog('publish', providerScope(ctx, data), {
      gatewayEnvironmentId, documentId: stageOneUuid(ctx.params.id), digest: data.digest,
      ...(data.retirementPreviews !== undefined && { retirementPreviews: retirementPreviews(data.retirementPreviews) }),
      confirmTeamVisibility: true, expectedVersion: version(data.expectedVersion),
      compatibilityPolicy: text(data.compatibilityPolicy, 2000), migrationNotes: text(data.migrationNotes, 2000),
      idempotencyKey: stageOneIdempotencyKey(ctx.getHeader('idempotency-key')),
    }) };
  });
  router.get(directory, read, async ctx => ({
    body: await ctx.repository.catalog('list', { teamId: stageOneUuid(ctx.params.teamId) }, search(ctx.event.rawQueryString)),
  }));
  router.get(directory + '/:operationId', read, async ctx => {
    return { body: await ctx.repository.catalog('detail', { teamId: stageOneUuid(ctx.params.teamId) },
      { operationId: stageOneUuid(ctx.params.operationId), ...environmentQuery(ctx.event.rawQueryString) }) };
  });
}
