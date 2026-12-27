import { body, invalid, previewToken, text, version } from '../app-api/catalog-input.js';
import { stageOneUuid, stageOneIdempotencyKey, STAGE_ONE_MAX_BODY_BYTES, type StageOneManagementConfig } from '../app-api/stage-one.js';
import { ApiError } from '../http-utils.js';
import type { OperationAction, RequestAction } from '../repository-contract.js';

function operationIds(value: unknown, min: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > 50 || new Set(value).size !== value.length) invalid();
  return value.map(stageOneUuid);
}

function requestVersion(value: unknown) {
  return version(value) || invalid();
}

function deleteVersions(ctx) {
  const params = new URLSearchParams(ctx.event.rawQueryString);
  if (ctx.rawBody.length || params.size !== 2) invalid();
  const read = (key: string) => {
    const value = params.get(key);
    if (!value || !/^(?:0|[1-9][0-9]{0,9})$/.test(value)) invalid();
    return version(Number(value));
  };
  return { expectedBindingVersion: read('expectedBindingVersion'), expectedRouteVersion: read('expectedRouteVersion') };
}

function requestPage(raw: string) {
  const page: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (Object.hasOwn(page, key)) invalid();
    if (key === 'requestId' || key === 'cursor') page[key] = stageOneUuid(value);
    else if (key === 'limit' && /^(?:[1-9]|[1-4][0-9]|50)$/.test(value)) page.limit = Number(value);
    else invalid();
  }
  return page;
}

export function registerApiRequests(router, config: StageOneManagementConfig | null) {
  if (!config?.defaultAccess) return;
  const gatewayEnvironmentId = stageOneUuid(config.environmentId);
  const base = '/v1/apps/:appId/internal-api/';
  const operation = base + 'operations/:id/';
  const access = base + 'access/:operationId';
  const read = { noStore: true };
  const write = { ...read, rawBody: true, maxBodyBytes: STAGE_ONE_MAX_BODY_BYTES };

  async function run(ctx, action: OperationAction | RequestAction, fields: Record<string, unknown>) {
    const writing = !['preview','own','list','inbox'].includes(action);
    if (action === 'list' || action === 'inbox') fields = requestPage(ctx.event.rawQueryString);
    else if (!writing && ctx.event.rawQueryString) invalid();
    const appId = stageOneUuid(ctx.params.appId);
    const input = {
      ...fields, gatewayEnvironmentId,
      ...(writing && { idempotencyKey: stageOneIdempotencyKey(ctx.getHeader('idempotency-key')) }),
    };
    if (config.controllerUnavailable && (action === 'grant' ||
      (action === 'decision' && Array.isArray(fields.approvedOperationIds) && fields.approvedOperationIds.length))) {
      throw new ApiError(503, 'unavailable', 'Internal API controller is unavailable');
    }
    return { body: await ctx.repository.catalogAccess(action, appId, input) };
  }

  router.get(operation + 'preview', read, ctx => run(ctx, 'preview', { operationId: stageOneUuid(ctx.params.id) }));
  router.get(access, read, ctx => run(ctx, 'own', { operationId: stageOneUuid(ctx.params.operationId) }));
  router.delete(operation + 'grants/:callerId', write, ctx => run(ctx, 'revoke', {
    operationId: stageOneUuid(ctx.params.id), callerAppId: stageOneUuid(ctx.params.callerId), ...deleteVersions(ctx),
  }));
  router.delete(access, write, ctx => run(ctx, 'withdraw', {
    operationId: stageOneUuid(ctx.params.operationId), ...deleteVersions(ctx),
  }));
  router.get(base + 'requests', read, ctx => run(ctx, 'list', {}));
  router.post(base + 'requests/:id/cancel', write, ctx => run(ctx, 'cancel', {
    requestId: stageOneUuid(ctx.params.id), expectedVersion: requestVersion(body(ctx, ['expectedVersion']).expectedVersion),
  }));

  // Stage 1B PUT cannot modify a managed route. Keep its explicit revocation
  // path and the reads required for versioned cleanup during a rollout freeze.
  if (config.disabled || config.catalogDisabled || config.catalogAccessDisabled) return;
  for (const action of ['bind','grant','retire'] as const) {
    router.post(operation + (action === 'grant' ? 'grants' : action), write, ctx => {
      const data = body(ctx, ['expectedBindingVersion','expectedRouteVersion', ...(action === 'grant' ? ['callerAppId'] : [])]);
      return run(ctx, action, {
        operationId: stageOneUuid(ctx.params.id),
        expectedBindingVersion: version(data.expectedBindingVersion),
        expectedRouteVersion: version(data.expectedRouteVersion),
        ...(action === 'grant' && { callerAppId: stageOneUuid(data.callerAppId) }),
      });
    });
  }
  router.get(base + 'inbox', read, ctx => run(ctx, 'inbox', {}));
  router.post(base + 'requests', write, ctx => {
    const data = body(ctx, ['targetAppId','operationIds','purpose']);
    return run(ctx, 'create', {
      targetAppId: stageOneUuid(data.targetAppId), operationIds: operationIds(data.operationIds, 1),
      purpose: text(data.purpose, 1000),
    });
  });
  router.post(base + 'inbox/:id/decision', write, ctx => {
    const data = body(ctx, ['expectedVersion','previewToken','callerAppId','approvedOperationIds']);
    return run(ctx, 'decision', {
      requestId: stageOneUuid(ctx.params.id), expectedVersion: requestVersion(data.expectedVersion),
      previewToken: previewToken(data.previewToken), callerAppId: stageOneUuid(data.callerAppId),
      approvedOperationIds: operationIds(data.approvedOperationIds, 0),
    });
  });
}
