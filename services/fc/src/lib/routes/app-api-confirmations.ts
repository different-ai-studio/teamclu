import { body, invalid, text, previewToken } from '../app-api/catalog-input.js';
import { stageOneIdempotencyKey, stageOneUuid, STAGE_ONE_MAX_BODY_BYTES, type StageOneManagementConfig } from '../app-api/stage-one.js';

const rules = {
  publish: ['documentId', 'compatibilityPolicy', 'migrationNotes', 'confirmTeamVisibility'],
  bind: ['operationId'],
  grant: ['operationId', 'callerAppId'],
  revoke: ['operationId', 'callerAppId'],
  withdraw: ['operationId'],
  retire: ['operationId'],
  create: ['targetAppId', 'operationIds', 'purpose'],
  decision: ['requestId', 'approvedOperationIds'],
  cancel: ['requestId'],
};

function proposalInput(action: string, input: unknown) {
  if (typeof action !== 'string' || !Object.hasOwn(rules, action) ||
      !input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const required = rules[action] as string[];
  const keys = new Set(required);
  if (required.some(key => !Object.hasOwn(input,key))) invalid();
  for (const [k,v] of Object.entries(input)) {
    if (!keys.has(k)) invalid();
    if (k.endsWith('Ids')) {
      if (!Array.isArray(v) || (k === 'operationIds' && !v.length) || v.length > 50 || new Set(v).size !== v.length) invalid();
      v.forEach(stageOneUuid);
    } else if (k.endsWith('Id')) stageOneUuid(v);
    else if (k === 'confirmTeamVisibility') { if (v !== true) invalid(); }
    else text(v, k === 'purpose' ? 1000 : 2000);
  }
  return input;
}

export function registerApiConfirmations(router, config: StageOneManagementConfig | null) {
  if (!config?.defaultAccess) return;
  const gatewayEnvironmentId = stageOneUuid(config.environmentId);
  const base = '/v1/teams/:teamId/api-confirmations';
  const read = { noStore: true };
  const write = { ...read, rawBody: true, maxBodyBytes: STAGE_ONE_MAX_BODY_BYTES };
  const freeze = config.disabled || config.catalogDisabled || config.catalogAccessDisabled;
  const run = async (ctx, action: string, input: Record<string,unknown>, allowQuery = false) => {
    if (!allowQuery && ctx.event.rawQueryString) invalid();
    const teamId = stageOneUuid(ctx.params.teamId);
    return { body: await ctx.repository.confirmation(action,teamId,
      { ...input, gatewayEnvironmentId }, !!config.controllerUnavailable) };
  };
  const key = ctx => stageOneIdempotencyKey(ctx.getHeader('idempotency-key'));
  router.get(base + '/status', read, ctx => {
    const params = new URLSearchParams(ctx.event.rawQueryString);
    if (params.size !== 1) invalid();
    return run(ctx,'status',{ idempotencyKey: stageOneIdempotencyKey(params.get('idempotencyKey')) },true);
  });
  router.get(base + '/:id/status', read, ctx => run(ctx,'status',{ id: stageOneUuid(ctx.params.id) }));
  router.get(base, read, ctx => run(ctx,'list',{}));
  router.get(base + '/:id', read, ctx => run(ctx,'get',{ id: stageOneUuid(ctx.params.id) }));
  for (const action of ['approve','reject']) {
    if (freeze && action === 'approve') continue;
    router.post(base + '/:id/' + action, write, ctx => {
      const { digest } = body(ctx,['digest']);
      return run(ctx,action,{ id: stageOneUuid(ctx.params.id), digest: previewToken(digest), idempotencyKey: key(ctx) });
    });
  }
  if (freeze) return;
  router.post(base, write, ctx => {
    const data = body(ctx,['action','appId','reviewerUserId','input']);
    return run(ctx,'propose',{
      appId: stageOneUuid(data.appId), reviewerUserId: stageOneUuid(data.reviewerUserId),
      action: data.action, input: proposalInput(data.action,data.input), idempotencyKey: key(ctx),
    });
  });
}
