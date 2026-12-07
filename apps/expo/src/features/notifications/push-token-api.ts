import { cloudApiBaseUrl, createCloudApiClient } from "../../lib/cloud-api/client";

export type PushTokenUpload = {
  /** Kept for the call site; identity is derived server-side from the bearer. */
  userId: string;
  deviceId: string;
  /** "ios" | "android" — matches the iOS PushService convention. */
  platform: string;
  /** "apns" today; "fcm" can be enabled after the FC dispatcher supports it. */
  provider: string;
  /** Native push token returned by Expo Notifications / APNs. */
  token: string;
  appVersion?: string | null;
  /** APNs topic (the app's bundle id); FC falls back to APNS_TOPIC when absent. */
  topic?: string | null;
  /** Which APNs host the token belongs to; FC falls back to APNS_ENV when absent. */
  environment?: "sandbox" | "production" | null;
};

export type PushTokenApi = {
  upload: (input: PushTokenUpload) => Promise<void>;
  /**
   * Revoke this account's token row(s) for the device (DELETE
   * /v1/devices/push-token). Sign-out calls it while the bearer is still
   * valid, so the next account on this phone stops receiving the previous
   * one's pushes. Idempotent on the server.
   */
  revoke: (input: { deviceId: string; provider?: string }) => Promise<void>;
};

/** Registers the device push token via the Cloud API (POST
 * /v1/devices/push-token). FC derives user_id from the bearer token. */
export function createPushTokenApi(args: {
  getAccessToken: () => Promise<string | null>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): PushTokenApi {
  const client = createCloudApiClient({
    baseUrl: args.baseUrl ?? cloudApiBaseUrl(),
    getAccessToken: args.getAccessToken,
    fetchImpl: args.fetchImpl,
  });
  return {
    async upload(input) {
      await client.post("/v1/devices/push-token", {
        deviceId: input.deviceId,
        platform: input.platform,
        provider: input.provider,
        token: input.token,
        appVersion: input.appVersion ?? null,
        // Older FC ignores unknown fields, so these are safe to always send.
        ...(input.topic ? { topic: input.topic } : {}),
        ...(input.environment ? { environment: input.environment } : {}),
      });
    },
    async revoke({ deviceId, provider }) {
      if (!deviceId) return;
      const params = new URLSearchParams({ deviceId });
      if (provider) params.set("provider", provider);
      await client.del(`/v1/devices/push-token?${params.toString()}`);
    },
  };
}
