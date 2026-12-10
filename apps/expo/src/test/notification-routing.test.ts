import { describe, expect, it } from "vitest";

import {
  notificationResponseDedupeKey,
  notificationResponseToSessionHref,
  sessionIdFromNotificationData,
} from "../features/notifications/notification-routing";

describe("notification routing", () => {
  it("extracts session_id from the APNs payload emitted by push-dispatch", () => {
    expect(
      sessionIdFromNotificationData({
        data: { session_id: "session-1", message_id: "message-1", kind: "message" },
      }),
    ).toBe("session-1");
  });

  it("accepts camelCase payloads and ignores blank session ids", () => {
    expect(sessionIdFromNotificationData({ sessionId: "session-2" })).toBe(
      "session-2",
    );
    expect(sessionIdFromNotificationData({ session_id: "   " })).toBeNull();
  });

  it("builds the Expo session href from a notification response", () => {
    expect(
      notificationResponseToSessionHref({
        notification: {
          request: {
            content: {
              data: { session_id: "session-3" },
            },
          },
        },
      }),
    ).toBe("/(app)/sessions/session-3");
  });

  it("builds a dedupe key from the notification request id instead of only the session", () => {
    expect(
      notificationResponseDedupeKey({
        notification: {
          request: {
            identifier: "notif-1",
            content: {
              data: { session_id: "session-3" },
            },
          },
        },
      }),
    ).toBe("notif-1:/(app)/sessions/session-3");
  });

  it("carries the pushed message id so the session can scroll to it", () => {
    expect(
      notificationResponseToSessionHref({
        notification: {
          request: {
            content: {
              data: { session_id: "session-3", message_id: "msg-9" },
            },
          },
        },
      }),
    ).toBe("/(app)/sessions/session-3?focusMessageId=msg-9");
  });
});

describe("raw APNs payload shapes (#2050)", () => {
  // What expo-notifications hands over for a raw (non-Expo-service) APNs push:
  // `content.data` is the payload's `body` key — absent — and the whole
  // userInfo, `aps` included, sits under `trigger.payload`.
  function rawApnsResponse(payload: Record<string, unknown>) {
    return {
      actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
      notification: {
        request: {
          identifier: "apns-1",
          content: { data: null, title: "t", body: "b" },
          trigger: { type: "push", payload: { aps: { alert: "hi", badge: 3 }, ...payload } },
        },
      },
    };
  }

  it("routes an old-FC push whose keys are only under data", async () => {
    const { notificationResponseToSessionHref, notificationResponseTeamId } = await import(
      "../features/notifications/notification-routing"
    );
    const response = rawApnsResponse({ data: { session_id: "s-1", message_id: "m-1", team_id: "t-1" } });
    expect(notificationResponseToSessionHref(response)).toBe("/(app)/sessions/s-1?focusMessageId=m-1");
    expect(notificationResponseTeamId(response)).toBe("t-1");
  });

  it("prefers top-level keys over data.* on a new-FC push", async () => {
    const { notificationResponseToSessionHref, notificationResponseTeamId } = await import(
      "../features/notifications/notification-routing"
    );
    const response = rawApnsResponse({
      session_id: "s-top",
      team_id: "t-top",
      data: { session_id: "s-nested", team_id: "t-nested" },
    });
    expect(notificationResponseToSessionHref(response)).toBe("/(app)/sessions/s-top");
    expect(notificationResponseTeamId(response)).toBe("t-top");
  });

  it("still reads content.data for local notifications", async () => {
    const { notificationResponseToSessionHref } = await import(
      "../features/notifications/notification-routing"
    );
    const response = { notification: { request: { identifier: "l", content: { data: { session_id: "s-local" } }, trigger: null } } };
    expect(notificationResponseToSessionHref(response)).toBe("/(app)/sessions/s-local");
  });
});
