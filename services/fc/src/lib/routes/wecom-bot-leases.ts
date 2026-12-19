/**
 * Team-wide WeCom bot leases (#2543).
 *
 * One live holder per (team, bot_id). Daemons claim before opening the long
 * connection; a second machine is refused unless it passes `force`.
 */
export function registerWecomBotLeases(router) {
  router.get("/v1/teams/:teamId/wecom/bot-leases", async (ctx) => {
    const items = await ctx.repository.listWecomBotLeases(ctx.params.teamId);
    return { body: { items } };
  });

  router.post("/v1/teams/:teamId/wecom/bot-leases/heartbeat", async (ctx) => {
    const body = ctx.json ?? {};
    const items = await ctx.repository.heartbeatWecomBotLeases(ctx.params.teamId, body);
    return { body: { items } };
  });

  router.get("/v1/teams/:teamId/wecom/bot-leases/:botId", async (ctx) => {
    const item = await ctx.repository.getWecomBotLease(
      ctx.params.teamId,
      decodeURIComponent(ctx.params.botId),
    );
    return { body: item };
  });

  router.put("/v1/teams/:teamId/wecom/bot-leases/:botId", async (ctx) => {
    const item = await ctx.repository.claimWecomBotLease(
      ctx.params.teamId,
      decodeURIComponent(ctx.params.botId),
      ctx.json ?? {},
    );
    return { body: item };
  });

  router.delete("/v1/teams/:teamId/wecom/bot-leases/:botId", async (ctx) => {
    const body = { ...(ctx.json ?? {}) };
    if (!body.deviceId && ctx.query?.get?.("deviceId")) {
      body.deviceId = ctx.query.get("deviceId");
    }
    await ctx.repository.releaseWecomBotLease(
      ctx.params.teamId,
      decodeURIComponent(ctx.params.botId),
      body,
    );
    return { statusCode: 204, body: null };
  });
}
