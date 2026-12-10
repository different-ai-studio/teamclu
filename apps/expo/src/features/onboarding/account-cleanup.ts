/**
 * What sign-out has to undo on this device besides the auth session.
 *
 * Split in two because the push-token revoke needs the outgoing account's
 * bearer token: it runs *before* `api.signOut()` clears the session, and the
 * local wipe runs after. Every step is best effort — a failure here must never
 * keep someone signed in — and the native modules are imported lazily so the
 * onboarding store stays loadable in unit tests.
 */
export type AccountCleanup = {
  /** Runs while the session is still valid. Must resolve quickly. */
  beforeSignOut: () => Promise<void>;
  /** Runs once the session is gone. */
  afterSignOut: () => Promise<void>;
};

/** Sign-out waits at most this long for the server to drop the push token. */
export const PUSH_REVOKE_TIMEOUT_MS = 3_000;

async function quietly(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch {
    // Best effort: see the module comment.
  }
}

/** Resolves when `task` settles or after `ms`, whichever is first. Never rejects. */
export function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    task.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

export async function revokeDevicePushToken(): Promise<void> {
  const [{ createPushTokenApi }, { getExpoDeviceId }, { cloudAuth }, { cloudAccessToken }] =
    await Promise.all([
      import("../notifications/push-token-api"),
      import("../notifications/device-id"),
      import("../../lib/auth/cloud-auth"),
      import("../../lib/cloud-api/client"),
    ]);
  const deviceId = await getExpoDeviceId();
  await createPushTokenApi({ getAccessToken: cloudAccessToken(cloudAuth) }).revoke({ deviceId });
}

async function clearLocalAccountData(): Promise<void> {
  await quietly(async () => {
    const [{ openCacheDb }, { clearAccountData }] = await Promise.all([
      import("../../lib/db/cache-db"),
      import("../../lib/db/local-cache"),
    ]);
    await clearAccountData(await openCacheDb());
  });
  await quietly(async () => {
    const { clearPinnedSessions } = await import("../sessions/pinned-sessions");
    await clearPinnedSessions();
  });
  await quietly(async () => {
    const { resetOutbox } = await import("../sessions/outbox-store");
    resetOutbox();
  });
  await quietly(async () => {
    const Notifications = await import("expo-notifications");
    await Notifications.dismissAllNotificationsAsync();
    await Notifications.setBadgeCountAsync(0);
  });
}

export const defaultAccountCleanup: AccountCleanup = {
  beforeSignOut: () => withTimeout(revokeDevicePushToken(), PUSH_REVOKE_TIMEOUT_MS),
  afterSignOut: clearLocalAccountData,
};
