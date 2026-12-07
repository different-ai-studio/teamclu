import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ANDROID_NOTIFICATION_CHANNEL_ID,
  aliyunDeviceId,
  aliyunEventPayload,
  aliyunEventToNotificationResponse,
  ensureAndroidNotificationChannel,
  initAliyunPush,
  loadAliyunPush,
  resetAliyunPushForTests,
  type AliyunPushModule,
} from "../features/notifications/android-push";
import {
  notificationResponseDedupeKey,
  notificationResponseTeamId,
  notificationResponseToSessionHref,
} from "../features/notifications/notification-routing";
import { replyRequestFromResponse } from "../features/notifications/notification-reply";

function fakeModule(overrides: Partial<AliyunPushModule> = {}): AliyunPushModule {
  return {
    kAliyunPushSuccessCode: "10000",
    initPush: vi.fn().mockResolvedValue({ code: "10000" }),
    initAndroidThirdPush: vi.fn().mockResolvedValue({ code: "10000" }),
    getDeviceId: vi.fn().mockResolvedValue("emas-device-1"),
    addNotificationOpenedCallback: vi.fn(),
    ...overrides,
  };
}

afterEach(() => resetAliyunPushForTests());

describe("loadAliyunPush", () => {
  it("never touches the native module off Android", () => {
    const requireModule = vi.fn(() => fakeModule());
    expect(loadAliyunPush({ OS: "ios" }, requireModule)).toBeNull();
    expect(requireModule).not.toHaveBeenCalled();
  });

  it("loads it on Android, and tolerates a build without it", () => {
    const mod = fakeModule();
    expect(loadAliyunPush({ OS: "android" }, () => mod)).toBe(mod);
    expect(
      loadAliyunPush({ OS: "android" }, () => {
        throw new Error("TurboModuleRegistry.getEnforcing(...): 'AliyunReactNativePush' could not be found");
      }),
    ).toBeNull();
  });
});

describe("init + deviceId", () => {
  it("inits once with manifest credentials, then the vendor channels", async () => {
    const mod = fakeModule();
    await expect(aliyunDeviceId(mod)).resolves.toBe("emas-device-1");
    await aliyunDeviceId(mod);
    expect(mod.initPush).toHaveBeenCalledTimes(1);
    expect(mod.initPush).toHaveBeenCalledWith("", "");
    expect(mod.initAndroidThirdPush).toHaveBeenCalledTimes(1);
  });

  it("retries a failed init on the next call and reports no deviceId meanwhile", async () => {
    const initPush = vi
      .fn()
      .mockResolvedValueOnce({ code: "10002", errorMsg: "offline" })
      .mockResolvedValueOnce({ code: "10000" });
    const mod = fakeModule({ initPush });
    await expect(aliyunDeviceId(mod)).resolves.toBeNull();
    await Promise.resolve();
    await expect(initAliyunPush(mod)).resolves.toBe(true);
    expect(initPush).toHaveBeenCalledTimes(2);
  });

  it("an empty deviceId is null", async () => {
    await expect(aliyunDeviceId(fakeModule({ getDeviceId: vi.fn().mockResolvedValue("  ") }))).resolves.toBeNull();
  });
});

describe("notification channel", () => {
  it("creates the channel FC posts to", async () => {
    const notifications = {
      setNotificationChannelAsync: vi.fn().mockResolvedValue(null),
      AndroidImportance: { HIGH: 4 },
    };
    await ensureAndroidNotificationChannel(notifications, "Messages");
    expect(ANDROID_NOTIFICATION_CHANNEL_ID).toBe("teamclu_messages");
    expect(notifications.setNotificationChannelAsync).toHaveBeenCalledWith("teamclu_messages", {
      name: "Messages",
      importance: 4,
      showBadge: true,
    });
  });
});

describe("opened notification → router", () => {
  const ext = {
    session_id: "sess-1",
    message_id: "m-1",
    team_id: "team-2",
    sender_actor_id: "agent-1",
    kind: "message",
  };

  it("reads the ext JSON of both the Aliyun channel and the vendor popup", () => {
    expect(aliyunEventPayload({ title: "A", summary: "hi", extra: JSON.stringify(ext) })).toEqual(ext);
    expect(aliyunEventPayload({ title: "A", summary: "hi", session_id: "flat" })).toEqual({ session_id: "flat" });
    expect(aliyunEventPayload({ title: "A", summary: "hi", extra: "not json" })).toBeNull();
    expect(aliyunEventPayload(null)).toBeNull();
  });

  it("routes like an iOS tap: session href with focus, team switch, dedupe key, no reply", () => {
    const response = aliyunEventToNotificationResponse({ title: "A", summary: "hi", extra: JSON.stringify(ext) });
    expect(notificationResponseToSessionHref(response)).toBe("/(app)/sessions/sess-1?focusMessageId=m-1");
    expect(notificationResponseTeamId(response)).toBe("team-2");
    expect(notificationResponseDedupeKey(response)).toBe("aliyun:m-1:/(app)/sessions/sess-1?focusMessageId=m-1");
    expect(replyRequestFromResponse(response)).toBeNull();
  });

  it("nothing to route without ext parameters", () => {
    expect(aliyunEventToNotificationResponse({ title: "A", summary: "hi" })).toBeNull();
  });
});
