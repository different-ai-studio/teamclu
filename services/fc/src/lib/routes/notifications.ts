import { ApiError } from "../http-utils.js";
import { requireString } from "../routing-utils.js";

export function registerNotifications(router) {
  router.post("/v1/devices/push-token", async (ctx) => {
    const body = ctx.json ?? {};
    requireString(body.deviceId, "deviceId");
    requireString(body.token, "token");
    await ctx.repository.registerDevicePushToken({
      deviceId: body.deviceId,
      platform: body.platform ?? "ios",
      provider: body.provider ?? "apns",
      token: body.token,
      appVersion: body.appVersion ?? null,
    });
    return { statusCode: 204, body: null };
  });

  router.get("/v1/notifications/prefs", async (ctx) => {
    const out = await ctx.repository.getNotificationPrefs();
    return { body: out };
  });

  router.put("/v1/notifications/prefs", async (ctx) => {
    const body = ctx.json ?? {};
    const out = await ctx.repository.putNotificationPrefs(body);
    return { body: out };
  });

  // Frontend client (cloud-api/notifications.ts) uses POST for save; mirror PUT.
  router.post("/v1/notifications/prefs", async (ctx) => {
    const body = ctx.json ?? {};
    const out = await ctx.repository.putNotificationPrefs(body);
    return { body: out };
  });

  router.get("/v1/notifications/muted-sessions", async (ctx) => {
    // repo.listMutedSessions already returns { items: [...] }
    const out = await ctx.repository.listMutedSessions();
    return { body: out };
  });

  router.post("/v1/sessions/:sessionId/mute", async (ctx) => {
    const sessionId = decodeURIComponent(ctx.params.sessionId);
    const body = ctx.json ?? {};
    await ctx.repository.muteSession(sessionId, body);
    return { statusCode: 204, body: null };
  });

  router.delete("/v1/sessions/:sessionId/mute", async (ctx) => {
    const sessionId = decodeURIComponent(ctx.params.sessionId);
    await ctx.repository.unmuteSession(sessionId);
    return { statusCode: 204, body: null };
  });

  // ActivityKit push token for this device's agent-turn Live Activity (#1706).
  // The user comes from the bearer token; the RPC checks participation.
  router.put("/v1/sessions/:sessionId/live-activity", async (ctx) => {
    const sessionId = decodeURIComponent(ctx.params.sessionId);
    const body = ctx.json ?? {};
    const deviceId = requireString(body.deviceId, "deviceId");
    const token = requireString(body.token, "token");
    if (!LIVE_ACTIVITY_TOKEN.test(token)) {
      throw new ApiError(400, "validation_failed", "token must be a hex APNs token");
    }
    await ctx.repository.registerLiveActivityToken(sessionId, { deviceId, token });
    return { statusCode: 204, body: null };
  });

  // `token`, when given, must still be the stored one: a late DELETE for an
  // activity the device has already replaced must not remove the new token.
  router.delete("/v1/sessions/:sessionId/live-activity", async (ctx) => {
    const sessionId = decodeURIComponent(ctx.params.sessionId);
    const deviceId = requireString(ctx.query.get("deviceId"), "deviceId");
    const token = ctx.query.get("token") || null;
    if (token !== null && !LIVE_ACTIVITY_TOKEN.test(token)) {
      throw new ApiError(400, "validation_failed", "token must be a hex APNs token");
    }
    await ctx.repository.deleteLiveActivityToken(sessionId, { deviceId, token });
    return { statusCode: 204, body: null };
  });
}

/** Same bound as the table's CHECK (20261202000100): 16–512 hex chars. */
const LIVE_ACTIVITY_TOKEN = /^[0-9a-fA-F]{16,512}$/;