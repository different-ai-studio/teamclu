import { parseDocument } from '../app-api/catalog-documents.js';
import { stageOneIdempotencyKey, stageOneUuid, type StageOneManagementConfig } from '../app-api/stage-one.js';
import { ApiError } from '../http-utils.js';

function invalid(): never {
  throw new ApiError(422, 'validation_failed', 'Invalid API catalog request');
}

function body(ctx, allowed: string[]) {
  if (ctx.event.rawQueryString) invalid();
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(ctx.rawBody));
  } catch { invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid();
  return value;
}

function text(value: unknown, length: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > length || value.includes('\0')) invalid();
  return value;
}

function version(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 2147483647) invalid();
  return value;
}

function search(raw: string) {
  const input: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (Object.hasOwn(input, key)) invalid();
    switch (key) {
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

// Single-environment adapter. No client-controlled actor, team or gateway on provider writes.
export function registerApiCatalog(router, config: StageOneManagementConfig | null) {
  if (!config?.defaultAccess || config.disabled || config.catalogDisabled) return;
  const gatewayEnvironmentId = stageOneUuid(config.environmentId);
  const documents = '/v1/apps/:appId/internal-api/documents';
  const directory = '/v1/teams/:teamId/api-catalog';
  const read = { noStore: true };
  const write = { ...read, rawBody: true, maxBodyBytes: 2 * 1024 * 1024 + 4096 };
  for (const draft of [false, true]) {
    router.post(documents + (draft ? '' : '/validate'), write, async ctx => {
      const scope = { appId: stageOneUuid(ctx.params.appId) };
      const data = body(ctx, draft ? ['content','expectedVersion','sourceCommit','deploymentId'] : ['content']);
      const content = text(data.content, 1048576);
      const metadata = draft ? {
        idempotencyKey: stageOneIdempotencyKey(ctx.getHeader('idempotency-key')),
        expectedVersion: version(data.expectedVersion),
        ...(data.deploymentId !== undefined && { deploymentId: stageOneUuid(data.deploymentId) }),
        ...(data.sourceCommit !== undefined && { sourceCommit: text(data.sourceCommit, 64) }),
      } : undefined;
      if (metadata?.sourceCommit && !/^[a-f0-9]{7,64}$/i.test(metadata.sourceCommit)) invalid();
      // Authenticate before parsing untrusted YAML. The draft RPC checks again under lock.
      const { version: currentVersion } = await ctx.repository.catalog('validate', scope, { gatewayEnvironmentId });
      const { digest, operations } = parseDocument(content);
      if (!draft) return { body: { digest, operationCount: operations.length, version: currentVersion } };
      return { body: await ctx.repository.catalog('draft', scope, { gatewayEnvironmentId, ...metadata, digest, operations }) };
    });
  }
  router.get(documents + '/:id/diff', read, async ctx => {
    if (ctx.event.rawQueryString) invalid();
    return { body: await ctx.repository.catalog('diff', { appId: stageOneUuid(ctx.params.appId) },
      { gatewayEnvironmentId, documentId: stageOneUuid(ctx.params.id) }) };
  });
  router.post(documents + '/:id/publish', { ...write, maxBodyBytes: 65536 }, async ctx => {
    const data = body(ctx, ['expectedVersion','digest','confirmTeamVisibility','compatibilityPolicy','migrationNotes']);
    if (data.expectedVersion === 0 || data.confirmTeamVisibility !== true || !/^[0-9a-f]{64}$/.test(text(data.digest, 64))) invalid();
    return { body: await ctx.repository.catalog('publish', { appId: stageOneUuid(ctx.params.appId) }, {
      gatewayEnvironmentId, documentId: stageOneUuid(ctx.params.id), digest: data.digest,
      confirmTeamVisibility: true, expectedVersion: version(data.expectedVersion),
      compatibilityPolicy: text(data.compatibilityPolicy, 2000), migrationNotes: text(data.migrationNotes, 2000),
      idempotencyKey: stageOneIdempotencyKey(ctx.getHeader('idempotency-key')),
    }) };
  });
  router.get(directory, read, async ctx => ({
    body: await ctx.repository.catalog('list', { teamId: stageOneUuid(ctx.params.teamId) }, search(ctx.event.rawQueryString)),
  }));
  router.get(directory + '/:operationId', read, async ctx => {
    if (ctx.event.rawQueryString) invalid();
    return { body: await ctx.repository.catalog('detail', { teamId: stageOneUuid(ctx.params.teamId) },
      { operationId: stageOneUuid(ctx.params.operationId) }) };
  });
}
