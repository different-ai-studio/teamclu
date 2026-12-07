import { ApiError } from "../http-utils.js";
import { requireString } from "../routing-utils.js";

export function registerNotifications(router) {
  router.post("/v1/devices/push-token", async (ctx) => {
    const body = ctx.json ?? {};
    requireString(body.deviceId, "deviceId");
    requireString(body.token, "token");
    const provider = body.provider ?? "apns";
    if (!PUSH_PROVIDERS.has(provider)) {
      throw new ApiError(400, "validation_failed", PROVIDER_MESSAGE);
    }
    const platform = body.platform ?? "ios";
    if (!PUSH_PLATFORMS.has(platform)) {
      throw new ApiError(400, "validation_failed", "platform must be ios, android or desktop");
    }
    // Aliyun EMAS (#2234) is Android's provider; its token is the EMAS deviceId.
    if (provider === "aliyun" && platform !== "android") {
      throw new ApiError(400, "validation_failed", "provider aliyun requires platform android");
    }
    // topic/environment route an APNs push and mean nothing to any other
    // provider: dropped for those, not validated. Both optional for apns
    // (#2050): older apps send neither, and FC then falls back to
    // APNS_TOPIC / APNS_ENV for the row.
    const apns = provider === "apns";
    const topic = apns ? body.topic ?? null : null;
    if (topic !== null && (typeof topic !== "string" || !APNS_TOPIC.test(topic))) {
      throw new ApiError(400, "validation_failed", "topic must be a bundle id");
    }
    const environment = apns ? body.environment ?? null : null;
    if (environment !== null && !APNS_ENVIRONMENTS.has(environment)) {
      throw new ApiError(400, "validation_failed", "environment must be sandbox or production");
    }
    await ctx.repository.registerDevicePushToken({
      deviceId: body.deviceId,
      platform,
      provider,
      token: body.token,
      appVersion: body.appVersion ?? null,
      topic,
      environment,
    });
    return { statusCode: 204, body: null };
  });

  // Sign-out: stop this device receiving the account's pushes. Idempotent.
  router.delete("/v1/devices/push-token", async (ctx) => {
    const deviceId = requireString(ctx.query.get("deviceId"), "deviceId");
    const provider = ctx.query.get("provider") || null;
    if (provider !== null && !PUSH_PROVIDERS.has(provider)) {
      throw new ApiError(400, "validation_failed", PROVIDER_MESSAGE);
    }
    await ctx.repository.revokeDevicePushToken({ deviceId, provider });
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
    // The agent whose turn the activity shows (#2050). Optional: an older app
    // omits it, and its row is ended by any agent's reply, as before.
    const agentActorId = body.agentActorId ?? null;
    if (agentActorId !== null && (typeof agentActorId !== "string" || !UUID_RE.test(agentActorId))) {
      throw new ApiError(400, "validation_failed", "agentActorId must be a uuid");
    }
    await ctx.repository.registerLiveActivityToken(sessionId, { deviceId, token, agentActorId });
    return { statusCode: 204, body: null };
  });

  // The daemon ends an agent's activities when its turn finishes without an
  // agent_reply row (tool-only turn, error, cancel, empty text) — the one case
  // FC's fan-out never sees. A turn that writes a reply is ended there.
  router.post("/v1/sessions/:sessionId/live-activity/end", async (ctx) => {
    const sessionId = decodeURIComponent(ctx.params.sessionId);
    const body = ctx.json ?? {};
    const agentActorId = requireString(body.agentActorId, "agentActorId");
    if (!UUID_RE.test(agentActorId)) {
      throw new ApiError(400, "validation_failed", "agentActorId must be a uuid");
    }
    await ctx.repository.endSessionLiveActivities(sessionId, { agentActorId });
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same bounds as device_push_tokens' CHECKs (20261207100000). */
const APNS_TOPIC = /^[A-Za-z0-9.-]{1,255}$/;
const APNS_ENVIRONMENTS = new Set(["sandbox", "production"]);
/** Same lists as device_push_tokens' CHECKs (20261207200000). */
const PUSH_PROVIDERS = new Set(["apns", "jpush", "tauri", "aliyun"]);
const PROVIDER_MESSAGE = "provider must be apns, jpush, tauri or aliyun";
const PUSH_PLATFORMS = new Set(["ios", "android", "desktop"]);