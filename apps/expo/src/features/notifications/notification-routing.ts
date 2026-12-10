type UnknownRecord = Record<string, unknown>;

export function sessionIdFromNotificationData(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const direct =
    normalizeSessionId(data.session_id) ??
    normalizeSessionId(data.sessionId) ??
    normalizeSessionId(data.session);
  if (direct) return direct;
  if (isRecord(data.data)) return sessionIdFromNotificationData(data.data);
  return null;
}

export function messageIdFromNotificationData(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const direct = normalizeSessionId(data.message_id) ?? normalizeSessionId(data.messageId);
  if (direct) return direct;
  if (isRecord(data.data)) return messageIdFromNotificationData(data.data);
  return null;
}

/**
 * The session the push is about, plus the message in it: the session screen
 * scrolls to and highlights that message (iOS #1709 `focusMessageID`).
 */
export function notificationResponseToSessionHref(response: unknown): string | null {
  const data = notificationResponseData(response);
  const sessionId = sessionIdFromNotificationData(data);
  if (!sessionId) return null;
  const href = `/(app)/sessions/${encodeURIComponent(sessionId)}`;
  const messageId = messageIdFromNotificationData(data);
  return messageId ? `${href}?focusMessageId=${encodeURIComponent(messageId)}` : href;
}

export function notificationResponseDedupeKey(response: unknown): string | null {
  const href = notificationResponseToSessionHref(response);
  if (!href) return null;
  const request = notificationRequest(response);
  const identifier = isRecord(request)
    ? normalizeSessionId(request.identifier)
    : null;
  return identifier ? `${identifier}:${href}` : href;
}

/**
 * Everything a notification carries about its message, flattened to one
 * record — whichever shape it arrived in.
 *
 * - expo-notifications puts a *remote* push's `content.data` = the payload's
 *   `body` key (the Expo push service format). FC sends raw APNs, which has no
 *   `body`, so there `content.data` is empty and the payload is only under
 *   `request.trigger.payload` (iOS; `aps` included). Local notifications keep
 *   their data in `content.data`. Android FCM: `trigger.remoteMessage.data`.
 * - FC puts its keys under `data: {...}` and, from the batch that added
 *   `topic`/`environment`, also at the payload's top level. Top-level wins,
 *   `data.*` is the fallback for an older FC.
 */
export function notificationRequestPayload(request: unknown): UnknownRecord | null {
  if (!isRecord(request)) return null;
  const sources: unknown[] = [];
  if (isRecord(request.content)) sources.push(request.content.data);
  if (isRecord(request.trigger)) {
    sources.push(request.trigger.payload);
    if (isRecord(request.trigger.remoteMessage)) sources.push(request.trigger.remoteMessage.data);
  }
  const out: UnknownRecord = {};
  let found = false;
  for (const source of sources) {
    if (!isRecord(source)) continue;
    for (const layer of [source, source.data]) {
      if (!isRecord(layer)) continue;
      for (const [key, value] of Object.entries(layer)) {
        if (key === "aps" || key === "data") continue;
        if (out[key] === undefined) {
          out[key] = value;
          found = true;
        }
      }
    }
  }
  return found ? out : null;
}

/** The team the push belongs to, so the app can switch to it before routing. */
export function notificationResponseTeamId(response: unknown): string | null {
  const data = notificationResponseData(response);
  if (!isRecord(data)) return null;
  return normalizeSessionId(data.team_id) ?? normalizeSessionId(data.teamId);
}

export function notificationResponseData(response: unknown): UnknownRecord | null {
  return notificationRequestPayload(notificationRequest(response));
}

function notificationRequest(response: unknown): unknown {
  if (!isRecord(response)) return null;
  const notification = response.notification;
  if (!isRecord(notification)) return null;
  return notification.request;
}

function normalizeSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}
